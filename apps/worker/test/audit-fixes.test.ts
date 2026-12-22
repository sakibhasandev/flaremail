// Regressions from an audit: request bodies that crashed instead of being
// refused, drafts past the quota, sender rules with "%", byte ranges, repeated
// IDs in a batch, subfolders that differ only in case, sends stuck "in progress",
// keywords mail apps cannot read, deleting a mailbox part way, long subjects in
// key details, and the indexes behind two lookups.
// Storage is shared by the tests in this file, so they build on each other.

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { BatchResult, CreateApiKeyResponse, Folder, Mailbox, MessageSummary, Page, SenderRule } from "@flaremail/api";
import type { Bindings } from "../src/cloudflare/bindings";
import type { AiModels } from "@flaremail/core/platform";
import { findDetails } from "@flaremail/core/ai/details";
import { getMailbox } from "@flaremail/core/directory/directory";
import { byteRange } from "@flaremail/core/http/routes/messages";
import { handleEventsBatch, type EventsMessage } from "@flaremail/core/queues/events";
import { cloudflarePlatform } from "../src/cloudflare/platform";
import { aliceMailbox, API, deliver, fetchApp, json, textMessage, web, WEB, platform } from "./helpers";

const appEnv = env as unknown as Bindings;
let mailbox: Mailbox;

beforeAll(async () => {
  ({ mailbox } = await aliceMailbox());
});

const mb = () => `/v1/mailboxes/${mailbox.id}`;
const stub = () => appEnv.MAILBOX.getByName(mailbox.id);
const inbox = async () => (await json<Page<MessageSummary>>(web(`${mb()}/messages?folder=inbox&limit=500`))).items;
const post = (path: string, body: unknown) => web(path, { method: "POST", body });

describe("request bodies", () => {
  it("refuses a send with a missing or malformed field with 400, not 500", async () => {
    const base = { from: "alice@example.com", to: ["bob@example.net"], subject: "Hi", text: "Hello" };
    const cases: [string, unknown][] = [
      ["no from", { ...base, from: undefined }],
      ["to as a string", { ...base, to: "bob@example.net" }],
      ["an address that is a number", { ...base, to: [5] }],
      ["attachments that are not a list", { ...base, attachments: "x" }],
      ["an attachment that is not base64", { ...base, attachments: [{ filename: "a.txt", content_type: "text/plain", content: "!!!" }] }],
    ];
    for (const [what, body] of cases) {
      const res = await post(`${mb()}/send`, body);
      expect(res.status, what).toBe(400);
    }
  });

  it("refuses a draft whose recipients are not a list, and an API key whose permissions are not one", async () => {
    expect((await post(`${mb()}/drafts`, { to: "bob@example.net", subject: "x" })).status).toBe(400);
    expect((await post("/v1/api-keys", { label: "k", permissions: 5, scope_type: "mailbox", scope_id: mailbox.id })).status).toBe(400);
  });
});

describe("drafts", () => {
  it("count against the mailbox's quota, and refuse more than 25 MiB", async () => {
    await json(web(`/v1/mailboxes/${mailbox.id}`, { method: "PATCH", body: { quota_bytes: 1000 } }));
    try {
      const res = await post(`${mb()}/drafts`, { to: ["bob@example.net"], subject: "Big", text: "x".repeat(50_000) });
      expect(res.status).toBe(507);
      // Nothing was left in R2 for it.
      const keys = (await appEnv.MESSAGES.list({ prefix: `mailboxes/${mailbox.id}/` })).objects;
      expect(keys).toHaveLength(0);
    } finally {
      await json(web(`/v1/mailboxes/${mailbox.id}`, { method: "PATCH", body: { quota_bytes: null } }));
    }
    const huge = await post(`${mb()}/drafts`, { to: ["bob@example.net"], subject: "Huge", text: "x".repeat(26 * 1024 * 1024) });
    expect(huge.status).toBe(413);
    const fine = await post(`${mb()}/drafts`, { to: ["bob@example.net"], subject: "Small", text: "Hello" });
    expect(fine.status).toBe(201);
  });
});

