// What search by meaning still has to embed or delete (docs/ai-features.md, 4.9). ai/meaning.ts
// does the work and keeps the vectors.

import { and, asc, count, eq, gt, inArray, notInArray, sql, type SQL } from "drizzle-orm";
import type { SearchIndexStatus } from "@flaremail/api";
import type { Platform } from "../platform";
import type { Folders } from "./folders";
import type { TargetRow } from "./rows";
import { messages, meta, searchIndexDeletes } from "./schema";
import { search } from "./search";
import type { MailboxStore } from "./store";
import type { SearchIndexWork } from "./types";

/** Characters of a message's text that its vector for search by meaning is made from. */
const SEARCH_INDEX_TEXT = 2000;
/** Characters of the recipients that it is made from: a long Bcc list says little. */
const SEARCH_INDEX_RECIPIENTS = 300;
/** A search index job queued longer ago than this is taken as lost, and another is queued. */
const SEARCH_INDEX_JOB_STALE = 10 * 60 * 1000;
/** Seconds a job waits on the queue, so that mail arriving together is embedded together. */
const SEARCH_INDEX_JOB_DELAY = 5;

/** Keeps track of how far the index for search by meaning has got. */
export class SearchIndexFeed {
  private readonly db: MailboxStore["db"];

  constructor(
    private readonly store: MailboxStore,
    private readonly folders: Folders,
    private readonly jobs: Platform["jobs"],
  ) {
    this.db = store.db;
  }

  /**
   * The mailbox whose Vectorize index this object feeds, while search by meaning is on
   * (docs/ai-features.md, 4.9). The index has a vector for every message up to `seq`
   * `search_index_upto` but drafts, which change with each save; the queue embeds the rest
   * in `seq` order, which covers new mail and copies as they come.
   */
  private mailboxId(): string | undefined {
    return this.store.meta("search_index_for");
  }

  /** Messages that search by meaning covers: all but drafts. */
  private indexable(): SQL {
    return and(eq(messages.draft, 0), notInArray(messages.folder_id, this.folders.withRoles(["drafts"])))!;
  }

  /** Starts feeding a new, empty index: the mailbox's mail, oldest first, then new mail as it comes. */
  async start(mailboxId: string): Promise<void> {
    this.store.transaction(() => {
      this.store.setMeta("search_index_for", mailboxId);
      this.store.setMeta("search_index_upto", 0);
      this.db.delete(meta).where(eq(meta.key, "search_index_job")).run();
      this.db.delete(searchIndexDeletes).run();
    });
    await this.queue();
  }

  /** Stops feeding the index, when search by meaning is turned off. The Worker deletes the index. */
  stop(): void {
    this.store.transaction(() => {
      this.db.delete(meta).where(inArray(meta.key, ["search_index_for", "search_index_upto", "search_index_job"])).run();
      this.db.delete(searchIndexDeletes).run();
    });
  }

  /** Whether the index lacks some message's vector, or has one of a deleted message. */
  isPending(): boolean {
    if (!this.mailboxId()) return false;
    const upto = this.store.metaNumber("search_index_upto");
    const waiting = this.db
      .select({ one: sql`1` })
      .from(messages)
      .where(and(gt(messages.seq, upto), this.indexable()))
      .limit(1)
      .get();
    return waiting !== undefined || this.db.select({ one: sql`1` }).from(searchIndexDeletes).limit(1).get() !== undefined;
  }

  /** Asks the queue to bring the index up to date, unless a job is already on its way. If that fails, the next change or the daily alarm asks again. */
  async queue(): Promise<void> {
    const mailboxId = this.mailboxId();
    if (!mailboxId) return;
    const queued = this.store.metaNumber("search_index_job");
    if (queued && Date.now() - queued < SEARCH_INDEX_JOB_STALE) return;
    this.store.setMeta("search_index_job", Date.now());
    try {
      await this.jobs.send({ kind: "search_index", mailbox_id: mailboxId }, { delaySeconds: SEARCH_INDEX_JOB_DELAY });
    } catch (err) {
      this.db.delete(meta).where(eq(meta.key, "search_index_job")).run();
      console.error("Could not queue a search index job", err);
    }
  }

