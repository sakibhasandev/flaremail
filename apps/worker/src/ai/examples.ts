// Embeds the spam examples a mailbox keeps (docs/ai-features.md, 4.2). When
// someone moves mail into or out of Junk, or marks it $Junk or $NotJunk, while
// the spam filter is on, the mailbox object keeps the message as an example of
// spam or of good mail and queues a `spam_examples` job; this fills in each
// example's embedding from its sender, subject and the start of its body.
//
// Nothing reads the examples yet. Comparing arriving mail with them is the
// second half of 4.2, which waits until the thresholds there have been
// checked against real mail.

import { mailboxStub, type AppEnv } from "../env";
import { db } from "../directory/db";
import { getMailbox } from "../directory/directory";
import type { PendingSpamExample } from "../mailbox/types";
import { EMBEDDER } from "./models";
import { isObject, runModel } from "./run";
import { aiSettings } from "./settings";

/** Examples embedded per call to the model, which takes up to 100; a mailbox with more queues another job. */
export const EXAMPLES_PER_JOB = 50;
const EMBED_TIMEOUT_MS = 30_000;

/** The text an example's embedding is made from. */
export function exampleText(e: Pick<PendingSpamExample, "sender" | "subject" | "body">): string {
  return `From: ${e.sender}\nSubject: ${e.subject}\n\n${e.body}`;
}

/** Reads the embedder's answer for `n` texts, or null when it is not that. */
export function readEmbeddings(output: unknown, n: number): Float32Array[] | null {
  const body = isObject(output) && isObject(output.result) ? output.result : output;
  if (!isObject(body) || !Array.isArray(body.data) || body.data.length !== n) return null;
  const vectors: Float32Array[] = [];
  for (const row of body.data) {
    if (!Array.isArray(row) || row.length !== EMBEDDER.dimensions || !row.every((x) => typeof x === "number" && Number.isFinite(x))) {
      return null;
    }
    vectors.push(Float32Array.from(row));
  }
  return vectors;
}

/**
 * Embeds up to `EXAMPLES_PER_JOB` of a mailbox's waiting examples. `more` when
 * others still wait; `failed` when the model gave no usable answer, so the job
 * is tried again later. A deleted mailbox is left alone; one whose spam
 * filter is now off loses its examples.
 */
export async function embedSpamExamples(env: AppEnv, mailboxId: string): Promise<"done" | "more" | "failed"> {
  // Asking a deleted mailbox's object would make it again, empty.
  const mailbox = await getMailbox(db(env), mailboxId);
  if (!mailbox) return "done";
  const stub = mailboxStub(env, mailboxId);
  if (!aiSettings(mailbox.ai).spam_filter) {
    // Turned off after these were kept: they go, as the others did.
    await stub.clearSpamExamples();
    return "done";
  }
  const pending = await stub.pendingSpamExamples(EXAMPLES_PER_JOB);
  if (pending.length === 0) return "done";
  const input = { text: pending.map(exampleText), truncate_inputs: true };
  const vectors = await runModel(env, EMBEDDER.name, input, (output) => readEmbeddings(output, pending.length), {
    timeoutMs: EMBED_TIMEOUT_MS,
  });
  if (!vectors) return "failed";
  const left = await stub.saveSpamExampleVectors(
    EMBEDDER.name,
    pending.map((p, i) => ({ message_id: p.message_id, vector: vectors[i]! })),
  );
  return left > 0 ? "more" : "done";
}
