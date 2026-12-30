// A mailbox's folders: the system ones it starts with, and those the person makes.

import { and, count, countDistinct, eq, inArray, max, sql } from "drizzle-orm";
import type { ConversationCounts, Folder, FolderRole } from "@flaremail/api";
import { badRequest, conflict, notFound } from "../lib/errors";
import type { FolderRow } from "./rows";
import { folders, messages } from "./schema";
import type { MailboxStore } from "./store";
import type { FolderRef } from "./types";

const DEFAULT_FOLDERS: [string, FolderRole][] = [
  ["INBOX", "inbox"],
  ["Drafts", "drafts"],
  ["Sent", "sent"],
  ["Archive", "archive"],
  ["Junk", "junk"],
  ["Trash", "trash"],
];

const FOLDER_ROLES = new Set<string>(DEFAULT_FOLDERS.map(([, role]) => role));

/** Conversations among the rows grouped, and those with unread mail. */
const THREAD_COUNTS = {
  threads: countDistinct(messages.thread_id),
  unseen_threads: sql<number>`COUNT(DISTINCT CASE WHEN ${messages.seen} = 0 THEN ${messages.thread_id} END)`,
};

interface FolderStats {
  total: number;
  unseen: number;
  size: number;
  threads: ConversationCounts;
}

/** The folders and their counts. Deleting one, which deletes its mail, is in changes.ts. */
export class Folders {
  private readonly db: MailboxStore["db"];

  constructor(private readonly store: MailboxStore) {
    this.db = store.db;
  }

  /** Gives a new mailbox its system folders and counters. */
  seed(): void {
    if (this.store.meta("modseq") !== undefined) return;
    this.store.transaction(() => {
      const now = Date.now();
      let validity = Math.floor(now / 1000);
      for (const [name, role] of DEFAULT_FOLDERS) {
        this.db.insert(folders).values({ name, role, uid_validity: validity++, created_at: now }).run();
      }
      this.store.setMeta("last_uid_validity", validity);
      this.store.setMeta("storage_bytes", 0);
      this.store.setMeta("tombstone_floor", 0);
      this.store.setMeta("folders_modseq", 1);
      this.store.setMeta("modseq", 1);
    });
  }

  /** A folder by its ID or role. Throws a 404 when there is none. */
  row(ref: FolderRef): FolderRow {
    const row =
      typeof ref === "number"
        ? this.db.select().from(folders).where(eq(folders.id, ref)).get()
        : FOLDER_ROLES.has(ref)
          ? this.db.select().from(folders).where(eq(folders.role, ref)).get()
          : undefined;
    if (!row) throw notFound("Folder");
    return row;
  }

  byId(id: number): FolderRow | undefined {
    return this.db.select().from(folders).where(eq(folders.id, id)).get();
  }

  byName(name: string): FolderRow | undefined {
    return this.db.select().from(folders).where(eq(folders.name, name)).get();
  }

  /**
   * The folders inside `name`, at any depth. Matched exactly, not with LIKE, which ignores
   * case: folder names are case-sensitive, so "projects/B" is not inside "Projects".
   */
  inside(name: string) {
    return this.db
      .select({ id: folders.id, name: folders.name })
      .from(folders)
      .where(sql`instr(${folders.name}, ${`${name}/`}) = 1`);
  }

  /** The IDs of the folders with these roles, as a subquery. */
  withRoles(roles: FolderRole[]) {
    return this.db.select({ id: folders.id }).from(folders).where(inArray(folders.role, roles));
  }

  /** Each folder's counts, or only `folderId`'s: one folder's are read from its own rows, not the whole mailbox's. */
  private stats(folderId?: number): Map<number, FolderStats> {
    const stats = new Map<number, FolderStats>();
    const rows = this.db
      .select({
        folder_id: messages.folder_id,
        total: count(),
        unseen: sql<number | null>`SUM(${messages.seen} = 0)`,
        size: sql<number | null>`SUM(${messages.size})`,
        ...THREAD_COUNTS,
      })
      .from(messages)
      .where(folderId === undefined ? undefined : eq(messages.folder_id, folderId))
      .groupBy(messages.folder_id)
      .all();
    for (const r of rows) {
      stats.set(r.folder_id, {
        total: r.total,
        unseen: r.unseen ?? 0,
        size: r.size ?? 0,
        threads: { total: r.threads, unseen: r.unseen_threads },
      });
    }
    return stats;
  }

  private toFolder(row: FolderRow, stats?: FolderStats): Folder {
    const categories = row.role === "inbox" ? this.categoryStats(row.id) : undefined;
    return {
      ...(categories && { categories }),
      id: row.id,
      name: row.name,
      role: row.role,
      uid_validity: row.uid_validity,
      uid_next: row.uid_next,
      total: stats?.total ?? 0,
      unseen: stats?.unseen ?? 0,
      size: stats?.size ?? 0,
      threads: stats?.threads ?? { total: 0, unseen: 0 },
      highest_modseq: Math.max(row.highest_modseq, 1),
      subscribed: row.subscribed === 1,
    };
  }

