// The events queue's consumer, run on hand-made batches: webhook fan-out and delivery, mailbox
// purges, embedding jobs and index deletions, what is acknowledged and what is retried; and the
// daily sweep of R2 objects that no index row points at. Storage is shared by the tests in this file.

import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:workers";
import type { CreateWebhookResponse, Mailbox, WebhookEvent } from "@flaremail/api";
import type { Bindings } from "../src/cloudflare/bindings";
import { invalidateConfig } from "@flaremail/core/config";
import { getSetting, setSetting } from "@flaremail/core/directory/directory";
import { handleEventsBatch, retryDelay, signWebhook, type EventsMessage } from "@flaremail/core/queues/events";
import { sweep } from "@flaremail/core/queues/sweep";
import { cloudflarePlatform } from "../src/cloudflare/platform";
import { aliceMailbox, deliver, json, textMessage, web, platform } from "./helpers";

const appEnv = env as unknown as Bindings;

let alice: Mailbox;
let hook: CreateWebhookResponse;

beforeAll(async () => {
  ({ mailbox: alice } = await aliceMailbox());
  hook = await json<CreateWebhookResponse>(
    web("/v1/webhooks", {
      method: "POST",
      body: { url: "https://hooks.test/flaremail", events: ["message.received"], scope_type: "mailbox", scope_id: alice.id },
    }),
  );
});

afterEach(() => {
  vi.restoreAllMocks();
});

/** A queue message as the consumer gets it, with what it was told to do. */
function message(body: EventsMessage, attempts = 1) {
  return { id: "m", timestamp: new Date(), body, attempts, ack: vi.fn(), retry: vi.fn() };
}

/** Runs one batch, with a stand-in for the queue, and returns its messages and what was queued. */
async function run(bodies: EventsMessage[], bindings: Partial<Bindings> = {}, attempts = 1) {
  const queued: EventsMessage[] = [];
  const messages = bodies.map((b) => message(b, attempts));
  const events = {
    send: vi.fn(async (body: EventsMessage) => void queued.push(body)),
    sendBatch: vi.fn(async (batch: { body: EventsMessage }[]) => void queued.push(...batch.map((m) => m.body))),
  };
  const batch = { queue: "flaremail-events", messages } as unknown as MessageBatch<EventsMessage>;
  await handleEventsBatch(batch, cloudflarePlatform({ ...appEnv, EVENTS: events, ...bindings } as unknown as Bindings));
  return { messages, queued, events };
}

const acked = (m: ReturnType<typeof message>) => m.ack.mock.calls.length === 1 && m.retry.mock.calls.length === 0;
const retried = (m: ReturnType<typeof message>) => (m.retry.mock.calls.length === 1 ? m.retry.mock.calls[0]![0] : null);

const event = (type: WebhookEvent["type"] = "message.received", mailboxId = alice.id): WebhookEvent => ({
  id: "evt_1",
  type,
  created_at: 1,
  mailbox_id: mailboxId,
  data: { message_id: "msg_1" },
});

/** Answers webhook calls to hooks.test with `status`, and records them. */
function stubHooks(answer: () => Promise<Response>): Request[] {
  const seen: Request[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const req = new Request(input, init);
    seen.push(req);
    return answer();
  });
  return seen;
}

