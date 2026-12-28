// Mail as the writing model reads it, and what it made of it, kept until that mail changes:
// summaries and suggested replies (docs/ai-features.md, 4.5 and 4.6).

import { and, asc, count, desc, eq, inArray, lt, notInArray, or, sql, type SQL } from "drizzle-orm";
import type { EmailAddress } from "@flaremail/api";
import type { Folders } from "./folders";
import type { TargetRow } from "./rows";
import { aiAnswers, messages } from "./schema";
import { search } from "./search";
import { DAY, type MailboxStore } from "./store";
import type { AiAnswerContent, AiAnswerKind, AiSourceMessage } from "./types";

/** How much of a message's body the writing model is given; it keeps less once quoted replies are dropped. */
const AI_SOURCE_TEXT = 16_000;
/** What the writing model made is kept this long, or until what it was made from changes. */
const AI_ANSWER_TTL = 30 * DAY;

/** Reads mail for the writing model, and keeps its answers. */
export class AiAnswers {
  private readonly db: MailboxStore["db"];

  constructor(
    private readonly store: MailboxStore,
    private readonly folders: Folders,
  ) {
    this.db = store.db;
  }

  /**
   * Counts one more answer asked of the writing model today, by the UTC date, unless the
   * mailbox has had `limit` of them: false then. Anyone who can read the mailbox can ask, and
   * the deployment's Cloudflare account pays for each, so a day's asking has an end, as its
   * sending has (`sends_day` and `sends_count`, in outbound.ts).
   */
  countRun(limit: number): boolean {
    return this.store.transaction(() => {
      const today = new Date().toISOString().slice(0, 10);
      const used = this.store.meta("ai_runs_day") === today ? this.store.metaNumber("ai_runs_count") : 0;
      if (used >= limit) return false;
      this.store.setMeta("ai_runs_day", today);
      this.store.setMeta("ai_runs_count", used + 1);
      return true;
    });
  }

  /** The columns the writing model reads, with the start of the message's text. */
  private sourceRows(where: SQL | undefined, order: "asc" | "desc", limit: number): AiSourceMessage[] {
    const rows = this.db
      .select({
        id: messages.id,
        seq: messages.seq,
        from_json: messages.from_json,
        to_json: messages.to_json,
        cc_json: messages.cc_json,
        date: messages.date,
        received_at: messages.received_at,
        subject: messages.subject,
        body: sql<string | null>`substr(${search.body}, 1, ${AI_SOURCE_TEXT})`,
      })
      .from(messages)
      .leftJoin(search, eq(search.rowid, messages.seq))
      .where(where)
      .orderBy(order === "asc" ? asc(messages.received_at) : desc(messages.received_at), order === "asc" ? asc(messages.seq) : desc(messages.seq))
      .limit(limit)
      .all();
    return rows.map((r) => ({
      id: r.id,
      seq: r.seq,
      from: r.from_json ? (JSON.parse(r.from_json) as EmailAddress) : null,
      to: JSON.parse(r.to_json) as EmailAddress[],
      cc: JSON.parse(r.cc_json) as EmailAddress[],
      date: r.date ?? r.received_at,
      subject: r.subject,
      body: r.body ?? "",
    }));
  }

  /**
   * A conversation's newest `limit` messages outside Junk, Trash and Drafts, oldest first,
   * as the writing model reads them to summarize it. Empty when it has none.
   */
  thread(threadId: string, limit: number): AiSourceMessage[] {
    const where = and(eq(messages.thread_id, threadId), notInArray(messages.folder_id, this.folders.withRoles(["junk", "trash", "drafts"])));
    return this.sourceRows(where, "desc", limit).reverse();
  }

  /** What a summary of the conversation now covers, as `aiThread` reads it: the `seq`s of its messages, oldest first. Empty when it has none. */
  threadCovers(threadId: string, limit: number): string {
    const rows = this.db
      .select({ seq: messages.seq })
      .from(messages)
      .where(and(eq(messages.thread_id, threadId), notInArray(messages.folder_id, this.folders.withRoles(["junk", "trash", "drafts"]))))
      .orderBy(desc(messages.received_at), desc(messages.seq))
      .limit(limit)
      .all();
    return rows
      .reverse()
      .map((r) => r.seq)
      .join(",");
  }

