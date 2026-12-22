// Mail the person marked as spam or as good mail, kept as examples for the spam filter
// (docs/ai-features.md, 4.2). ai/examples.ts embeds them.

import { and, count, desc, eq, inArray, isNull, notExists, notInArray, sql } from "drizzle-orm";
import type { Platform } from "../platform";
import { folders, messages, spamExamples } from "./schema";
import { search } from "./search";
import type { MailboxStore } from "./store";
import type { PendingSpamExample } from "./types";

/** Spam examples kept of each label; older ones are deleted as new ones come. */
const SPAM_EXAMPLES_KEPT = 500;
/** How much of a message's body its spam example's embedding is made from. */
const SPAM_EXAMPLE_TEXT = 2000;

export type SpamLabel = (typeof spamExamples.$inferSelect)["label"];

/** What a flag change says of a message: marking it `$NotJunk` that it is good mail, `$Junk` that it is spam. */
export function labelFromFlags(before: string[], after: string[]): SpamLabel | null {
  const had = new Set(before.map((f) => f.toLowerCase()));
  const added = (flag: string) => !had.has(flag) && after.some((f) => f.toLowerCase() === flag);
  return added("$notjunk") ? "ham" : added("$junk") ? "spam" : null;
}

/** What a move says of a message: into Junk, that it is spam; out of Junk, except to Trash, that it is good mail. */
export function labelFromMove(spamFolders: { junk: number | null; trash: number | null }, from: number, to: number): SpamLabel | null {
  if (spamFolders.junk === null || from === to) return null;
  if (to === spamFolders.junk) return "spam";
  return from === spamFolders.junk && to !== spamFolders.trash ? "ham" : null;
}

/** The spam examples and their embeddings. */
export class SpamExamples {
  private readonly db: MailboxStore["db"];

  constructor(
    private readonly store: MailboxStore,
    private readonly jobs: Platform["jobs"],
  ) {
    this.db = store.db;
  }

  /** The Junk and Trash folders' IDs. */
  junkAndTrash(): { junk: number | null; trash: number | null } {
    const rows = this.db
      .select({ id: folders.id, role: folders.role })
      .from(folders)
      .where(inArray(folders.role, ["junk", "trash"]))
      .all();
    return { junk: rows.find((r) => r.role === "junk")?.id ?? null, trash: rows.find((r) => r.role === "trash")?.id ?? null };
  }

  /**
   * Labels messages as spam or good mail. A message labelled again keeps its
   * embedding, which depends only on its text. Returns whether any of them
   * still needs one. Call inside a transaction.
   */
  label(labels: Map<string, SpamLabel>): boolean {
    const now = Date.now();
    let waiting = false;
    for (const [message_id, label] of labels) {
      const row = this.db
        .insert(spamExamples)
        .values({ message_id, label, labeled_at: now })
        .onConflictDoUpdate({ target: spamExamples.message_id, set: { label, labeled_at: now } })
        .returning({ waiting: sql<number>`${spamExamples.vector} IS NULL` })
        .get();
      if (row?.waiting) waiting = true;
    }
    for (const label of new Set(labels.values())) {
      const kept = this.db
        .select({ id: spamExamples.message_id })
        .from(spamExamples)
        .where(eq(spamExamples.label, label))
        .orderBy(desc(spamExamples.labeled_at))
        .limit(SPAM_EXAMPLES_KEPT);
      this.db
        .delete(spamExamples)
        .where(and(eq(spamExamples.label, label), notInArray(spamExamples.message_id, kept)))
        .run();
    }
    return waiting;
  }

  /** Asks the queue to embed new examples. If that fails, the next example's job embeds them too. */
  async queue(mailboxId: string): Promise<void> {
    try {
      await this.jobs.send({ kind: "spam_examples", mailbox_id: mailboxId });
    } catch (err) {
      console.error("Could not queue spam examples to embed", err);
    }
  }

  /**
   * Examples waiting for their embedding, newest first, with what it is made from:
   * the sender, subject and start of the body. Examples whose message was deleted
   * before it was embedded are dropped.
   */
  pending(limit: number): PendingSpamExample[] {
    this.db
      .delete(spamExamples)
      .where(
        and(
          isNull(spamExamples.vector),
          notExists(this.db.select({ one: sql`1` }).from(messages).where(eq(messages.id, spamExamples.message_id))),
        ),
      )
      .run();
    return this.db
      .select({
        message_id: spamExamples.message_id,
        sender: search.sender,
        subject: search.subject,
        body: sql<string>`substr(${search.body}, 1, ${SPAM_EXAMPLE_TEXT})`,
      })
      .from(spamExamples)
      .innerJoin(messages, eq(messages.id, spamExamples.message_id))
      .innerJoin(search, eq(search.rowid, messages.seq))
      .where(isNull(spamExamples.vector))
      .orderBy(desc(spamExamples.labeled_at))
      .limit(limit)
      .all();
  }

  /** Stores examples' embeddings, made by `model`. Returns how many still wait for one. */
  saveVectors(model: string, vectors: { message_id: string; vector: Float32Array }[]): number {
    this.store.transaction(() => {
      for (const v of vectors) {
        // An example deleted meanwhile, as one of more than 500, stays deleted.
        this.db.update(spamExamples).set({ model, vector: v.vector }).where(eq(spamExamples.message_id, v.message_id)).run();
      }
    });
    return this.db.select({ n: count() }).from(spamExamples).where(isNull(spamExamples.vector)).get()!.n;
  }

  /** How many examples of each label there are, and how many of them have their embedding. */
  counts(): Record<SpamLabel, { total: number; embedded: number }> {
    const counts = { spam: { total: 0, embedded: 0 }, ham: { total: 0, embedded: 0 } };
    const rows = this.db
      .select({ label: spamExamples.label, total: count(), embedded: count(spamExamples.vector) })
      .from(spamExamples)
      .groupBy(spamExamples.label)
      .all();
    for (const r of rows) counts[r.label] = { total: r.total, embedded: r.embedded };
    return counts;
  }

  /** Deletes every example, when the spam filter is turned off. */
  clear(): void {
    this.db.delete(spamExamples).run();
  }
}