describe("sender rules", () => {
  it("can be deleted when the pattern has a % in it", async () => {
    for (const pattern of ["50%off@spam.test", "a%2fb@spam.test", "plain@spam.test"]) {
      expect((await post(`${mb()}/senders`, { pattern, action: "block" })).status).toBe(201);
      const res = await web(`${mb()}/senders/${encodeURIComponent(pattern)}`, { method: "DELETE" });
      expect(res.status, pattern).toBe(204);
    }
    const rules = await json<Page<SenderRule>>(web(`${mb()}/senders`));
    expect(rules.items.filter((r) => r.pattern.endsWith("@spam.test"))).toEqual([]);
  });
});

describe("byte ranges of a raw message", () => {
  it("reads one range from a Range header, and ignores what is not a single valid range", () => {
    expect(byteRange("bytes=0-9", 308)).toEqual({ offset: 0, length: 10 });
    expect(byteRange("bytes=300-", 308)).toEqual({ offset: 300, length: 8 });
    expect(byteRange("bytes=300-999", 308)).toEqual({ offset: 300, length: 8 });
    expect(byteRange("bytes=-5", 308)).toEqual({ offset: 303, length: 5 });
    expect(byteRange("bytes=-999", 308)).toEqual({ offset: 0, length: 308 });
    expect(byteRange("bytes=308-", 308)).toBe("unsatisfiable");
    expect(byteRange("bytes=-0", 308)).toBe("unsatisfiable");
    for (const ignored of ["bytes=9-2", "bytes=abc", "bytes=0-1,5-6", "bytes=-", "items=0-1"]) {
      expect(byteRange(ignored, 308), ignored).toBeNull();
    }
  });

  it("answers 206 for a range, 416 past the end, and 200 with everything for one it ignores", async () => {
    await deliver(textMessage({ subject: "Ranges", body: "0123456789".repeat(10) }), "carol@example.net", "alice@example.com");
    const m = (await inbox()).find((x) => x.subject === "Ranges")!;
    const raw = (range: string) => fetchRange(m.id, range);
    const part = await raw("bytes=0-9");
    expect(part.status).toBe(206);
    expect(part.headers.get("Content-Range")).toBe(`bytes 0-9/${m.size}`);
    expect((await part.arrayBuffer()).byteLength).toBe(10);

    const past = await raw(`bytes=${m.size}-`);
    expect(past.status).toBe(416);
    expect(past.headers.get("Content-Range")).toBe(`bytes */${m.size}`);

    for (const ignored of ["bytes=9-2", "bytes=abc", "bytes=0-1,5-6"]) {
      const res = await raw(ignored);
      expect(res.status, ignored).toBe(200);
      expect((await res.arrayBuffer()).byteLength).toBe(m.size);
    }
  });
});

/** GET …/raw with a Range header, on the web hostname. */
function fetchRange(id: string, range: string): Promise<Response> {
  return fetchApp(new Request(`${WEB}${mb()}/messages/${id}/raw`, { headers: { Range: range } }), appEnv);
}

describe("a batch with an ID given more than once", () => {
  it("acts on the message once, so its size leaves the mailbox's usage once", async () => {
    await deliver(textMessage({ subject: "Twice", body: "y".repeat(2000) }), "carol@example.net", "alice@example.com");
    const m = (await inbox()).find((x) => x.subject === "Twice")!;
    const before = (await stub().usage()).storage_bytes;
    // The same ID in two chunks of 100.
    const ids = [m.id, ...Array.from({ length: 120 }, (_, i) => `msg_missing${i}`), m.id];
    await json<BatchResult>(post(`${mb()}/messages/batch`, { action: "delete", ids }));
    expect((await stub().usage()).storage_bytes).toBe(before - m.size);
  });
});

describe("subfolders", () => {
  it("are matched with case, so renaming Projects leaves projects/B where it is", async () => {
    const make = (name: string) => json<Folder>(post(`${mb()}/folders`, { name }));
    const parent = await make("Projects");
    await make("Projects/A");
    await make("projects/B");
    await json(web(`${mb()}/folders/${parent.id}`, { method: "PATCH", body: { name: "Old" } }));
    const names = (await json<Page<Folder>>(web(`${mb()}/folders`))).items.map((f) => f.name);
    expect(names).toContain("Old/A");
    expect(names).toContain("projects/B");
    expect(names).not.toContain("Old/B");
  });
});

