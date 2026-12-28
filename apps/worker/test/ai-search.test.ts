// Search by meaning (docs/ai-features.md, 4.9): what a message's and a search's vectors are
// made from, which matches count, turning the feature on and off (which makes and deletes the
// mailbox's Vectorize index), the queue jobs that fill the index and delete deleted mail's
// vectors, and searches with the best matches first.
//
// Workers AI and Vectorize have no local version: these tests give the routes and the queue a
// stand-in `AI`, and answer the Cloudflare API, Vectorize's included, from memory. Storage is
// shared by the tests in this file, so they build on each other.

import { beforeAll, describe, expect, it, vi } from "vitest";
import { createExecutionContext, createMessageBatch, getQueueResult, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { Mailbox, MessageSummary, Page, SearchIndexStatus } from "@flaremail/api";
import type { Bindings } from "../src/cloudflare/bindings";
import { SEARCH_EMBEDDER } from "@flaremail/core/ai/models";
import {
  closeEnough,
  documentText,
  dropLeftoverIndexes,
  indexMailbox,
  INDEX_BATCH,
  MEANING_FLOOR,
  meaningWords,
  queryText,
  readVectors,
} from "@flaremail/core/ai/meaning";
import { getMailbox, getSetting } from "@flaremail/core/directory/directory";
import { invalidateConfig } from "@flaremail/core/config";
import { handleEventsBatch, type EventsMessage } from "@flaremail/core/queues/events";
import { cloudflarePlatform } from "../src/cloudflare/platform";
import { aliceMailbox, cfError, deliver, fetchApp, json, jsonBody, ok, stubCloudflare, textMessage, WEB, type CloudflareCall, platform } from "./helpers";

const appEnv = env as unknown as Bindings;
const DIMS = SEARCH_EMBEDDER.dimensions;

// ---------------------------------------------------------------- a stand-in embedder

/** Topics the stand-in tells apart: a text about one gets a vector along that topic's axis. */
const TOPICS: RegExp[] = [/plumb|pipe|leak|estimate|quote/i, /flight|airline|boarding|depart/i, /lunch|dinner|biryani/i];

function vectorFor(text: string): number[] {
  // What a document's vector is made from leads with its title; a search's with its words.
  const topic = TOPICS.findIndex((t) => t.test(text));
  return Array.from({ length: DIMS }, (_, i) => (topic >= 0 ? (i === topic ? 1 : 0) : i === DIMS - 1 ? 1 : 0));
}

/** Embeddings as Workers AI returns them for `embeddinggemma-2`: an OpenAI-style list. */
function embeddings(input: { input: string[] }) {
  return { object: "list", data: input.input.map((t, index) => ({ object: "embedding", index, embedding: vectorFor(t) })) };
}

// ---------------------------------------------------------------- a stand-in Vectorize

const indexes = new Map<string, Map<string, number[]>>();
let vectorizeDown = false;
let mayUseVectorize = true;

function cosine(a: number[], b: number[]): number {
  let dot = 0;
  let x = 0;
  let y = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i]! * b[i]!;
    x += a[i]! ** 2;
    y += b[i]! ** 2;
  }
  return dot / (Math.sqrt(x * y) || 1);
}

/** Lists the account's indexes, or makes one. */
function indexList(method: string, body: unknown): Response {
  if (method === "GET") return ok([...indexes.keys()].map((n) => ({ name: n })));
  const b = body as { name: string; config: unknown };
  if (indexes.has(b.name)) return cfError(409, { code: 3002, message: "vectorize.index.duplicate_name" });
  indexes.set(b.name, new Map());
  return ok({ name: b.name, config: b.config });
}

/** Stores vectors, sent as NDJSON. */
function upsert(index: Map<string, number[]>, body: unknown): Response {
  // One line reads as JSON already.
  const lines = typeof body === "string" ? body.split("\n").map((l) => JSON.parse(l) as unknown) : [body];
  for (const v of lines as { id: string; values: number[] }[]) index.set(v.id, v.values);
  return ok({ mutationId: "m" });
}