describe("the events queue", () => {
  it("fans an event out to each matching webhook as its own delivery", async () => {
    const { messages, queued } = await run([{ kind: "event", event: event(), domain_ids: [] }]);
    expect(acked(messages[0]!)).toBe(true);
    expect(queued).toEqual([{ kind: "deliver", webhook_id: hook.webhook.id, event: event() }]);
    // No webhook takes this event: nothing is queued.
    const none = await run([{ kind: "event", event: event("message.bounced"), domain_ids: [] }]);
    expect(acked(none.messages[0]!)).toBe(true);
    expect(none.events.sendBatch).not.toHaveBeenCalled();
  });

  it("delivers a signed event, and acknowledges it when the receiver takes it", async () => {
    const seen = stubHooks(async () => new Response("ok"));
    const { messages } = await run([{ kind: "deliver", webhook_id: hook.webhook.id, event: event() }], {}, 3);
    expect(acked(messages[0]!)).toBe(true);
    expect(seen).toHaveLength(1);
    const req = seen[0]!;
    expect(req.url).toBe("https://hooks.test/flaremail");
    expect(req.method).toBe("POST");
    expect(req.headers.get("Flaremail-Event")).toBe("message.received");
    expect(req.headers.get("Flaremail-Delivery")).toBe("evt_1:3");
    const body = await req.text();
    expect(JSON.parse(body)).toEqual(event());
    const signature = req.headers.get("Flaremail-Signature")!;
    const timestamp = Number(/^t=(\d+),/.exec(signature)![1]);
    expect(signature).toBe(await signWebhook(hook.signing_secret, body, timestamp));
  });

  it("retries a delivery the receiver fails or cannot be reached for, later each time", async () => {
    stubHooks(async () => new Response("down", { status: 500 }));
    const failed = await run([{ kind: "deliver", webhook_id: hook.webhook.id, event: event() }], {}, 2);
    expect(retried(failed.messages[0]!)).toEqual({ delaySeconds: retryDelay(2) });
    expect(failed.messages[0]!.ack).not.toHaveBeenCalled();
    vi.restoreAllMocks();
    stubHooks(async () => {
      throw new Error("connection refused");
    });
    const unreachable = await run([{ kind: "deliver", webhook_id: hook.webhook.id, event: event() }], {}, 5);
    expect(retried(unreachable.messages[0]!)).toEqual({ delaySeconds: retryDelay(5) });
    expect([retryDelay(1), retryDelay(2), retryDelay(3), retryDelay(20)]).toEqual([30, 60, 120, 3600]);
  });

  it("drops a delivery whose webhook was deleted, without calling anyone", async () => {
    const seen = stubHooks(async () => new Response("ok"));
    const { messages } = await run([{ kind: "deliver", webhook_id: "whk_gone", event: event() }]);
    expect(acked(messages[0]!)).toBe(true);
    expect(seen).toHaveLength(0);
  });

  it("purges a deleted mailbox's raw messages a page at a time", async () => {
    await appEnv.MESSAGES.put("mailboxes/mbx_purged/a", "a");
    await appEnv.MESSAGES.put("mailboxes/mbx_purged/b", "b");
    await appEnv.MESSAGES.put("mailboxes/mbx_kept/a", "a");
    const { messages, queued } = await run([{ kind: "purge_mailbox", mailbox_id: "mbx_purged" }]);
    expect(acked(messages[0]!)).toBe(true);
    expect((await appEnv.MESSAGES.list({ prefix: "mailboxes/mbx_purged/" })).objects).toHaveLength(0);
    expect(await appEnv.MESSAGES.head("mailboxes/mbx_kept/a")).not.toBeNull();
    // That was all of it: nothing more is queued.
    expect(queued).toEqual([]);

    // A page that was not the last queues the next.
    const list = vi.fn(async () => ({ objects: [{ key: "mailboxes/mbx_big/1" }], truncated: true, cursor: "c1" }));
    const remove = vi.fn(async () => {});
    const big = await run([{ kind: "purge_mailbox", mailbox_id: "mbx_big" }], { MESSAGES: { list, delete: remove } as unknown as R2Bucket });
    expect(acked(big.messages[0]!)).toBe(true);
    expect(list).toHaveBeenCalledWith({ prefix: "mailboxes/mbx_big/", limit: 1000 });
    expect(remove).toHaveBeenCalledWith(["mailboxes/mbx_big/1"]);
    expect(big.queued).toEqual([{ kind: "purge_mailbox", mailbox_id: "mbx_big" }]);
    // An empty page deletes nothing.
    const empty = vi.fn(async () => ({ objects: [], truncated: false }));
    const done = await run([{ kind: "purge_mailbox", mailbox_id: "mbx_none" }], { MESSAGES: { list: empty, delete: remove } as unknown as R2Bucket });
    expect(acked(done.messages[0]!)).toBe(true);
    expect(remove).toHaveBeenCalledTimes(1);
  });

  it("finishes the embedding jobs of a mailbox that is gone", async () => {
    const { messages, queued } = await run([
      { kind: "spam_examples", mailbox_id: "mbx_gone" },
      { kind: "search_index", mailbox_id: "mbx_gone" },
    ]);
    expect(messages.every(acked)).toBe(true);
    expect(queued).toEqual([]);
  });

  it("deletes a search index that is no longer used, and retries when Cloudflare cannot", async () => {
    const calls: string[] = [];
    let answer = () => Response.json({ success: true, errors: [], result: null });
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const req = new Request(input, init);
      calls.push(`${req.method} ${new URL(req.url).pathname}`);
      return answer();
    });
    const bindings = { FLAREMAIL_CF_API_TOKEN: "token", CF_ACCOUNT_ID: "acc_1" };
    invalidateConfig();
    try {
      const { messages } = await run([{ kind: "drop_search_index", index: "flaremail-mbx_1" }], bindings);
      expect(acked(messages[0]!)).toBe(true);
      expect(calls).toEqual(["DELETE /client/v4/accounts/acc_1/vectorize/v2/indexes/flaremail-mbx_1"]);
      answer = () => Response.json({ success: false, errors: [{ code: 10000, message: "Authentication error" }], result: null }, { status: 403 });
      const failed = await run([{ kind: "drop_search_index", index: "flaremail-mbx_1" }], bindings, 4);
      expect(retried(failed.messages[0]!)).toEqual({ delaySeconds: retryDelay(4) });
    } finally {
      invalidateConfig();
    }
  });

  it("retries a message that fails, and goes on with the rest of the batch", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const failing = { sendBatch: async () => Promise.reject(new Error("queue down")), send: async () => {} };
    const messages = [
      message({ kind: "event", event: event(), domain_ids: [] }, 2),
      message({ kind: "unknown" } as unknown as EventsMessage),
      message({ kind: "deliver", webhook_id: "whk_gone", event: event() }),
    ];
    const batch = { queue: "flaremail-events", messages } as unknown as MessageBatch<EventsMessage>;
    await handleEventsBatch(batch, cloudflarePlatform({ ...appEnv, EVENTS: failing } as unknown as Bindings));
    expect(retried(messages[0]!)).toEqual({ delaySeconds: retryDelay(2) });
    expect(error).toHaveBeenCalledWith("events queue message failed", expect.any(Error));
    // A kind this version does not know is acknowledged, so it does not come back forever.
    expect(acked(messages[1]!)).toBe(true);
    expect(acked(messages[2]!)).toBe(true);
  });
});