describe("an idempotency key", () => {
  it("is in progress while its send may still be running, and is let go once that send was stopped long ago", async () => {
    const begin = (key: string) =>
      stub().beginSend({ idempotency_key: key, subject: "s", recipients: ["bob@example.net"], limit: 1000, original_message_id: null });
    expect((await begin("stuck-key")).status).toBe("started");
    expect((await begin("stuck-key")).status).toBe("in_progress");
    await runInDurableObject(stub(), (_instance, state) => {
      state.storage.sql.exec("UPDATE outbound SET updated_at = ? WHERE idempotency_key = ?", Date.now() - 16 * 60 * 1000, "stuck-key");
    });
    expect((await begin("stuck-key")).status).toBe("started");
    expect((await begin("stuck-key")).status).toBe("in_progress");
  });
});

describe("keywords", () => {
  it("are refused when they are not printable ASCII, which IMAP cannot carry", async () => {
    await deliver(textMessage({ subject: "Keyword" }), "carol@example.net", "alice@example.com");
    const m = (await inbox()).find((x) => x.subject === "Keyword")!;
    const flag = (k: string) => post(`${mb()}/messages/batch`, { action: "flags", ids: [m.id], flags: { add: [k] } });
    expect((await flag("cafÜ")).status).toBe(400);
    expect((await flag("Ünicode")).status).toBe(400);
    expect((await flag("$Label1")).status).toBe(200);
  });
});

describe("deleting a mailbox", () => {
  it("finishes, with the purge queued first, when its object cannot be destroyed at once", async () => {
    const me = await json<{ user: { id: string } }>(web("/v1/me"));
    const doomed = await json<Mailbox>(
      post("/v1/mailboxes", { display_name: "Doomed", address: "doomed@example.com", user_ids: [me.user.id] }),
    );
    const queued: { body: EventsMessage; opts?: { delaySeconds?: number } }[] = [];
    const bindings = {
      ...appEnv,
      EVENTS: { send: async (body: EventsMessage, opts?: { delaySeconds?: number }) => void queued.push({ body, opts }) },
      MAILBOX: {
        getByName: () => ({
          destroy: async () => {
            throw new Error("overloaded");
          },
        }),
      },
    } as unknown as Bindings;
    const res = await fetchApp(new Request(`${WEB}/v1/mailboxes/${doomed.id}`, { method: "DELETE", headers: { Origin: WEB } }), bindings);
    expect(res.status).toBe(204);
    expect(await getMailbox(platform.db, doomed.id)).toBeNull();
    expect(queued).toEqual([{ body: { kind: "purge_mailbox", mailbox_id: doomed.id }, opts: { delaySeconds: 60 } }]);
  });

  it("purges only a mailbox that has left the directory, and destroys its object too", async () => {
    await appEnv.MESSAGES.put(`mailboxes/${mailbox.id}/kept`, "x");
    await appEnv.MESSAGES.put("mailboxes/mbx_gone/a", "x");
    const destroyed: string[] = [];
    const bindings = {
      ...appEnv,
      EVENTS: { send: vi.fn() },
      MAILBOX: { getByName: (id: string) => ({ destroy: async () => void destroyed.push(id) }) },
    } as unknown as Bindings;
    const batch = (id: string) =>
      ({
        queue: "flaremail-events",
        messages: [{ id: "m", timestamp: new Date(), attempts: 1, body: { kind: "purge_mailbox", mailbox_id: id }, ack: vi.fn(), retry: vi.fn() }],
      }) as unknown as MessageBatch<EventsMessage>;
    await handleEventsBatch(batch(mailbox.id), cloudflarePlatform(bindings));
    await handleEventsBatch(batch("mbx_gone"), cloudflarePlatform(bindings));
    expect(destroyed).toEqual(["mbx_gone"]);
    expect(await appEnv.MESSAGES.head(`mailboxes/${mailbox.id}/kept`)).not.toBeNull();
    expect(await appEnv.MESSAGES.head("mailboxes/mbx_gone/a")).toBeNull();
    await appEnv.MESSAGES.delete(`mailboxes/${mailbox.id}/kept`);
  });
});

describe("key details", () => {
  it("read only the start of a very long subject, so it costs little time", async () => {
    const ai = { run: vi.fn() } as unknown as AiModels;
    const start = Date.now();
    const found = await findDetails({ ai }, { from: null, subject: "your code ".repeat(12_000), body: "" }, false);
    expect(Date.now() - start).toBeLessThan(1000);
    expect(found.patterns).toEqual({});
    const code = await findDetails({ ai }, { from: null, subject: "Your verification code is 482913", body: "" }, false);
    expect(code.patterns.code?.value).toBe("482913");
  });
});