/** The vectors nearest the one asked about, best first. */
function query(index: Map<string, number[]>, body: unknown): Response {
  const q = body as { vector: number[]; topK: number };
  const matches = [...index.entries()]
    .map(([id, v]) => ({ id, score: cosine(v, q.vector) }))
    .sort((a, b) => b.score - a.score)
    .slice(0, q.topK);
  return ok({ count: matches.length, matches });
}

/** A call to one index: deleting it, or storing, deleting or querying its vectors. */
function indexCall(method: string, name: string, action: string | undefined, body: unknown): Response {
  const index = indexes.get(decodeURIComponent(name));
  if (!index) return cfError(404, { code: 3000, message: "vectorize.index.not_found" });
  if (method === "DELETE") {
    indexes.delete(decodeURIComponent(name));
    return ok(null);
  }
  if (action === "upsert") return upsert(index, body);
  if (action === "delete_by_ids") {
    for (const id of (body as { ids: string[] }).ids) index.delete(id);
    return ok({ mutationId: "m" });
  }
  return query(index, body);
}

function vectorize(method: string, path: string, body: unknown): Response | undefined {
  const m = /^\/accounts\/acc_1\/vectorize\/v2\/indexes(?:\/([^/?]+))?(?:\/(upsert|query|delete_by_ids))?(?:\?.*)?$/.exec(path);
  if (!m) return undefined;
  if (!mayUseVectorize) return cfError(403, { code: 10000, message: "Authentication error" });
  if (vectorizeDown) return cfError(500, { code: 1, message: "Internal error" });
  const [, name, action] = m;
  return name ? indexCall(method, name, action, body) : indexList(method, body);
}

// ---------------------------------------------------------------- what the model is shown

describe("what search by meaning reads", () => {
  it("makes a message's text and a search's in the forms the model expects", () => {
    expect(documentText({ sender: "Mike Rossi mike@rossi.test", recipients: "Sid sid@example.com", subject: "Estimate\n for  work", body: " Hi, $640. " })).toBe(
      "title: Estimate for work | text: From: Mike Rossi mike@rossi.test\nTo: Sid sid@example.com\n\nHi, $640.",
    );
    expect(documentText({ sender: "a@b.test", recipients: "", subject: "", body: "x" })).toBe("title: none | text: From: a@b.test\n\nx");
    expect(queryText("the plumber's quote")).toBe("task: search result | query: the plumber's quote");
  });

  it("reads the words a search means, leaving out operators, and skips exact searches", () => {
    expect(meaningWords("the plumber's quote in:inbox after:2026/01/01 is:unread")).toBe("the plumber's quote");
    expect(meaningWords("in:trash has:attachment")).toBeNull();
    expect(meaningWords('"exact words"')).toBeNull();
    expect(meaningWords("from:mike estimate")).toBeNull();
    expect(meaningWords("subject:quote")).toBeNull();
    expect(meaningWords("  -- ")).toBeNull();
  });

  it("counts a match only above the floor and close to the best", () => {
    expect(closeEnough([])).toEqual([]);
    expect(closeEnough([{ id: "a", score: MEANING_FLOOR - 0.01 }])).toEqual([]);
    expect(
      closeEnough([
        { id: "far", score: 0.7 },
        { id: "best", score: 0.8 },
        { id: "near", score: 0.77 },
      ]),
    ).toEqual(["best", "near"]);
  });

  it("reads embeddings as a list of objects or of arrays, of the right size only", () => {
    expect(readVectors(embeddings({ input: ["a", "b"] }), 2)).toHaveLength(2);
    expect(readVectors({ result: { data: [vectorFor("a")] } }, 1)?.[0]).toHaveLength(DIMS);
    expect(readVectors(embeddings({ input: ["a"] }), 2)).toBeNull();
    expect(readVectors({ data: [{ embedding: [1, 2, 3] }] }, 1)).toBeNull();
    expect(readVectors({ data: [Array(DIMS).fill("x")] }, 1)).toBeNull();
  });
});

// ---------------------------------------------------------------- the feature