  private categoryStats(folderId: number): Folder["categories"] {
    const stats: NonNullable<Folder["categories"]> = {};
    const rows = this.db
      .select({
        category: messages.category,
        total: count(),
        unseen: sql<number | null>`SUM(${messages.seen} = 0)`,
        ...THREAD_COUNTS,
      })
      .from(messages)
      .where(and(eq(messages.folder_id, folderId), sql`${messages.category} IS NOT NULL`))
      .groupBy(messages.category)
      .all();
    for (const r of rows) {
      if (!r.category) continue;
      stats[r.category] = {
        total: r.total,
        unseen: r.unseen ?? 0,
        threads: { total: r.threads, unseen: r.unseen_threads },
      };
    }
    return stats;
  }

  list(): Folder[] {
    const stats = this.stats();
    return this.db
      .select()
      .from(folders)
      .orderBy(sql`CASE WHEN ${folders.role} = 'inbox' THEN 0 ELSE 1 END`, folders.name)
      .all()
      .map((row) => this.toFolder(row, stats.get(row.id)));
  }

  get(ref: FolderRef): Folder {
    const row = this.row(ref);
    return this.toFolder(row, this.stats(row.id).get(row.id));
  }

  /** A folder name as it is stored, or a 400 when flaremail cannot use it. */
  validateName(name: string): string {
    const clean = name.trim();
    if (!clean || clean.length > 255) throw badRequest("Folder names must be 1 to 255 characters.");
    if (/[\x00-\x1f\x7f*%]/.test(clean)) throw badRequest("Folder names cannot contain control characters, * or %.");
    if (clean.startsWith("/") || clean.endsWith("/") || clean.includes("//")) {
      throw badRequest("Folder names cannot start or end with / or contain an empty level.");
    }
    if (clean.toUpperCase() === "INBOX" || clean.toUpperCase().startsWith("INBOX/")) {
      throw badRequest("INBOX is reserved.");
    }
    return clean;
  }

  /** Creates the folders above `path` that do not exist yet. Call inside a transaction. */
  private insertAbove(path: string, modseq: number): void {
    const levels = path.split("/");
    for (let i = 1; i < levels.length; i++) {
      const above = levels.slice(0, i).join("/");
      if (!this.byName(above)) this.insert(above, modseq);
    }
  }

  /** Creates a folder at `path`. Call inside a transaction. */
  insert(path: string, modseq: number): FolderRow {
    return this.db
      .insert(folders)
      .values({ name: path, uid_validity: this.store.nextUidValidity(), highest_modseq: modseq, created_at: Date.now() })
      .returning()
      .get();
  }

  create(name: string): Folder {
    const clean = this.validateName(name);
    const created = this.store.transaction(() => {
      if (this.byName(clean)) throw conflict(`A folder named ${clean} already exists.`);
      const modseq = this.store.nextModseq();
      this.insertAbove(clean, modseq);
      const { id } = this.insert(clean, modseq);
      this.store.setMeta("folders_modseq", modseq);
      return id;
    });
    this.store.notify([created], true);
    return this.get(created);
  }

  update(ref: FolderRef, update: { name?: string; subscribed?: boolean }): Folder {
    const row = this.row(ref);
    this.store.transaction(() => {
      const modseq = this.store.nextModseq();
      if (update.name !== undefined && update.name.trim() !== row.name) {
        if (row.role === "inbox") throw badRequest("INBOX cannot be renamed.");
        const name = this.validateName(update.name);
        if (name.startsWith(`${row.name}/`)) throw badRequest("A folder cannot be moved inside itself.");
        if (this.byName(name)) throw conflict(`A folder named ${name} already exists.`);
        const children = this.inside(row.name).all();
        const rename = (id: number, to: string) =>
          this.db.update(folders).set({ name: to, highest_modseq: modseq }).where(eq(folders.id, id)).run();
        rename(row.id, name);
        for (const child of children) rename(child.id, name + child.name.slice(row.name.length));
        // Mail apps list folders a level at a time, and do not show one whose parent is missing.
        this.insertAbove(name, modseq);
      }
      if (update.subscribed !== undefined) {
        this.db
          .update(folders)
          .set({ subscribed: update.subscribed ? 1 : 0 })
          .where(eq(folders.id, row.id))
          .run();
      }
      this.store.setMeta("folders_modseq", modseq);
    });
    this.store.notify([row.id], true);
    return this.get(row.id);
  }

  /** The highest UID in a folder, which `*` stands for in a UID set. */
  maxUid(folderId: number): number {
    return this.db.select({ m: max(messages.uid) }).from(messages).where(eq(messages.folder_id, folderId)).get()?.m ?? 0;
  }
}
