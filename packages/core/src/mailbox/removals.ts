// What leaves a mailbox: its rows, the records that tell clients it is gone, and the files that no
// message points at any more.

import { and, asc, eq, gt, lt, lte, max, sql } from "drizzle-orm";
import type { Platform } from "../platform";
import { formatUidSet } from "../lib/uidset";
import type { AiAnswers } from "./ai-answers";
import type { TargetRow } from "./rows";
import { messages, removed } from "./schema";
import { search } from "./search";
import type { SearchIndexFeed } from "./search-index";
import { DAY, type MailboxStore } from "./store";

/** Removal records are kept this long; a client that synced longer ago must reload. */
const TOMBSTONE_TTL = 30 * DAY;

/** Removes messages, and remembers what was removed. */
export class Removals {
  private readonly db: MailboxStore["db"];

  constructor(
    private readonly store: MailboxStore,
    private readonly answers: AiAnswers,
    private readonly meaning: SearchIndexFeed,
    private readonly files: Platform["files"],
  ) {
    this.db = store.db;
  }

  /** Whether some message still points at an R2 key. */
  private isReferenced(key: string): boolean {
    return this.db.select({ one: sql`1` }).from(messages).where(eq(messages.r2_key, key)).limit(1).get() !== undefined;
  }

  /** Of the given R2 keys, returns those that some message still points at. */
  referencedKeys(keys: string[]): string[] {
    return keys.filter((key) => this.isReferenced(key));
  }

  /**
   * The UIDs that left a folder after a modseq, from the removal records, or
   * null when they no longer reach back that far.
   */
  uids(folderId: number, since: number): string | null {
    if (since < this.store.metaNumber("tombstone_floor")) return null;
    const rows = this.db
      .selectDistinct({ uid: removed.uid })
      .from(removed)
      .where(and(gt(removed.modseq, since), eq(removed.folder_id, folderId)))
      .orderBy(asc(removed.uid))
      .all();
    return formatUidSet(rows.map((r) => r.uid));
  }

  /** Records that a message left a folder, for clients that synced before. */
  record(r: Pick<TargetRow, "id" | "folder_id" | "uid">, modseq: number, now: number): void {
    this.db.insert(removed).values({ id: r.id, folder_id: r.folder_id, uid: r.uid, modseq, removed_at: now }).run();
  }

  /** Removes rows, records tombstones and returns the R2 keys they pointed at. Call inside a transaction. */
  remove(rows: TargetRow[], modseq: number): string[] {
    const now = Date.now();
    const keys = new Set<string>();
    const touched = new Set<number>();
    for (const r of rows) {
      this.db.delete(messages).where(eq(messages.id, r.id)).run();
      this.db.delete(search).where(eq(search.rowid, r.seq)).run();
      this.record(r, modseq, now);
      this.store.addStorage(-r.size);
      keys.add(r.r2_key);
      touched.add(r.folder_id);
    }
    for (const f of touched) this.store.touchFolder(f, modseq);
    this.answers.forget(rows);
    this.meaning.forget(rows);
    return [...keys];
  }

  /** Deletes the R2 objects that no message points at any more. */
  async deleteFiles(keys: string[]): Promise<void> {
    const orphans = keys.filter((k) => !this.isReferenced(k));
    for (let i = 0; i < orphans.length; i += 1000) {
      try {
        await this.files.delete(orphans.slice(i, i + 1000));
      } catch (err) {
        // The daily sweep removes objects that were left behind.
        console.error("R2 delete failed", err);
      }
    }
  }

  /** Forgets removals from longer ago than `TOMBSTONE_TTL`. Call inside a transaction. */
  prune(now: number): void {
    const pruned = this.db
      .select({ m: max(removed.modseq) })
      .from(removed)
      .where(lt(removed.removed_at, now - TOMBSTONE_TTL))
      .get()?.m;
    if (pruned) {
      this.db.delete(removed).where(lte(removed.modseq, pruned)).run();
      this.store.setMeta("tombstone_floor", Math.max(this.store.metaNumber("tombstone_floor"), pruned));
    }
  }
}
