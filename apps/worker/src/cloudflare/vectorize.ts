// Vectorize, through the Cloudflare REST API with flaremail's API token, for search by
// meaning (docs/ai-features.md, 4.9). A binding would need its index to exist before
// every deploy, which Wrangler and the Deploy button do not create; the API lets the
// Worker make each mailbox's index when an admin turns the feature on.
//
// Facts from trying the API on 2026-12-15: a name in use is 409 (code 3002), a missing
// index 404 (3000), a deleted one 410 (3005). Upserts are queued and became searchable
// after two to three minutes. Making an index again under a name deleted a moment
// before succeeded, but the new index then answered as deleted, so every index gets a
// name of its own.

import type { VectorStore } from "@flaremail/core/platform";
import { randomId } from "@flaremail/core/lib/crypto";
import { badRequest } from "@flaremail/core/lib/errors";
import { accountId, cf, CloudflareApiError, cfRequest } from "./api";
import type { CloudflarePlatform } from "./platform";
import { isPermissionError } from "./web";

/** Vectors per upsert; the API takes up to 5,000. */
const UPSERT_BATCH = 1000;
/** IDs per delete; the API names no limit. */
const DELETE_BATCH = 1000;
/** The most matches a query returns without values or metadata. */
const MAX_TOP_K = 100;

interface VectorMatch {
  id: string;
  score: number;
}

const unavailable = () =>
  badRequest(
    "Search by meaning keeps its index in Vectorize, and flaremail's Cloudflare API token may not use it. " +
      "Add the Vectorize: Edit permission to the token (in the Cloudflare dashboard, My Profile → API Tokens → edit it), then turn the feature on again.",
  );

/** The account the indexes are in. */
async function account(env: CloudflarePlatform): Promise<string> {
  const id = await accountId(env).catch(() => null);
  if (!id) {
    throw badRequest(
      "Search by meaning needs flaremail's Cloudflare API token, with Vectorize: Edit, and the account ID (CF_ACCOUNT_ID). Set them, then turn the feature on again.",
    );
  }
  return id;
}

const indexPath = (acct: string, name: string) => `/accounts/${acct}/vectorize/v2/indexes/${encodeURIComponent(name)}`;

/** Whether an error says the index is gone: never made, or deleted. */
function isMissingIndex(err: unknown): boolean {
  return err instanceof CloudflareApiError && (err.httpStatus === 404 || err.httpStatus === 410 || err.errors.some((e) => e.code === 3000 || e.code === 3005));
}

/**
 * Checks that the token may use Vectorize, before a setting turns search by meaning on for
 * mailboxes made later. Throws a 400 that says what to add when it may not.
 */
async function checkVectorize(env: CloudflarePlatform): Promise<void> {
  const acct = await account(env);
  try {
    await cf(env, "GET", `/accounts/${acct}/vectorize/v2/indexes`);
  } catch (err) {
    if (isPermissionError(err)) throw unavailable();
    throw err;
  }
}

/** Makes a mailbox's index, named after it with a suffix of its own, and returns the name. */
async function createIndex(env: CloudflarePlatform, mailboxId: string, dimensions: number): Promise<string> {
  const acct = await account(env);
  // Index names are lower-case letters, digits, `-` and `_`; mailbox IDs already are.
  const name = `flaremail-${mailboxId.toLowerCase()}-${randomId("x", 6).slice(2)}`;
  try {
    await cf(env, "POST", `/accounts/${acct}/vectorize/v2/indexes`, {
      name,
      description: "flaremail: search by meaning for one mailbox. flaremail deletes it when the feature is turned off.",
      config: { dimensions, metric: "cosine" },
    });
  } catch (err) {
    if (isPermissionError(err)) throw unavailable();
    throw err;
  }
  return name;
}

/** Deletes an index. One already gone counts as deleted. */
async function deleteIndex(env: CloudflarePlatform, name: string): Promise<void> {
  const acct = await account(env);
  try {
    await cf(env, "DELETE", indexPath(acct, name));
  } catch (err) {
    if (!isMissingIndex(err)) throw err;
  }
}

/** Adds vectors, or replaces those with the same IDs. They become searchable a few minutes later. */
async function upsertVectors(env: CloudflarePlatform, name: string, vectors: { id: string; values: Float32Array | number[] }[]): Promise<void> {
  if (vectors.length === 0) return;
  const acct = await account(env);
  for (let i = 0; i < vectors.length; i += UPSERT_BATCH) {
    const body = vectors
      .slice(i, i + UPSERT_BATCH)
      .map((v) => JSON.stringify({ id: v.id, values: Array.from(v.values, (x) => Math.round(x * 1e6) / 1e6) }))
      .join("\n");
    await cfRequest(env, "POST", `${indexPath(acct, name)}/upsert?unparsable-behavior=error`, { body, contentType: "application/x-ndjson" });
  }
}

/** Deletes vectors by ID. IDs the index does not have are ignored. */
async function deleteVectors(env: CloudflarePlatform, name: string, ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  const acct = await account(env);
  for (let i = 0; i < ids.length; i += DELETE_BATCH) {
    await cf(env, "POST", `${indexPath(acct, name)}/delete_by_ids`, { ids: ids.slice(i, i + DELETE_BATCH) });
  }
}

/** The `topK` vectors nearest to `vector`, best first, with their cosine similarity. */
async function queryVectors(
  env: CloudflarePlatform,
  name: string,
  vector: Float32Array | number[],
  topK: number,
  signal?: AbortSignal,
): Promise<VectorMatch[]> {
  const acct = await account(env);
  const body = JSON.stringify({ vector: Array.from(vector), topK: Math.min(topK, MAX_TOP_K), returnValues: false, returnMetadata: "none" });
  const result = await cfRequest<{ matches?: { id?: unknown; score?: unknown }[] }>(
    env,
    "POST",
    `${indexPath(acct, name)}/query`,
    { body, contentType: "application/json" },
    signal,
  );
  return (result?.matches ?? []).flatMap((m) =>
    typeof m.id === "string" && typeof m.score === "number" && Number.isFinite(m.score) ? [{ id: m.id, score: m.score }] : [],
  );
}

/** Vectorize as flaremail's vector store. */
export function vectorize(env: CloudflarePlatform): VectorStore {
  return {
    check: () => checkVectorize(env),
    createIndex: (mailboxId, dimensions) => createIndex(env, mailboxId, dimensions),
    deleteIndex: (name) => deleteIndex(env, name),
    upsert: (name, vectors) => upsertVectors(env, name, vectors),
    delete: (name, ids) => deleteVectors(env, name, ids),
    query: (name, vector, topK, signal) => queryVectors(env, name, vector, topK, signal),
    isMissingIndex,
  };
}
