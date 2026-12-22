// Mail brought over from another provider (import/), stored a batch at a time.

import { and, eq, sql } from "drizzle-orm";
import { applyFlagChange } from "./flags";
import type { Folders } from "./folders";
import type { FolderRow } from "./rows";
import { folders, imported, messages } from "./schema";
import type { SearchIndexFeed } from "./search-index";
import type { MailboxStore } from "./store";
import type { ImportCandidate, ImportFolder, ImportItem, ImportItemResult } from "./types";
import type { MessageWriter } from "./writer";

/** Stores imported messages, each once. */
export class Imports {
  private readonly db: MailboxStore["db"];

  constructor(
    private readonly store: MailboxStore,
    private readonly folders: Folders,
    private readonly writer: MessageWriter,
    private readonly meaning: SearchIndexFeed,
  ) {
    this.db = store.db;
  }

  /** The folder an import names, or null when it does not exist yet. */
  private folderRow(folder: ImportFolder): FolderRow | null {
    const where = "role" in folder ? eq(folders.role, folder.role) : eq(folders.name, folder.name);
    return this.db.select().from(folders).where(where).get() ?? null;
  }

  /** Finds an import's folder, creating it and any missing parents. Call inside a transaction. */
  private ensureFolder(folder: ImportFolder, modseq: () => number): { row: FolderRow; created: boolean } {
    const existing = this.folderRow(folder);
    if (existing) return { row: existing, created: false };
    if ("role" in folder) return { row: this.folders.row(folder.role), created: false };
    let name: string;
    try {
      name = this.folders.validateName(folder.name);
    } catch {
      // A name flaremail cannot use: keep the mail in Archive.
      return { row: this.folders.row("archive"), created: false };
    }
    const levels = name.split("/");
    let row: FolderRow | undefined;
    let created = false;
    for (let i = 1; i <= levels.length; i++) {
      const path = levels.slice(0, i).join("/");
      row = this.folders.byName(path);
      if (row) continue;
      row = this.folders.insert(path, modseq());
      created = true;
    }
    if (created) this.store.setMeta("folders_modseq", modseq());
    return { row: row!, created };
  }

  private has(c: ImportCandidate): boolean {
    if (c.key && this.db.select({ one: sql`1` }).from(imported).where(eq(imported.key, c.key)).get()) return true;
    if (!c.message_id) return false;
    // The same message in the same folder, such as one forwarded here before the move, or imported from a file.
    const folder = this.folderRow(c.folder);
    if (!folder) return false;
    const found = this.db
      .select({ one: sql`1` })
      .from(messages)
      .where(and(eq(messages.message_id, c.message_id), eq(messages.folder_id, folder.id)))
      .limit(1)
      .get();
    return found !== undefined;
  }

  /** For an import: which of these messages the mailbox already has. Lets the import skip downloading them. */
  existing(candidates: ImportCandidate[]): boolean[] {
    return candidates.map((c) => this.has(c));
  }

  /**
   * Stores imported messages in one transaction, skipping those the mailbox
   * already has, and sends one change notice for the batch. Imports trigger
   * no webhooks and no junk checks; the mail keeps the folder it had.
   */
  async add(items: ImportItem[], quotaBytes: number | null): Promise<ImportItemResult[]> {
    const folderIds = new Set<number>();
    let foldersChanged = false;
    const results = this.store.transaction(() => {
      let modseq: number | null = null;
      const nextModseq = () => (modseq ??= this.store.nextModseq());
      return items.map((item): ImportItemResult => {
        if (this.has({ key: item.key, folder: item.folder, message_id: item.index.message_id })) {
          return { status: "duplicate" };
        }
        if (quotaBytes !== null && this.store.metaNumber("storage_bytes") + item.size > quotaBytes) return { status: "full" };
        const { row, created } = this.ensureFolder(item.folder, nextModseq);
        foldersChanged ||= created;
        const { id } = this.writer.insert(row, item, applyFlagChange([], { set: item.flags }), nextModseq());
        if (item.key) {
          this.db.insert(imported).values({ key: item.key, message_id: id, created_at: Date.now() }).onConflictDoNothing().run();
        }
        folderIds.add(row.id);
        return { status: "stored", id, folder_id: row.id };
      });
    });
    if (folderIds.size > 0 || foldersChanged) this.store.notify(folderIds, foldersChanged);
    if (folderIds.size > 0) await this.meaning.queue();
    return results;
  }
}