describe("the mailbox's indexes", () => {
  it("serve an import's duplicate check and a new thread's reply lookup without scanning", async () => {
    const plans = await runInDurableObject(stub(), (_instance, state) => [
      state.storage.sql.exec("EXPLAIN QUERY PLAN SELECT 1 FROM messages WHERE message_id = ? AND folder_id = ? LIMIT 1", "<x>", 1).toArray(),
      state.storage.sql.exec("EXPLAIN QUERY PLAN SELECT thread_id FROM messages WHERE in_reply_to = ? ORDER BY seq DESC LIMIT 1", "<x>").toArray(),
    ]);
    const detail = (rows: Record<string, unknown>[]) => rows.map((r) => String(r.detail)).join(" | ");
    expect(detail(plans[0]!)).toContain("messages_message_folder (message_id=? AND folder_id=?)");
    expect(detail(plans[1]!)).toContain("messages_in_reply_to (in_reply_to=?)");
  });
});

describe("a message's remote content", () => {
  const seen: { url: string; cookie: string | null }[] = [];
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
  beforeAll(() => {
    const real = globalThis.fetch;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const req = new Request(input, init);
      const url = new URL(req.url);
      if (!url.hostname.endsWith(".test")) return real(input, init);
      seen.push({ url: req.url, cookie: req.headers.get("Cookie") });
      if (url.pathname === "/pic.png") return new Response(png, { headers: { "Content-Type": "image/png", "Content-Length": "4" } });
      if (url.pathname === "/to-logout") return new Response(null, { status: 302, headers: { Location: "http://localhost/cdn-cgi/access/logout" } });
      if (url.pathname === "/to-pic") return new Response(null, { status: 301, headers: { Location: "https://cdn.img.test/pic.png" } });
      if (url.pathname === "/page") return new Response("<script>alert(1)</script>", { headers: { "Content-Type": "text/html" } });
      if (url.pathname === "/huge") return new Response("x", { headers: { "Content-Type": "image/png", "Content-Length": String(30 * 1024 * 1024) } });
      return new Response(null, { status: 404 });
    });
  });
  afterAll(() => vi.restoreAllMocks());

  const load = (url: string, host = WEB) =>
    fetchApp(new Request(`${host}${mb()}/remote?url=${encodeURIComponent(url)}`, { headers: { Cookie: "CF_Authorization=reader" } }), appEnv);

  it("passes on an image, without the reader's cookie, as something that cannot run if opened", async () => {
    const res = await load("https://img.test/pic.png");
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("image/png");
    expect(res.headers.get("Content-Security-Policy")).toMatch(/^sandbox;/);
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(png);
    expect(seen.at(-1)).toEqual({ url: "https://img.test/pic.png", cookie: null });
  });

  it("follows redirects itself, and refuses one that leads back to this install", async () => {
    expect((await load("https://img.test/to-pic")).status).toBe(200);
    expect(seen.at(-1)!.url).toBe("https://cdn.img.test/pic.png");
    const before = seen.length;
    const res = await load("https://evil.test/to-logout");
    expect(res.status).toBe(502);
    // Nothing was fetched from this install's own host.
    expect(seen.slice(before).map((s) => new URL(s.url).hostname)).toEqual(["evil.test"]);
  });

  it("refuses what is not an image, video or audio, too large, or not an http URL", async () => {
    expect((await load("https://img.test/page")).status).toBe(502);
    expect((await load("https://img.test/huge")).status).toBe(413);
    expect((await load("javascript:alert(1)")).status).toBe(400);
    expect((await load("http://localhost/v1/me")).status).toBe(400);
    expect((await load("https://img.test/missing")).status).toBe(404);
  });

  it("is only on the web hostname", async () => {
    const { key } = await json<CreateApiKeyResponse>(
      post("/v1/api-keys", { label: "reader", permissions: ["read"], scope_type: "mailbox", scope_id: mailbox.id }),
    );
    const url = `${API}${mb()}/remote?url=${encodeURIComponent("https://img.test/pic.png")}`;
    const res = await fetchApp(new Request(url, { headers: { Authorization: `Bearer ${key}` } }), appEnv);
    expect(res.status).toBe(404);
  });
});
