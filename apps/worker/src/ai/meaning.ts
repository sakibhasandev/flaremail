// Search by meaning (docs/ai-features.md, 4.9). While `semantic_search` is on, every message
// but drafts has a vector in a Vectorize index of the mailbox's own, made by SEARCH_EMBEDDER
// from its sender, recipients, subject and the start of its text. The mailbox object keeps
// track of which messages have one, and the queue (`search_index` jobs) embeds the rest and
// deletes the vectors of deleted mail. A search that asks for the best matches first embeds
// its words, asks the index for the nearest messages, keeps those close enough, and hands them
// to the mailbox object, which drops any the query's operators leave out and ranks them with
// its full-text matches.
//
// The index is the mailbox's own, named in D1 (`mailboxes.search_index`), so one mailbox's
// vectors never meet another's, and turning the feature off deletes it whole.

import type { MailboxRow } from "../directory/directory";
import { getMailbox } from "../directory/directory";
import { db } from "../directory/db";
import { mailboxes } from "../directory/schema";
import { createIndex, deleteIndex, deleteVectors, isMissingIndex, queryVectors, upsertVectors } from "../cloudflare/vectorize";
import { mailboxStub, type AppEnv } from "../env";
import type { SearchIndexItem, SearchIndexWork } from "../mailbox/types";
import { parseSearchQuery } from "../mailbox/mailbox";
import { eq } from "drizzle-orm";
import { SEARCH_EMBEDDER } from "./models";
import { embeddingVectors, runModel } from "./run";
import { aiSettings } from "./settings";

/** Messages a job embeds: two calls to the model, one upsert. */
export const INDEX_BATCH = 100;
/** Texts per call to the model; 60 of 2,000 characters took 3.3 seconds on 2026-12-15. */
const EMBED_BATCH = 50;
/** Deleted messages' vectors a job deletes. */
const DELETE_BATCH = 1000;
const EMBED_TIMEOUT_MS = 30_000;
/** A search waits this long for its words' vector, and as long again for the index. */
const QUERY_TIMEOUT_MS = 5_000;
/** Messages a search asks the index for: the most it returns without values. */
const NEAREST = 100;

/**
 * How close a message must be to a search to count as found: a cosine similarity of at least
 * MEANING_FLOOR, and no more than MEANING_SPREAD below the best match's. The index always has
 * a nearest message, so without these every search would find something. Set on 2026-12-15
 * from 20 messages and 22 searches in English: the message each search meant scored 0.64 to
 * 0.82, and searches for something no message was about found nothing above 0.64 but one
 * (0.655). To be checked on a real mailbox (docs/ai-features.md, section 6).
 */
export const MEANING_FLOOR = 0.64;
const MEANING_SPREAD = 0.05;

/** What a message's vector is made from, in the form the model expects of a document. */
export function documentText(m: Omit<SearchIndexItem, "id">): string {
  const subject = m.subject.replace(/\s+/g, " ").trim() || "none";
  const to = m.recipients.trim() ? `\nTo: ${m.recipients.trim()}` : "";
  return `title: ${subject} | text: From: ${m.sender.trim()}${to}\n\n${m.body.trim()}`;
}

/** What a search's vector is made from. */
export function queryText(words: string): string {
  return `task: search result | query: ${words}`;
}

/** Reads the search embedder's answer for `n` texts, or null when it is not that. */
export function readVectors(output: unknown, n: number): Float32Array[] | null {
  return embeddingVectors(output, n, SEARCH_EMBEDDER.dimensions);
}

async function embed(env: AppEnv, texts: string[], timeoutMs: number, signal?: AbortSignal): Promise<Float32Array[] | null> {
  const input = { input: texts, dimensions: SEARCH_EMBEDDER.dimensions };
  return runModel(env, SEARCH_EMBEDDER.name, input, (output) => readVectors(output, texts.length), { timeoutMs, signal });
}

/**
 * The words of a search that search by meaning reads, or null when it should not: no words
 * left after the operators, or an exact phrase or a field such as `from:`, which ask for
 * exactly those words.
 */
export function meaningWords(q: string): string | null {
  const text = parseSearchQuery(q).text;
  if (text.includes('"') || /(?:^|\s)(?:from|to|cc|subject|body):/i.test(text)) return null;
  const words = text.replace(/\s+/g, " ").trim();
  return /[\p{L}\p{N}]/u.test(words) ? words.slice(0, 500) : null;
}

/** Keeps the matches close enough to count, best first. */
export function closeEnough(matches: { id: string; score: number }[]): string[] {
  const sorted = [...matches].sort((a, b) => b.score - a.score);
  const best = sorted[0]?.score ?? 0;
  const cut = Math.max(MEANING_FLOOR, best - MEANING_SPREAD);
  return sorted.filter((m) => m.score >= cut).map((m) => m.id);
}

/**
 * Messages of the mailbox that the search's words are about, best first; empty when search by
 * meaning is off, does not apply to the query, or Workers AI or Vectorize fails, so the search
 * still answers with its full-text matches.
 */