describe("search by meaning", () => {
  const calls: CloudflareCall[] = [];
  stubCloudflare(calls, vectorize);

  let sid: Mailbox;
  const aiCalls: { model: string; input: any }[] = [];
  const sent: EventsMessage[] = [];
  let aiDown = false;
  const bindings = {
    ...appEnv,
    FLAREMAIL_CF_API_TOKEN: "cf-token",
    CF_ACCOUNT_ID: "acc_1",
    AI: {
      run: async (model: string, input: any) => {
        aiCalls.push({ model, input });
        if (aiDown) throw new Error("3040: capacity");
        return embeddings(input);
      },
    },
    EVENTS: {
      send: async (body: EventsMessage) => void sent.push(body),
      sendBatch: async (b: { body: EventsMessage }[]) => void sent.push(...b.map((x) => x.body)),
    },
  } as unknown as Bindings;

  /** A request to the web hostname, signed in as the owner, with the stand-ins. */
  const web = (path: string, init: { method?: string; body?: unknown } = {}) => {
    const headers: Record<string, string> = { Origin: WEB };
    const body = jsonBody(headers, init.body);
    return fetchApp(new Request(`${WEB}${path}`, { method: init.method ?? "GET", headers, body }), bindings);
  };
  const mb = () => `/v1/mailboxes/${sid.id}`;
  const stub = () => appEnv.MAILBOX.getByName(sid.id);
  const row = async () => (await getMailbox(platform.db, sid.id))!;
  const status = () => json<SearchIndexStatus>(web(`${mb()}/ai/search-index`));
  const setOn = (on: boolean) => web(mb(), { method: "PATCH", body: { ai: { semantic_search: on } } });
  const searchFor = (q: string, sort = "relevance") =>
    json<Page<MessageSummary>>(web(`${mb()}/messages?q=${encodeURIComponent(q)}&sort=${sort}`)).then((p) => p.items.map((m) => m.subject));
  const vectorizeCalls = (kind: string) => calls.filter((c) => c.path.includes("/vectorize/") && c.path.split("?")[0]!.endsWith(kind));
  const index = async () => indexes.get((await row()).search_index!)!;
  /** Runs one search index job, as the queue would. */
  async function consume(body: EventsMessage) {
    const batch = createMessageBatch("flaremail-events", [{ id: "m1", timestamp: new Date(), attempts: 1, body }]);
    const ctx = createExecutionContext();
    await handleEventsBatch(batch as MessageBatch<EventsMessage>, cloudflarePlatform(bindings));
    return getQueueResult(batch, ctx);
  }
  /** Runs jobs until the index has caught up. */
  async function catchUp() {
    for (let i = 0; i < 20; i++) {
      const result = await indexMailbox(cloudflarePlatform(bindings), sid.id);
      if (result === "done") return;
      if (result === "failed") throw new Error("job failed");
    }
    throw new Error("never caught up");
  }

  beforeAll(async () => {
    const { me } = await aliceMailbox();
    sid = await json<Mailbox>(
      web("/v1/mailboxes", { method: "POST", body: { display_name: "Sid", address: "sid@example.com", user_ids: [me.user!.id] } }),
    );
    const to = "sid@example.com";
    await deliver(
      textMessage({ to, from: "Mike Rossi <mike@rossi.test>", subject: "Estimate for bathroom work", body: "Fixing the leaking pipe comes to $640." }),
      "mike@rossi.test",
      to,
    );
    await deliver(textMessage({ to, from: "Air <noreply@air.test>", subject: "Your booking", body: "Flight TK712 departs at 01:45." }), "noreply@air.test", to);
    await deliver(textMessage({ to, from: "Mom <mom@home.test>", subject: "Sunday", body: "Lunch on Sunday? I am making biryani." }), "mom@home.test", to);
    invalidateConfig();
  });

  it("is off until an admin turns it on, and leaves the order of searches alone", async () => {
    expect(await status()).toEqual({ state: "off", indexed: 0, total: 0 });
    expect(await searchFor("the plumber's quote")).toEqual([]);
    expect(aiCalls).toHaveLength(0);
    await expect(json(web(`${mb()}/messages?q=x&sort=best`))).rejects.toThrow(/400/);
  });

  it("is not turned on when the API token may not use Vectorize", async () => {
    mayUseVectorize = false;
    const res = await setOn(true);
    mayUseVectorize = true;
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("Vectorize: Edit");
    expect((await row()).ai.semantic_search).toBeFalsy();
    expect((await row()).search_index).toBeNull();
  });

  it("makes the mailbox an index of its own when turned on, and starts adding its mail", async () => {
    const res = await json<Mailbox>(setOn(true));
    expect(res.ai.semantic_search).toBe(true);
    const name = (await row()).search_index!;
    expect(name).toMatch(new RegExp(`^flaremail-${sid.id}-[a-z0-9]{6}$`));
    const create = calls.filter((c) => c.method === "POST" && c.path === "/accounts/acc_1/vectorize/v2/indexes").at(-1);
    expect(create?.body).toMatchObject({ name, config: { dimensions: DIMS, metric: "cosine" } });
    expect(await status()).toEqual({ state: "indexing", indexed: 0, total: 3 });
  });

  it("embeds the mailbox's mail from the queue, and leaves drafts out", async () => {
    await json(web(`${mb()}/drafts`, { method: "POST", body: { to: [{ address: "mike@rossi.test" }], subject: "Re: estimate", text: "About the pipe" } }));
    const result = await consume({ kind: "search_index", mailbox_id: sid.id });
    expect(result.explicitAcks).toEqual(["m1"]);
    expect(aiCalls).toHaveLength(1);
    expect(aiCalls[0]!.model).toBe(SEARCH_EMBEDDER.name);
    expect(aiCalls[0]!.input.dimensions).toBe(DIMS);
    expect(aiCalls[0]!.input.input).toHaveLength(3);
    expect(aiCalls[0]!.input.input[0]).toMatch(/^title: Estimate for bathroom work \| text: From: Mike Rossi mike@rossi\.test\nTo: .*sid@example\.com.*\n\nFixing the leaking pipe/);
    expect((await index()).size).toBe(3);
    expect(await status()).toEqual({ state: "ready", indexed: 3, total: 3 });
    // Nothing left: no call.
    expect(await indexMailbox(cloudflarePlatform(bindings), sid.id)).toBe("done");
    expect(aiCalls).toHaveLength(1);
  });

  it("finds mail by what it is about, with the best matches first", async () => {
    // No message has the words "plumber" or "quote": full-text search alone finds nothing.
    expect(await searchFor("the plumber's quote", "newest")).toEqual([]);
    expect(await searchFor("the plumber's quote")).toEqual(["Estimate for bathroom work"]);
    expect(aiCalls.at(-1)!.input.input).toEqual(["task: search result | query: the plumber's quote"]);
    // Mail about nothing near the search is not found.
    expect(await searchFor("tax return")).toEqual([]);
    // A message both found by its words and by meaning comes first.
    expect((await searchFor("flight")).at(0)).toBe("Your booking");
  });

  it("narrows what it finds with the query's operators, and skips exact searches", async () => {
    expect(await searchFor("the plumber's quote in:trash")).toEqual([]);
    expect(await searchFor("the plumber's quote has:attachment")).toEqual([]);
    expect(await searchFor("the plumber's quote is:unread")).toEqual(["Estimate for bathroom work"]);
    const queries = vectorizeCalls("/query").length;
    expect(await searchFor('"plumber\'s quote"')).toEqual([]);
    expect(await searchFor("from:mike quote")).toEqual([]);
    expect(vectorizeCalls("/query")).toHaveLength(queries);
  });

  it("still answers with full-text matches when Workers AI or Vectorize fails", async () => {
    vectorizeDown = true;
    expect(await searchFor("leaking pipe")).toEqual(["Estimate for bathroom work"]);
    vectorizeDown = false;
    aiDown = true;
    expect(await searchFor("leaking pipe")).toEqual(["Estimate for bathroom work"]);
    aiDown = false;
  });

  it("adds new mail, and copies, with a job of its own", async () => {
    await deliver(
      textMessage({ to: "sid@example.com", from: "Joe <joe@plumbing.test>", subject: "Second opinion", body: "I could do the pipe for $500." }),
      "joe@plumbing.test",
      "sid@example.com",
    );
    expect(await status()).toMatchObject({ state: "indexing", indexed: 3, total: 4 });
    await catchUp();
    expect((await index()).size).toBe(4);
    expect(await searchFor("the plumber's quote")).toEqual(expect.arrayContaining(["Estimate for bathroom work", "Second opinion"]));

    // A copy, as a mail app makes one, is a message of its own.
    const folders = (await json<Page<{ id: number; role: string | null }>>(web(`${mb()}/folders`))).items;
    const archive = folders.find((f) => f.role === "archive")!.id;
    const estimate = (await json<Page<MessageSummary>>(web(`${mb()}/messages?q=${encodeURIComponent("subject:bathroom")}`))).items[0]!;
    const copied = await json<{ items: { new_id?: string }[] }>(
      web(`${mb()}/messages/batch`, { method: "POST", body: { action: "copy", ids: [estimate.id], to_folder_id: archive } }),
    );
    const copyId = copied.items[0]!.new_id!;
    expect(await status()).toMatchObject({ state: "indexing", total: 5 });
    await catchUp();
    expect((await index()).has(copyId)).toBe(true);
    await json(web(`${mb()}/messages/batch`, { method: "POST", body: { action: "delete", ids: [copyId] } }));
    await catchUp();
    expect((await index()).has(copyId)).toBe(false);
  });

  it("embeds a draft that stops being one after the index passed it", async () => {
    const drafts = await json<Page<MessageSummary>>(web(`${mb()}/messages?folder=drafts`));
    const draft = drafts.items.find((m) => m.subject === "Re: estimate")!;
    const folders = (await json<Page<{ id: number; role: string | null }>>(web(`${mb()}/folders`))).items;
    const archive = folders.find((f) => f.role === "archive")!.id;
    const before = await status();
    expect(before.state).toBe("ready");
    expect((await index()).has(draft.id)).toBe(false);

    // Out of Drafts but still flagged a draft: not yet mail to search.
    await json(web(`${mb()}/messages/batch`, { method: "POST", body: { action: "move", ids: [draft.id], to_folder_id: archive } }));
    expect(await status()).toEqual(before);
    // No longer a draft at all: it waits for a vector, behind where the index has got to.
    await json(web(`${mb()}/messages/batch`, { method: "POST", body: { action: "flags", ids: [draft.id], flags: { remove: ["\\Draft"] } } }));
    expect(await status()).toEqual({ state: "indexing", indexed: before.total, total: before.total + 1 });
    const work = await stub().searchIndexWork(10, 10);
    expect(work!.items.map((m) => m.id)).toEqual([draft.id]);
    await catchUp();
    expect((await index()).has(draft.id)).toBe(true);
    expect(await status()).toEqual({ state: "ready", indexed: before.total + 1, total: before.total + 1 });
    expect(await stub().searchIndexWork(10, 10)).toMatchObject({ items: [] });

    // Deleted again, so that the searches below find what they did.
    await json(web(`${mb()}/messages/batch`, { method: "POST", body: { action: "delete", ids: [draft.id] } }));
    await catchUp();
    expect((await index()).has(draft.id)).toBe(false);
  });

  it("deletes a deleted message's vector, including one deleted while it was being embedded", async () => {
    const found = await json<Page<MessageSummary>>(web(`${mb()}/messages?q=${encodeURIComponent("subject:second")}`));
    const id = found.items[0]!.id;
    await json(web(`${mb()}/messages/batch`, { method: "POST", body: { action: "delete", ids: [id] } }));
    await catchUp();
    expect(vectorizeCalls("/delete_by_ids").at(-1)?.body).toEqual({ ids: [id] });
    expect((await index()).has(id)).toBe(false);
    expect(await searchFor("the plumber's quote")).toEqual(["Estimate for bathroom work"]);

    // A message the job embedded, deleted before the job finished.
    const more = await stub().searchIndexDone({ upto: 0, embedded: ["msg_gone"], deleted: [] });
    expect(more).toBe(true);
    expect((await stub().searchIndexWork(INDEX_BATCH, 10))?.deletes).toEqual(["msg_gone"]);
    await catchUp();
    expect((await stub().searchIndexWork(INDEX_BATCH, 10))?.deletes).toEqual([]);

    // Deleting a folder deletes its messages' vectors, with a job of its own.
    const folder = await json<{ id: number }>(web(`${mb()}/folders`, { method: "POST", body: { name: "Quotes" } }));
    const estimate = (await json<Page<MessageSummary>>(web(`${mb()}/messages?q=${encodeURIComponent("subject:bathroom")}`))).items[0]!;
    const copied = await json<{ items: { new_id?: string }[] }>(
      web(`${mb()}/messages/batch`, { method: "POST", body: { action: "copy", ids: [estimate.id], to_folder_id: folder.id } }),
    );
    const copyId = copied.items[0]!.new_id!;
    await catchUp();
    expect((await index()).has(copyId)).toBe(true);
    const queued = await runInDurableObject(stub(), async (instance) => {
      const objectEnv = (instance as unknown as { env: Bindings }).env;
      const real = objectEnv.EVENTS;
      const out: EventsMessage[] = [];
      objectEnv.EVENTS = { send: async (body: EventsMessage) => void out.push(body) } as unknown as Bindings["EVENTS"];
      try {
        await instance.deleteFolder(folder.id);
      } finally {
        objectEnv.EVENTS = real;
      }
      return out;
    });
    expect(queued).toEqual([{ kind: "search_index", mailbox_id: sid.id }]);
    await catchUp();
    expect((await index()).has(copyId)).toBe(false);
  });

  it("tries again later when Workers AI or Vectorize fails, without losing its place", async () => {
    await deliver(textMessage({ to: "sid@example.com", subject: "Dinner plans", body: "Dinner on Friday?" }), "eve@sender.test", "sid@example.com");
    aiDown = true;
    expect((await consume({ kind: "search_index", mailbox_id: sid.id })).retryMessages).toEqual([{ msgId: "m1" }]);
    aiDown = false;
    vectorizeDown = true;
    expect(await indexMailbox(cloudflarePlatform(bindings), sid.id)).toBe("failed");
    vectorizeDown = false;
    expect(await status()).toMatchObject({ state: "indexing" });
    await catchUp();
    expect(await status()).toMatchObject({ state: "ready" });
  });

  it("makes a new index when its index was deleted outside flaremail", async () => {
    const lost = (await row()).search_index!;
    indexes.delete(lost);
    await deliver(textMessage({ to: "sid@example.com", subject: "Lunch again", body: "Lunch next week?" }), "eve@sender.test", "sid@example.com");
    expect(await indexMailbox(cloudflarePlatform(bindings), sid.id)).toBe("done");
    const replaced = (await row()).search_index!;
    expect(replaced).not.toBe(lost);
    await catchUp();
    expect((await index()).size).toBe((await status()).total);
  });

  it("deletes the index when turned off, and makes a new one when turned on again", async () => {
    const before = (await row()).search_index!;
    sent.length = 0;
    await json(setOn(false));
    expect((await row()).search_index).toBeNull();
    expect(await status()).toEqual({ state: "off", indexed: 0, total: 0 });
    expect(sent).toEqual([{ kind: "drop_search_index", index: before }]);
    // The index is noted until it is deleted, so that a job that runs out of tries is not the end of it.
    const noted = () => getSetting(platform.db, `search_index_drop:${before}`);
    expect(await noted()).not.toBeNull();
    vectorizeDown = true;
    expect((await consume(sent[0]!)).retryMessages).toHaveLength(1);
    expect(await dropLeftoverIndexes(cloudflarePlatform(bindings))).toBe(0);
    vectorizeDown = false;
    expect(indexes.has(before)).toBe(true);
    // The daily timer deletes it.
    expect(await dropLeftoverIndexes(cloudflarePlatform(bindings))).toBe(1);
    expect(indexes.has(before)).toBe(false);
    expect(await noted()).toBeNull();
    // The job, when it comes again, finds the index gone, and that is all it wanted.
    expect((await consume(sent[0]!)).explicitAcks).toEqual(["m1"]);
    expect(await dropLeftoverIndexes(cloudflarePlatform(bindings))).toBe(0);
    // A search no longer asks Workers AI.
    const asked = aiCalls.length;
    expect(await searchFor("the plumber's quote")).toEqual([]);
    expect(aiCalls).toHaveLength(asked);
    // A job left on the queue does nothing.
    expect(await indexMailbox(cloudflarePlatform(bindings), sid.id)).toBe("done");

    await json(setOn(true));
    const after = (await row()).search_index!;
    expect(after).not.toBe(before);
    // A job that was filling the old index when it was turned off reports late: the new index has none of that.
    expect(await stub().searchIndexDone({ index: before, upto: 1000, embedded: [], deleted: [] })).toBe(false);
    expect(await status()).toMatchObject({ state: "indexing", indexed: 0 });
    await catchUp();
    const ready = await status();
    expect(ready).toMatchObject({ state: "ready" });
    expect(indexes.get(after)!.size).toBe(ready.total);
  });

  it("drops a queue message of a kind it does not know, and says so", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const result = await consume({ kind: "from_a_newer_version" } as unknown as EventsMessage);
    expect(result.explicitAcks).toEqual(["m1"]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("from_a_newer_version"));
    warn.mockRestore();
  });

  it("deletes the index with the mailbox", async () => {
    const name = (await row()).search_index!;
    sent.length = 0;
    const res = await web(mb(), { method: "DELETE" });
    expect(res.status).toBe(204);
    expect(sent).toContainEqual({ kind: "drop_search_index", index: name });
  });

  it("checks the token before new mailboxes start with it on", async () => {
    mayUseVectorize = false;
    const refused = await web("/v1/defaults", { method: "PUT", body: { mailbox_ai: { semantic_search: true } } });
    mayUseVectorize = true;
    expect(refused.status).toBe(400);
    expect(await refused.text()).toContain("Vectorize: Edit");
    const saved = await json<{ mailbox_ai: { semantic_search: boolean } }>(
      web("/v1/defaults", { method: "PUT", body: { mailbox_ai: { semantic_search: true } } }),
    );
    expect(saved.mailbox_ai.semantic_search).toBe(true);
    const { me } = { me: await json<{ user: { id: string } }>(web("/v1/me")) };
    const made = await json<Mailbox>(
      web("/v1/mailboxes", { method: "POST", body: { display_name: "Ned", address: "ned@example.com", user_ids: [me.user.id] } }),
    );
    expect(made.ai.semantic_search).toBe(true);
    expect((await getMailbox(platform.db, made.id))?.search_index).toMatch(new RegExp(`^flaremail-${made.id}-`));
    await json(web("/v1/defaults", { method: "PUT", body: { mailbox_ai: { semantic_search: false } } }));
  });
});