describe("the sweep", () => {
  const DAY = 24 * 60 * 60 * 1000;
  const later = (ms: number) => {
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + ms);
  };

  it("deletes only objects a day old that no index row points at", async () => {
    await deliver(textMessage({ subject: "kept" }), "eve@sender.test", "alice@example.com");
    const stored = (await appEnv.MESSAGES.list({ prefix: `mailboxes/${alice.id}/` })).objects.map((o) => o.key);
    expect(stored.length).toBeGreaterThan(0);
    await appEnv.MESSAGES.put(`mailboxes/${alice.id}/orphan`, "left behind by a failed delivery");
    await appEnv.MESSAGES.put("mailboxes/mbx_deleted/a", "a");
    await appEnv.MESSAGES.put("mailboxes/mbx_deleted/b", "b");
    await appEnv.MESSAGES.put("mailboxes//no-mailbox", "x");
    // What the purge test kept is in mbx_kept, which is not a mailbox either.
    const keyCount = (await appEnv.MESSAGES.list({ prefix: "mailboxes/" })).objects.filter((o) => o.key.split("/")[1]).length;

    // Too new: a delivery may still be writing them.
    expect(await sweep(platform)).toEqual({ checked: 0, deleted: 0 });

    later(DAY + 60_000);
    const result = await sweep(platform);
    expect(result.checked).toBe(keyCount);
    expect(result.deleted).toBe(keyCount - stored.length);
    for (const key of stored) expect(await appEnv.MESSAGES.head(key)).not.toBeNull();
    for (const key of [`mailboxes/${alice.id}/orphan`, "mailboxes/mbx_deleted/a", "mailboxes/mbx_kept/a"]) {
      expect(await appEnv.MESSAGES.head(key)).toBeNull();
    }
    // A key that names no mailbox is not the sweep's to judge.
    expect(await appEnv.MESSAGES.head("mailboxes//no-mailbox")).not.toBeNull();
    expect(await getSetting(platform.db, "sweep_cursor")).toBe("");
  });

  it("goes through at most ten pages a run, and the next run carries on where it stopped", async () => {
    const cursors: (string | undefined)[] = [];
    let page = 0;
    const list = vi.fn(async (options: R2ListOptions) => {
      cursors.push(options.cursor);
      page++;
      const objects = [{ key: `mailboxes/mbx_gone/${page}`, uploaded: new Date(0) }];
      return page < 12 ? { objects, truncated: true, cursor: `c${page}` } : { objects, truncated: false };
    });
    const remove = vi.fn(async () => {});
    const bindings = { ...appEnv, MESSAGES: { list, delete: remove } } as unknown as Bindings;
    await setSetting(platform.db, "sweep_cursor", "");
    expect(await sweep(cloudflarePlatform(bindings))).toEqual({ checked: 10, deleted: 10 });
    expect(cursors).toEqual([undefined, "c1", "c2", "c3", "c4", "c5", "c6", "c7", "c8", "c9"]);
    expect(await getSetting(platform.db, "sweep_cursor")).toBe("c10");
    // The next run starts at the stored cursor, and stores none once it reaches the end.
    expect(await sweep(cloudflarePlatform(bindings))).toEqual({ checked: 2, deleted: 2 });
    expect(cursors.slice(10)).toEqual(["c10", "c11"]);
    expect(await getSetting(platform.db, "sweep_cursor")).toBe("");
    expect(remove).toHaveBeenCalledWith(["mailboxes/mbx_gone/1"]);
  });
});