export async function findByMeaning(env: AppEnv, mailbox: MailboxRow, q: string, signal?: AbortSignal): Promise<string[]> {
  if (!aiSettings(mailbox.ai).semantic_search || !mailbox.search_index) return [];
  const words = meaningWords(q);
  if (!words) return [];
  const [vector] = (await embed(env, [queryText(words)], QUERY_TIMEOUT_MS, signal)) ?? [];
  if (!vector) return [];
  try {
    const timeout = AbortSignal.timeout(QUERY_TIMEOUT_MS);
    const matches = await queryVectors(env, mailbox.search_index, vector, NEAREST, signal ? AbortSignal.any([signal, timeout]) : timeout);
    return closeEnough(matches);
  } catch (err) {
    console.warn(`Vectorize query failed: ${err instanceof Error ? err.message : String(err)}`);
    return [];
  }
}

// ---------------------------------------------------------------- turning it on and off

/**
 * Makes the mailbox's index, before `semantic_search` is saved as on. Throws a 400 that says
 * what to change when the API token may not use Vectorize.
 */
export async function createSearchIndex(env: AppEnv, mailboxId: string): Promise<string> {
  return createIndex(env, mailboxId, SEARCH_EMBEDDER.dimensions);
}

/**
 * After `semantic_search` was saved: starts filling a new index, or stops and has the queue
 * delete the old one. `before` and `after` are the mailbox's index names.
 */
export async function searchIndexChanged(env: AppEnv, mailboxId: string, before: string | null, after: string | null): Promise<void> {
  if (before === after) return;
  const stub = mailboxStub(env, mailboxId);
  if (after) await stub.startSearchIndex(mailboxId);
  else await stub.stopSearchIndex();
  if (before) await env.EVENTS.send({ kind: "drop_search_index", index: before });
}

// ---------------------------------------------------------------- the queue

/**
 * Brings a mailbox's index up to date: embeds up to `INDEX_BATCH` messages that lack a vector
 * and deletes deleted messages' vectors. `more` when work is left, for another job; `failed`
 * when Workers AI or Vectorize failed, so the job is tried again later.
 */
export async function indexMailbox(env: AppEnv, mailboxId: string): Promise<"done" | "more" | "failed"> {
  // Asking a deleted mailbox's object would make it again, empty.
  const mailbox = await getMailbox(db(env), mailboxId);
  if (!mailbox) return "done";
  const stub = mailboxStub(env, mailboxId);
  const index = mailbox.search_index;
  if (!aiSettings(mailbox.ai).semantic_search || !index) {
    await stub.stopSearchIndex();
    return "done";
  }
  const work = await stub.searchIndexWork(INDEX_BATCH, DELETE_BATCH);
  if (!work) {
    // The object missed being told: it starts now, and queues its own job.
    await stub.startSearchIndex(mailboxId);
    return "done";
  }
  try {
    if (!(await updateIndex(env, index, work))) return "failed";
  } catch (err) {
    if (isMissingIndex(err)) return replaceLostIndex(env, mailboxId, index);
    console.warn(`Search index job failed: ${err instanceof Error ? err.message : String(err)}`);
    return "failed";
  }
  const more = await stub.searchIndexDone({ upto: work.upto, embedded: work.items.map((m) => m.id), deleted: work.deletes });
  return more ? "more" : "done";
}

/** Deletes the vectors of the work's deleted mail and adds its messages'. False when Workers AI failed; throws when Vectorize does. */
async function updateIndex(env: AppEnv, index: string, work: SearchIndexWork): Promise<boolean> {
  await deleteVectors(env, index, work.deletes);
  if (!work.items.length) return true;
  const vectors = await embedDocuments(env, work.items);
  if (!vectors) return false;
  await upsertVectors(
    env,
    index,
    work.items.map((m, i) => ({ id: m.id, values: vectors[i]! })),
  );
  return true;
}

/** The vectors of messages, `EMBED_BATCH` to a call to the model. Null when a call fails. */
async function embedDocuments(env: AppEnv, items: SearchIndexItem[]): Promise<Float32Array[] | null> {
  const vectors: Float32Array[] = [];
  for (let i = 0; i < items.length; i += EMBED_BATCH) {
    const made = await embed(env, items.slice(i, i + EMBED_BATCH).map(documentText), EMBED_TIMEOUT_MS);
    if (!made) return null;
    vectors.push(...made);
  }
  return vectors;
}

/**
 * The index was deleted outside flaremail, such as in the dashboard. If the mailbox still
 * names it, it gets a new one, filled from the start; if it names another or none, the
 * feature was turned off or on again meanwhile, and there is nothing to do.
 */
async function replaceLostIndex(env: AppEnv, mailboxId: string, lost: string): Promise<"done" | "failed"> {
  const mailbox = await getMailbox(db(env), mailboxId);
  if (!mailbox || mailbox.search_index !== lost || !aiSettings(mailbox.ai).semantic_search) return "done";
  let name: string;
  try {
    name = await createSearchIndex(env, mailboxId);
  } catch (err) {
    console.warn(`Could not replace a lost search index: ${err instanceof Error ? err.message : String(err)}`);
    return "failed";
  }
  await db(env).update(mailboxes).set({ search_index: name }).where(eq(mailboxes.id, mailboxId));
  await mailboxStub(env, mailboxId).startSearchIndex(mailboxId);
  return "done";
}

/** Deletes an index that a mailbox no longer uses. */
export async function dropSearchIndex(env: AppEnv, index: string): Promise<void> {
  await deleteIndex(env, index);
}