// ---------------------------------------------------------------- the mailbox object

describe("the mailbox object's search index", () => {
  it("knows nothing of an index until told, and forgets it when told to stop", async () => {
    const stub = appEnv.MAILBOX.getByName("mbx_searchindexunit000");
    expect(await stub.searchIndexWork(10, 10)).toBeNull();
    expect(await stub.searchIndexDone({ upto: 5, embedded: [], deleted: [] })).toBe(false);
    expect(await stub.searchIndexStatus()).toEqual({ state: "off", indexed: 0, total: 0 });
    const queued = await runInDurableObject(stub, async (instance) => {
      const objectEnv = (instance as unknown as { env: Bindings }).env;
      const real = objectEnv.EVENTS;
      const out: EventsMessage[] = [];
      objectEnv.EVENTS = { send: async (body: EventsMessage) => void out.push(body) } as unknown as Bindings["EVENTS"];
      try {
        await instance.startSearchIndex("mbx_searchindexunit000");
        // Each start queues a job, for a new index.
        await instance.startSearchIndex("mbx_searchindexunit000");
      } finally {
        objectEnv.EVENTS = real;
      }
      return out;
    });
    expect(queued).toEqual([
      { kind: "search_index", mailbox_id: "mbx_searchindexunit000" },
      { kind: "search_index", mailbox_id: "mbx_searchindexunit000" },
    ]);
    expect(await stub.searchIndexWork(10, 10)).toEqual({ items: [], upto: 0, deletes: [] });
    expect(await stub.searchIndexStatus()).toEqual({ state: "ready", indexed: 0, total: 0 });
    await stub.stopSearchIndex();
    expect(await stub.searchIndexWork(10, 10)).toBeNull();
  });
});