  /**
   * A message, after up to `earlier` messages before it in its conversation (outside Junk,
   * Trash and Drafts) for context, oldest first, as the writing model reads them. Empty
   * when the message does not exist.
   */
  message(id: string, earlier: number): AiSourceMessage[] {
    const [message] = this.sourceRows(eq(messages.id, id), "asc", 1);
    if (!message) return [];
    if (earlier <= 0) return [message];
    const row = this.db.select({ thread_id: messages.thread_id, received_at: messages.received_at }).from(messages).where(eq(messages.id, id)).get()!;
    const before = this.sourceRows(
      and(
        eq(messages.thread_id, row.thread_id),
        notInArray(messages.folder_id, this.folders.withRoles(["junk", "trash", "drafts"])),
        or(lt(messages.received_at, row.received_at), and(eq(messages.received_at, row.received_at), lt(messages.seq, message.seq))),
      ),
      "desc",
      earlier,
    );
    return [...before.reverse(), message];
  }

  /** What the writing model made of `key`, if it was made from `covers`; null otherwise. */
  get(kind: AiAnswerKind, key: string, covers: string): { content: AiAnswerContent; created_at: number } | null {
    const row = this.db
      .select({ covers: aiAnswers.covers, content: aiAnswers.content, created_at: aiAnswers.created_at })
      .from(aiAnswers)
      .where(and(eq(aiAnswers.kind, kind), eq(aiAnswers.key, key)))
      .get();
    return row && row.covers === covers ? { content: row.content, created_at: row.created_at } : null;
  }

  /**
   * Keeps what the writing model made of `key` from the messages `covers` names. Not kept
   * when one of them was deleted meanwhile, since deleting a message deletes what was made from it.
   */
  save(kind: AiAnswerKind, key: string, covers: string, content: AiAnswerContent): number {
    const now = Date.now();
    const seqs = covers.split(",").map(Number);
    const present = this.db.select({ n: count() }).from(messages).where(inArray(messages.seq, seqs)).get()!.n;
    if (present !== seqs.length) return now;
    this.db
      .insert(aiAnswers)
      .values({ kind, key, covers, content, created_at: now })
      .onConflictDoUpdate({ target: [aiAnswers.kind, aiAnswers.key], set: { covers, content, created_at: now } })
      .run();
    return now;
  }

  /**
   * Deletes what the writing model made from these messages: their suggested replies, and
   * summaries that cover them. A summary that does not, such as when a draft in the
   * conversation is replaced, is kept.
   */
  forget(rows: Pick<TargetRow, "id" | "seq" | "thread_id">[]): void {
    if (rows.length === 0) return;
    // One parameter, however many there are.
    this.db
      .delete(aiAnswers)
      .where(and(eq(aiAnswers.kind, "replies"), sql`${aiAnswers.key} IN (SELECT value FROM json_each(${JSON.stringify(rows.map((r) => r.id))}))`))
      .run();
    for (const r of rows) {
      this.db
        .delete(aiAnswers)
        .where(and(eq(aiAnswers.kind, "summary"), eq(aiAnswers.key, r.thread_id), sql`',' || ${aiAnswers.covers} || ',' LIKE ${`%,${r.seq},%`}`))
        .run();
    }
  }

  /** Deletes every kept answer of these kinds, when an admin turns their feature off. */
  clear(kinds: AiAnswerKind[]): void {
    if (kinds.length) this.db.delete(aiAnswers).where(inArray(aiAnswers.kind, kinds)).run();
  }

  /** Deletes answers kept longer than `AI_ANSWER_TTL`. */
  prune(now: number): void {
    this.db.delete(aiAnswers).where(lt(aiAnswers.created_at, now - AI_ANSWER_TTL)).run();
  }
}