  /** Notes that deleted messages' vectors must go from the index. Call inside a transaction. */
  forget(rows: Pick<TargetRow, "id" | "seq">[]): void {
    if (rows.length === 0 || !this.mailboxId()) return;
    const upto = this.store.metaNumber("search_index_upto");
    for (const r of rows) {
      if (r.seq <= upto) this.db.insert(searchIndexDeletes).values({ message_id: r.id }).onConflictDoNothing().run();
    }
  }

  /**
   * The next messages to embed, oldest first, with what their vector is made from, and up to
   * `deleteLimit` deleted messages whose vector must go. Null while search by meaning is off.
   */
  work(limit: number, deleteLimit: number): SearchIndexWork | null {
    if (!this.mailboxId()) return null;
    const upto = this.store.metaNumber("search_index_upto");
    const rows = this.db
      .select({
        id: messages.id,
        seq: messages.seq,
        subject: messages.subject,
        sender: search.sender,
        recipients: sql<string | null>`substr(${search.recipients}, 1, ${SEARCH_INDEX_RECIPIENTS})`,
        body: sql<string | null>`substr(${search.body}, 1, ${SEARCH_INDEX_TEXT})`,
      })
      .from(messages)
      .leftJoin(search, eq(search.rowid, messages.seq))
      .where(and(gt(messages.seq, upto), this.indexable()))
      .orderBy(asc(messages.seq))
      .limit(limit)
      .all();
    const deletes = this.db
      .select({ id: searchIndexDeletes.message_id })
      .from(searchIndexDeletes)
      .limit(deleteLimit)
      .all()
      .map((r) => r.id);
    return {
      items: rows.map((r) => ({ id: r.id, sender: r.sender ?? "", recipients: r.recipients ?? "", subject: r.subject, body: r.body ?? "" })),
      upto: rows.at(-1)?.seq ?? upto,
      deletes,
    };
  }

  /**
   * Records a job's work: the index now covers up to `upto`, and the `deleted` vectors are gone.
   * A message deleted while its vector was being made is noted for deletion in turn. Returns
   * whether more waits, for another job.
   */
  done(done: { upto: number; embedded: string[]; deleted: string[] }): boolean {
    if (!this.mailboxId()) return false;
    return this.store.transaction(() => {
      this.store.setMeta("search_index_upto", Math.max(this.store.metaNumber("search_index_upto"), done.upto));
      if (done.deleted.length) {
        this.db
          .delete(searchIndexDeletes)
          .where(sql`${searchIndexDeletes.message_id} IN (SELECT value FROM json_each(${JSON.stringify(done.deleted)}))`)
          .run();
      }
      if (done.embedded.length) {
        const present = new Set(
          this.db
            .select({ id: messages.id })
            .from(messages)
            .where(sql`${messages.id} IN (SELECT value FROM json_each(${JSON.stringify(done.embedded)}))`)
            .all()
            .map((r) => r.id),
        );
        for (const id of done.embedded) {
          if (!present.has(id)) this.db.insert(searchIndexDeletes).values({ message_id: id }).onConflictDoNothing().run();
        }
      }
      const more = this.isPending();
      if (more) this.store.setMeta("search_index_job", Date.now());
      else this.db.delete(meta).where(eq(meta.key, "search_index_job")).run();
      return more;
    });
  }

  /** How far the index has got through the mailbox's mail. */
  status(): SearchIndexStatus {
    if (!this.mailboxId()) return { state: "off", indexed: 0, total: 0 };
    const upto = this.store.metaNumber("search_index_upto");
    const row = this.db
      .select({ total: count(), indexed: sql<number>`coalesce(sum(${messages.seq} <= ${upto}), 0)` })
      .from(messages)
      .where(this.indexable())
      .get()!;
    return { state: row.indexed < row.total ? "indexing" : "ready", indexed: row.indexed, total: row.total };
  }
}
