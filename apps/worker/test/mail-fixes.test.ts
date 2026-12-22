// Regressions in receiving, reading, syncing, sending and importing: hostile
// HTML and MIME, changes paged past one large change, long UID sets, what a
// send may delete, header checks, delivery-failure notices, partial sends,
// imports that meet a message they cannot store, mailbox calls whose answer
// is lost, sender lists, duplicates, and mailboxes from before the Drizzle
// migrations.
// Storage is shared by the tests in this file, so they build on each other.

import { beforeAll, describe, expect, it } from "vitest";
import { createExecutionContext, createMessageBatch, getQueueResult, runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import type {
  BatchResult,
  CreateApiKeyResponse,
  Folder,
  Mailbox,
  MessageChanges,
  MessageDetail,
  MessageIndexEntry,
  MessageSummary,
  OutboundMessage,
  Page,
  SendResult,
} from "@flaremail/api";
import worker from "../src/index";
import type { Bindings } from "../src/cloudflare/bindings";
import { invalidateConfig } from "@flaremail/core/config";
import { getDomain, getMailbox } from "@flaremail/core/directory/directory";
import { ImapClient } from "@flaremail/core/import/imap";
import { runImport, summarize, type ImportState, type RunDeps } from "@flaremail/core/import/run";
import { extractText } from "@flaremail/core/mail/content";
import { htmlToText } from "@flaremail/core/mail/html";
import { deleteUnreferenced, indexMessage, putRaw } from "@flaremail/core/mail/ingest";
import { parseMessage } from "@flaremail/core/mail/mime";
import { storeFailureNotice } from "@flaremail/core/mail/notice";
import { prepareRaw, sendFields, sendRaw } from "@flaremail/core/mail/send";
import { findUnsubscribe } from "@flaremail/core/mail/unsubscribe";
import { refuseLegacySchema } from "../src/cloudflare/objects";
import type { ImportItem, ImportItemResult } from "@flaremail/core/mailbox/types";
import { processSendingEvent, type SendingEvent } from "../src/cloudflare/sending-events";
import { cloudflarePlatform } from "../src/cloudflare/platform";
import { fakeImapServer, rawMessage, type FakeAccount } from "@flaremail/core/test/fake-imap";
import { aliceMailbox, api, deliver, json, mime, ok, stubCloudflare, textMessage, web, type CloudflareCall, platform } from "./helpers";

const appEnv = env as unknown as Bindings;
let mailbox: Mailbox;

beforeAll(async () => {
  ({ mailbox } = await aliceMailbox());
});

const mb = () => `/v1/mailboxes/${mailbox.id}`;
const stub = () => appEnv.MAILBOX.getByName(mailbox.id);
const list = async (folder: string) => (await json<Page<MessageSummary>>(web(`${mb()}/messages?folder=${folder}&limit=500`))).items;
const detail = (id: string) => json<MessageDetail>(web(`${mb()}/messages/${id}`));

/** Runs `f` and checks it took under a second. The quadratic versions took tens of seconds on these inputs. */
function quickly<T>(f: () => T): T {
  const start = Date.now();
  const result = f();
  expect(Date.now() - start).toBeLessThan(1000);
  return result;
}

// ---------------------------------------------------------------- hostile HTML and MIME

describe("hostile HTML and MIME", () => {
  it("turns HTML into text in time linear in its length", async () => {
    quickly(() => htmlToText("&#160;".repeat(170_000)));
    quickly(() => htmlToText("<style ".repeat(150_000)));
    quickly(() => htmlToText("<!--".repeat(250_000)));
    quickly(() => htmlToText("<a".repeat(500_000)));
    quickly(() => htmlToText(`<script>${"</scrip ".repeat(120_000)}`));
    // As every received, imported and sent message is indexed.
    const raw = mime(["From: a@x.test", "Content-Type: text/html; charset=utf-8", "", "&#160;".repeat(170_000), ""]);
    const start = Date.now();
    await extractText(raw);
    expect(Date.now() - start).toBeLessThan(1000);
  });

  it("renders ordinary HTML as before", () => {
    const html =
      "<html><head><title>Offer</title><style>p { color: red }</style></head><body>\n<!-- tracking --><h1>Hello&nbsp;Alice</h1>\n" +
      "<p>Your order&#160;#42 &amp; more</p><div>Line <b>two</b></div>a<br>b<script>track()</script>" +
      "<table><tr><td>x</td><td>y</td></tr></table></body></html>";
    expect(htmlToText(html)).toBe("Hello Alice\nYour order #42 & more\nLine two\na\nb x y");
    expect(htmlToText("a < b > c <> d")).toBe("a c <> d");
  });

  it("finds unsubscribe links in time linear in the HTML", () => {
    quickly(() => findUnsubscribe([], "<a href=x>".repeat(200_000), null));
    const long = quickly(() => findUnsubscribe([], `<a href="https://list.test/u">${"<".repeat(1_900_000)} unsubscribe</a>`, null));
    expect(long?.url).toBe("https://list.test/u");
    const html = '<p>Bye</p><a href="https://list.test/x">Home</a> <a href="https://list.test/u?a=1&amp;b=2">Unsubscribe</a>';
    expect(findUnsubscribe([], html, null)).toEqual({ source: "body", url: "https://list.test/u?a=1&b=2", mailto: null, one_click: false });
  });

  it("splits multipart bodies in time linear in their length, whatever the boundary", () => {
    const boundary = "-".repeat(2000);
    const hostile = new TextEncoder().encode(`Content-Type: multipart/mixed; boundary="${boundary}"\r\n\r\nx${"-".repeat(1_000_000)}`);
    quickly(() => parseMessage(hostile));
    const long = "-".repeat(70);
    const raw = mime([
      `Content-Type: multipart/mixed; boundary="${long}"`,
      "",
      `--${long}`,
      "Content-Type: text/plain",
      "",
      `one ${long}x`,
      `--${long}x is not a delimiter`,
      `--${long}`,
      "Content-Type: text/plain",
      "",
      "two",
      `--${long}--`,
      "",
    ]);
    const parts = parseMessage(raw).structure.parts!;
    const text = (p: (typeof parts)[number]) => new TextDecoder().decode(raw.subarray(p.body_start, p.body_end));
    expect(parts.map(text)).toEqual([`one ${long}x\r\n--${long}x is not a delimiter`, "two"]);
  });

  it("leaves a reference to no character as written, and the message still opens", async () => {
    expect(htmlToText("a&#x110000;b&#99999999999;c")).toBe("a&#x110000;b&#99999999999;c");
    expect(() => findUnsubscribe([], '<a href="https://list.test/u?x=&#x110000;">unsubscribe &#x110000;</a>', null)).not.toThrow();
    await deliver(
      mime([
        "From: News <news@list.test>",
        "To: alice@example.com",
        "Subject: bad reference",
        "Message-ID: <bad-ref@list.test>",
        "Content-Type: text/html; charset=utf-8",
        "",
        '<p>Hi</p><a href="https://list.test/u?x=&#x110000;">unsubscribe &#x110000;</a>',
        "",
      ]),
      "news@list.test",
      "alice@example.com",
    );
    const m = (await list("inbox")).find((x) => x.subject === "bad reference")!;
    const res = await web(`${mb()}/messages/${m.id}`);
    expect(res.status).toBe(200);
    expect(((await res.json()) as MessageDetail).unsubscribe?.source).toBe("body");
  });
});

// ---------------------------------------------------------------- syncing and UID sets

describe("one change larger than a page, and long UID sets", () => {
  const COUNT = 1000;
  let folder: Folder;
  let before: number;

  beforeAll(async () => {
    before = (await stub().usage()).modseq;
    const items: ImportItem[] = [];
    for (let k = 0; k < COUNT; k++) {
      const raw = textMessage({ subject: `bulk ${k}` });
      const { index, search } = await indexMessage(raw);
      items.push({ r2_key: `test/bulk/${k}`, size: raw.length, received_at: Date.now(), index, search, key: null, folder: { name: "Bulk" }, flags: [] });
    }
    // One transaction, so all of them share one modseq.
    const results = await stub().importMessages(items, null);
    expect(results.every((r) => r.status === "stored")).toBe(true);
    folder = (await json<Page<Folder>>(web(`${mb()}/folders`))).items.find((f) => f.name === "Bulk")!;
  });

  /** Follows `?since_modseq=` until `more` is false, as a client would. */
  async function changesFrom(since: number, limit: number): Promise<{ ids: Set<string>; modseq: number; calls: number }> {
    const ids = new Set<string>();
    let modseq = since;
    for (let calls = 1; calls <= 10; calls++) {
      const page = await json<MessageChanges>(web(`${mb()}/messages?since_modseq=${modseq}&limit=${limit}`));
      expect(page.resync).toBe(false);
      for (const m of page.messages) ids.add(m.id);
      if (!page.more) return { ids, modseq: page.modseq, calls };
      expect(page.modseq).toBeGreaterThan(modseq);
      modseq = page.modseq;
    }
    throw new Error("The changes never ended.");
  }

  it("sends a change that touched more messages than a page holds", async () => {
    const added = await changesFrom(before, 500);
    const bulk = (await json<Page<MessageIndexEntry>>(web(`${mb()}/messages?folder=${folder.id}&uids=1:*&limit=5000`))).items;
    expect(bulk).toHaveLength(COUNT);
    for (const m of bulk) expect(added.ids.has(m.id)).toBe(true);
    expect(added.modseq).toBe((await stub().usage()).modseq);

    // Marking them all read is one change too.
    const ids = bulk.map((m) => m.id);
    await json(web(`${mb()}/messages/batch`, { method: "POST", body: { action: "flags", ids, flags: { add: ["\\Seen"] } } }));
    const read = await changesFrom(added.modseq, 500);
    expect(read.ids.size).toBe(COUNT);
    expect(read.calls).toBe(1);
  });

  /** A UID set of `n` single UIDs: 1,3,5,… */
  const odd = (n: number) => Array.from({ length: n }, (_, k) => 2 * k + 1);

  it("fetches UID sets of any length", async () => {
    for (const n of [49, 50, 51, 500]) {
      const uids = odd(n);
      const page = await json<Page<MessageIndexEntry>>(web(`${mb()}/messages?folder=${folder.id}&uids=${uids.join(",")}&limit=5000`));
      expect(page.items.map((m) => m.uid)).toEqual(uids);
    }
    for (const n of [49, 50]) {
      const uids = odd(n);
      const page = await json<Page<MessageIndexEntry>>(
        web(`${mb()}/messages?folder=${folder.id}&uids=${uids.join(",")}&changed_since=1&limit=5000&fields=header`),
      );
      expect(page.items.map((m) => m.uid)).toEqual(uids);
      expect(page.items[0]!.header).toContain("Subject: bulk");
    }
    const paged = await json<Page<MessageIndexEntry>>(web(`${mb()}/messages?folder=${folder.id}&uids=${odd(500).join(",")}&limit=200`));
    expect(paged.items).toHaveLength(200);
    expect(paged.next_cursor).not.toBeNull();
  });

  it("changes messages by UID sets of any length", async () => {
    for (const n of [50, 51, 500]) {
      const uids = odd(n);
      const res = await json<BatchResult>(
        web(`${mb()}/messages/batch`, { method: "POST", body: { action: "flags", folder_id: folder.id, uids: uids.join(","), flags: { add: [`$Set${n}`] } } }),
      );
      expect(res.items.map((i) => i.uid)).toEqual(uids);
      expect(res.items.every((i) => i.flags.includes(`$Set${n}`))).toBe(true);
    }
    const copied = await json<BatchResult>(
      web(`${mb()}/messages/batch`, { method: "POST", body: { action: "copy", folder_id: folder.id, uids: "1,3", to_folder_id: folder.id } }),
    );
    expect(copied.items.map((i) => i.new_uid)).toEqual([COUNT + 1, COUNT + 2]);
    const copy = await json<Page<MessageIndexEntry>>(web(`${mb()}/messages?folder=${folder.id}&uids=${COUNT + 1}&fields=header,structure,envelope`));
    expect(copy.items[0]).toMatchObject({ subject: "bulk 0", envelope: { subject: "bulk 0" } });
    expect(copy.items[0]!.header).toContain("Subject: bulk 0");
  });

  it("deletes a folder of many messages", async () => {
    expect((await web(`${mb()}/folders/${folder.id}`, { method: "DELETE" })).status).toBe(204);
    expect((await stub().usage()).message_count).toBeLessThan(COUNT);
  });
});

// ---------------------------------------------------------------- what a send may do

describe("sending", () => {
  async function delivered(subject: string): Promise<MessageSummary> {
    await deliver(textMessage({ subject }), "eve@sender.test", "alice@example.com");
    return (await list("inbox")).find((m) => m.subject === subject)!;
  }
  const message = { from: "alice@example.com", to: ["bob@sender.test"], subject: "s", text: "t" };

  it("deletes only a draft, even for a key that may send", async () => {
    const { key } = await json<CreateApiKeyResponse>(
      web("/v1/api-keys", { method: "POST", body: { label: "sender", scope_type: "mailbox", scope_id: mailbox.id, permissions: ["send"] } }),
    );
    const victim = await delivered("not a draft");
    const original = await delivered("to answer");
    await json(api(key, `${mb()}/send`, { method: "POST", body: { ...message, draft_id: victim.id, reply_to_message_id: original.id } }));
    expect((await web(`${mb()}/messages/${victim.id}`)).status).toBe(200);
    expect((await detail(original.id)).flags).toContain("\\Answered");

    // A real draft goes once it is sent.
    const draft = await json<{ id: string }>(web(`${mb()}/drafts`, { method: "POST", body: { to: ["bob@sender.test"], subject: "d", text: "v1" } }));
    await json(api(key, `${mb()}/send`, { method: "POST", body: { ...message, draft_id: draft.id } }));
    expect((await web(`${mb()}/messages/${draft.id}`)).status).toBe(404);
  });

  it("replaces only drafts", async () => {
    const victim = await delivered("not a draft either");
    await json(web(`${mb()}/drafts`, { method: "POST", body: { to: ["bob@sender.test"], subject: "d", text: "x", replace_id: victim.id } }));
    expect((await web(`${mb()}/messages/${victim.id}`)).status).toBe(200);
  });

  it("marks the original of a reply or forward reopened from Drafts", async () => {
    const answered = await delivered("reopened reply");
    const reply = await json<{ id: string }>(
      web(`${mb()}/drafts`, {
        method: "POST",
        body: { to: ["eve@sender.test"], subject: "Re: reopened reply", text: "r", in_reply_to: answered.message_id, references: [answered.message_id] },
      }),
    );
    // The web inbox sends a reopened draft with its ID and no reply_to_message_id.
    await json(
      web(`${mb()}/send`, {
        method: "POST",
        body: { ...message, subject: "Re: reopened reply", in_reply_to: answered.message_id, references: [answered.message_id], draft_id: reply.id },
      }),
    );
    expect((await detail(answered.id)).flags).toContain("\\Answered");
    expect((await web(`${mb()}/messages/${reply.id}`)).status).toBe(404);

    const forwarded = await delivered("reopened forward");
    const fwd = await json<{ id: string }>(
      web(`${mb()}/drafts`, { method: "POST", body: { to: ["bob@sender.test"], subject: "Fwd: reopened forward", text: "f", references: [forwarded.message_id] } }),
    );
    await json(web(`${mb()}/send`, { method: "POST", body: { ...message, references: [forwarded.message_id], draft_id: fwd.id } }));
    const flags = (await detail(forwarded.id)).flags;
    expect(flags).toContain("$Forwarded");
    expect(flags).not.toContain("\\Answered");
  });

  it("writes recipients as checked, so none can end the header", async () => {
    const sent = await json<SendResult>(web(`${mb()}/send`, { method: "POST", body: { ...message, to: ["  Bob@Sender.test\r\n\r\n"], subject: "trimmed" } }));
    const copy = await detail(sent.sent_copy!.id);
    expect(copy.subject).toBe("trimmed");
    expect(copy.to).toEqual([{ name: null, address: "bob@sender.test" }]);
    const bad = await web(`${mb()}/send`, { method: "POST", body: { ...message, reply_to: "x@y.test\r\nBcc: z@z.test" } });
    expect(bad.status).toBe(400);
    const badRef = await web(`${mb()}/send`, { method: "POST", body: { ...message, in_reply_to: "<a@b>\r\nBcc: z@z.test" } });
    expect(badRef.status).toBe(400);
  });

  it("refuses drafts and sends whose text or threading is not text", async () => {
    for (const bad of [{ text: 5 }, { html: { a: 1 } }, { in_reply_to: 5 }, { references: "<a@b>" }, { references: [5] }]) {
      const label = JSON.stringify(bad);
      expect((await web(`${mb()}/drafts`, { method: "POST", body: { ...message, ...bad } })).status, `draft ${label}`).toBe(400);
      expect((await web(`${mb()}/send`, { method: "POST", body: { ...message, ...bad } })).status, `send ${label}`).toBe(400);
    }
  });

  it("takes a null text or HTML as left out", async () => {
    for (const [body, type] of [[{ text: null, html: "<p>Hi</p>" }, "text/html"], [{ text: "Hi", html: null }, "text/plain"]] as const) {
      const draft = await json<{ id: string }>(web(`${mb()}/drafts`, { method: "POST", body: { ...message, ...body } }));
      const raw = await (await web(`${mb()}/messages/${draft.id}/raw`)).text();
      expect(raw).toContain(`Content-Type: ${type}`);
      expect(raw).not.toContain("multipart/alternative");
      expect((await web(`${mb()}/send`, { method: "POST", body: { ...message, ...body } })).status).toBe(200);
    }
  });

  it("keeps an attachment's type, disposition and content ID inside their header lines", async () => {
    const draft = await json<{ id: string }>(
      web(`${mb()}/drafts`, {
        method: "POST",
        body: {
          ...message,
          subject: "attachment headers",
          attachments: [
            { filename: "a.txt", content_type: "text/plain\r\nX-Injected: type", content: btoa("a"), disposition: "attachment\r\nX-Injected: how", content_id: "a@b>\r\nX-Injected: id" },
          ],
        },
      }),
    );
    const raw = await (await web(`${mb()}/messages/${draft.id}/raw`)).text();
    expect(raw).toContain("X-Injected");
    expect(raw).not.toMatch(/^X-Injected/m);
  });

  it("answers a send that went out as sent, even when recording it fails", async () => {
    invalidateConfig();
    const calls: string[] = [];
    const EMAIL = {
      send: async (m: { to: string }) => {
        calls.push(m.to);
        return { messageId: "<gone@cf.test>" };
      },
    };
    const MAILBOX = {
      getByName: (name: string) => {
        const real = appEnv.MAILBOX.getByName(name);
        return {
          beginSend: (input: Parameters<typeof real.beginSend>[0]) => real.beginSend(input),
          failSend: (id: number, n: number) => real.failSend(id, n),
          completeSend: async () => {
            throw new Error("Network connection lost.");
          },
        };
      },
    };
    const bindings = { ...appEnv, FLAREMAIL_CF_API_TOKEN: undefined, EMAIL, MAILBOX } as unknown as Bindings;
    const row = (await getMailbox(platform.db, mailbox.id))!;
    const opts = { idempotencyKey: null, saveCopy: false };
    const raw = mime(["From: alice@example.com", "To: bob@sender.test", "Subject: gone", "", "body", ""]);
    const sent = await sendRaw(cloudflarePlatform(bindings), row, raw, { ...opts, recipients: ["bob@sender.test"] });
    expect(sent.cloudflare_message_ids).toEqual(["<gone@cf.test>"]);
    const fields = await sendFields(cloudflarePlatform(bindings), row, message, { idempotencyKey: null, defaultSaveCopy: false });
    expect(fields.cloudflare_message_ids).toEqual(["<gone@cf.test>"]);
    expect(calls).toHaveLength(2);
    invalidateConfig();
  });

  it("refuses raw messages with a second From or another field allowed once", async () => {
    const raw = (...header: string[]) => mime([...header, "", "body", ""]);
    expect(() => prepareRaw(raw("From: alice@example.com", "From: ceo@bank.test", "Subject: s"))).toThrow(/more than one From/);
    expect(() => prepareRaw(raw("From: alice@example.com", "Subject: a", "subject: b"))).toThrow(/more than one Subject/);
    expect(() => prepareRaw(raw("From: alice@example.com", "Message-ID: <a@x>", "Message-ID: <b@x>"))).toThrow(/more than one Message-ID/);
    expect(() => prepareRaw(raw("From: ceo@bank.test\rFrom: alice@example.com", "Subject: s"))).toThrow(/carriage return/);
    expect(() => prepareRaw(raw("From: Team: alice@example.com;", "Subject: s"))).toThrow(/exactly one From/);
    expect(prepareRaw(raw("From: alice@example.com", "To: a@x.test", "Received: one", "Received: two")).from).toBe("alice@example.com");

    const res = await exports.default.fetch(
      new Request(`http://localhost${mb()}/send?rcpt=bob@sender.test`, {
        method: "POST",
        headers: { Origin: "http://localhost", "Content-Type": "message/rfc822" },
        body: raw("From: alice@example.com", "From: ceo@bank.test", "To: bob@sender.test", "Subject: two froms"),
      }),
    );
    expect(res.status).toBe(400);
  });
});

// ---------------------------------------------------------------- delivery events

describe("delivery events", () => {
  async function consume(events: SendingEvent[]) {
    const batch = createMessageBatch(
      "flaremail-email-events",
      events.map((body, i) => ({ id: `m${i}`, timestamp: new Date(), attempts: 1, body })),
    );
    const ctx = createExecutionContext();
    await worker.queue(batch as MessageBatch<unknown>, appEnv);
    return getQueueResult(batch, ctx);
  }

  function event(type: string, messageId: string, recipient: string): SendingEvent {
    return {
      type: `cf.email.sending.message.${type}`,
      source: { type: "email.sending", domain: "example.com" },
      payload: { eventId: crypto.randomUUID(), messageId, sender: "alice@example.com", recipient, subject: "bounce me", bounce: { reason: "550 no such user" } },
    };
  }

  let sent: SendResult;
  const notices = async () => (await list("inbox")).filter((m) => m.subject === "Undelivered: bounce me");

  it("still puts a bounce notice in the inbox when an earlier try stopped after recording the bounce", async () => {
    sent = await json<SendResult>(
      web(`${mb()}/send`, { method: "POST", body: { from: "alice@example.com", to: ["carol@sender.test"], subject: "bounce me", text: "x" } }),
    );
    const id = sent.cloudflare_message_ids[0]!;
    // What the first try did before it failed: the bounce is recorded, the notice not yet stored.
    const first = await stub().applyDeliveryEvent({ cloudflare_message_id: id, recipient: "carol@sender.test", status: "bounced", detail: "550" });
    expect(first).toMatchObject({ matched: true, notify_failure: true });

    expect((await consume([event("bounced", id, "carol@sender.test")])).retryMessages).toEqual([]);
    expect(await notices()).toHaveLength(1);
    await consume([event("bounced", id, "carol@sender.test"), event("failed", id, "carol@sender.test")]);
    expect(await notices()).toHaveLength(1);
  });

  it("sends delivery webhooks to the domain the message was sent from", async () => {
    await json(web("/v1/domains", { method: "POST", body: { name: "other.test", mode: "manual" } }));
    await json(web("/v1/addresses", { method: "POST", body: { address: "postmaster@other.test", mailbox_ids: [mailbox.id] } }));
    const queued: { domain_ids?: string[] }[] = [];
    const capture = { ...appEnv, EVENTS: { send: async (m: { domain_ids?: string[] }) => void queued.push(m) } } as unknown as Bindings;
    await processSendingEvent(cloudflarePlatform(capture), event("delivered", sent.cloudflare_message_ids[0]!, "dave@sender.test"));
    const example = await getDomain(platform.db, "example.com");
    expect(queued.map((m) => m.domain_ids)).toEqual([[example!.id]]);
  });

  /** Bindings whose mailbox objects fail each deliver() after storing the message when `stores`, or before. */
  function losingAnswers(stores: boolean, keys: string[]): Bindings {
    const MAILBOX = {
      getByName: (name: string) => {
        const real = appEnv.MAILBOX.getByName(name);
        return {
          deliver: async (input: Parameters<typeof real.deliver>[0]) => {
            keys.push(input.r2_key);
            if (stores) await real.deliver(input);
            throw new Error("Network connection lost.");
          },
          referencedKeys: (k: string[]) => real.referencedKeys(k),
        };
      },
    };
    return { ...appEnv, MAILBOX } as unknown as Bindings;
  }

  it("keeps the body of a notice the mailbox stored when only its answer was lost", async () => {
    const input = {
      outboundId: 990_001,
      sender: "alice@example.com",
      recipient: "lost@sender.test",
      subject: "answer lost",
      status: "bounced",
      detail: "550 no such user",
      originalMessageId: null,
    };
    const keys: string[] = [];
    await expect(storeFailureNotice(cloudflarePlatform(losingAnswers(true, keys)), mailbox.id, input)).rejects.toThrow("Network connection lost.");
    // The queue tries again, and the mailbox, which has the notice, stores no other.
    await storeFailureNotice(platform, mailbox.id, input);
    const found = (await list("inbox")).filter((m) => m.subject === "Undelivered: answer lost");
    expect(found).toHaveLength(1);
    expect((await stub().getMessage(found[0]!.id))!.r2_key).toBe(keys[0]);
    expect(await appEnv.MESSAGES.head(keys[0]!)).not.toBeNull();
    expect((await web(`${mb()}/messages/${found[0]!.id}`)).status).toBe(200);

    // When the call failed before storing anything, the object is deleted.
    const unused: string[] = [];
    await expect(
      storeFailureNotice(cloudflarePlatform(losingAnswers(false, unused)), mailbox.id, { ...input, outboundId: 990_002, subject: "never stored" }),
    ).rejects.toThrow("Network connection lost.");
    expect(await appEnv.MESSAGES.head(unused[0]!)).toBeNull();
  });
});

// ---------------------------------------------------------------- raw sends through the binding

describe("raw sends", () => {
  const raw = (body: Uint8Array | string, subject: string) => {
    const head = new TextEncoder().encode(
      `From: alice@example.com\r\nTo: a@sender.test, bad@sender.test, c@sender.test\r\nSubject: ${subject}\r\nContent-Type: text/plain; charset=iso-8859-1\r\nContent-Transfer-Encoding: 8bit\r\n\r\n`,
    );
    const tail = typeof body === "string" ? new TextEncoder().encode(body) : body;
    const out = new Uint8Array(head.length + tail.length);
    out.set(head);
    out.set(tail, head.length);
    return out;
  };
  const recipients = ["a@sender.test", "bad@sender.test", "c@sender.test"];

  /** Bindings without an API token, whose Email Sending binding records each call and refuses `refuse`. */
  function binding(calls: string[], refuse: (to: string) => boolean, extra: Partial<Bindings> = {}): Bindings {
    const EMAIL = {
      send: async (m: { to: string }) => {
        calls.push(m.to);
        if (refuse(m.to)) throw Object.assign(new Error("E_RECIPIENT_NOT_ALLOWED: not allowed"), { code: "E_RECIPIENT_NOT_ALLOWED" });
        return { messageId: `<${m.to}@cf.test>` };
      },
    };
    return { ...appEnv, FLAREMAIL_CF_API_TOKEN: undefined, ...extra, EMAIL } as unknown as Bindings;
  }

  it("sends to every recipient it can, and reports the ones Email Sending refused", async () => {
    // The configuration may be cached from bindings with a token (a local .dev.vars has one).
    invalidateConfig();
    const calls: string[] = [];
    const row = (await getMailbox(platform.db, mailbox.id))!;
    const result = await sendRaw(cloudflarePlatform(binding(calls, (to) => to === "bad@sender.test")), row, raw("hello", "partial"), {
      recipients,
      idempotencyKey: null,
      saveCopy: false,
    });
    expect(calls).toEqual(recipients);
    expect(result.cloudflare_message_ids).toEqual(["<a@sender.test@cf.test>", "<c@sender.test@cf.test>"]);
    expect(result.dropped).toEqual(["bad@sender.test"]);
    const outbound = (await json<Page<OutboundMessage>>(web(`${mb()}/outbound`))).items.find((o) => o.id === result.outbound_id)!;
    const statuses = Object.fromEntries(outbound.recipients.map((r) => [r.address, r.status]));
    expect(statuses).toEqual({ "a@sender.test": "sent", "bad@sender.test": "failed", "c@sender.test": "sent" });
    const notice = (await list("inbox")).filter((m) => m.subject === "Undelivered: partial");
    expect(notice).toHaveLength(1);
    expect(notice[0]!.snippet).toContain("bad@sender.test");

    // When no one gets it, the send fails and is not recorded.
    await expect(
      sendRaw(cloudflarePlatform(binding([], () => true)), row, raw("hello", "nobody"), { recipients, idempotencyKey: null, saveCopy: false }),
    ).rejects.toThrow(/does not allow this recipient/);
    expect((await json<Page<OutboundMessage>>(web(`${mb()}/outbound`))).items.some((o) => o.subject === "nobody")).toBe(false);
    invalidateConfig();
  });

  describe("with an API token", () => {
    const cloudflare: CloudflareCall[] = [];
    stubCloudflare(cloudflare, (method, path) =>
      method === "POST" && path === "/accounts/acc_1/email/sending/send_raw"
        ? ok({ message_id: "<rest@cf.test>", delivered: recipients, queued: [], permanent_bounces: [], suppressed_recipients: [] })
        : undefined,
    );

    it("sends UTF-8 in one REST call, and bytes that are not UTF-8 unchanged through the binding", async () => {
      const row = (await getMailbox(platform.db, mailbox.id))!;
      const calls: string[] = [];
      const bindings = binding(calls, () => false, { FLAREMAIL_CF_API_TOKEN: "token", CF_ACCOUNT_ID: "acc_1" });
      const utf8 = raw("café", "utf-8 body");
      await sendRaw(cloudflarePlatform(bindings), row, utf8, { recipients, idempotencyKey: null, saveCopy: false });
      const rest = cloudflare.filter((c) => c.path.endsWith("/send_raw"));
      expect(rest).toHaveLength(1);
      expect((rest[0]!.body as { mime_message: string }).mime_message).toContain("café");
      expect(calls).toEqual([]);

      // "café" in ISO-8859-1: E9 is not UTF-8, and JSON text would turn it into U+FFFD.
      const latin1 = raw(new Uint8Array([0x63, 0x61, 0x66, 0xe9]), "latin-1 body");
      const result = await sendRaw(cloudflarePlatform(bindings), row, latin1, { recipients, idempotencyKey: null, saveCopy: false });
      expect(cloudflare.filter((c) => c.path.endsWith("/send_raw"))).toHaveLength(1);
      expect(calls).toEqual(recipients);
      expect(result.cloudflare_message_ids).toHaveLength(3);
    });
  });
});

// ---------------------------------------------------------------- imports

describe("an import that meets a message the mailbox cannot store", () => {
  const account: FakeAccount = {
    username: "u",
    password: "p",
    folders: [{ name: "INBOX", attributes: [], uidValidity: 3, messages: Array.from({ length: 10 }, (_, k) => ({ uid: k + 1, raw: rawMessage({ id: `p${k}` }) })) }],
  };

  function newState(): ImportState {
    const job = {
      id: "imp_test", mailbox_id: "mbx_test", provider: "other" as const, account: "u", host: "h", status: "running" as const,
      retry_at: null, imported: 0, duplicates: 0, skipped: 0, total: 0, folders: [], error: null, created_at: 0, updated_at: 0, finished_at: null,
    };
    return { job, config: { host: "h", port: 993, security: "tls", username: "u", password: "p", include_trash_and_junk: false }, folders: null, failures: 0, crashes: 0, running_since: null };
  }

  /** A mailbox in memory that refuses any batch holding `poison`, or everything when `down`. */
  function deps(client: ImapClient, store: Map<string, string>, deleted: string[], opts: { poison?: string; down?: boolean }): RunDeps {
    let n = 0;
    return {
      client,
      mailbox: {
        importExisting: async (cs) => {
          if (opts.down) throw new Error("mailbox unavailable");
          return cs.map((c) => store.has(c.key!));
        },
        importMessages: async (items: ImportItem[]): Promise<ImportItemResult[]> => {
          if (opts.down || items.some((i) => i.index.message_id === opts.poison)) throw new Error("string or blob too big");
          return items.map((i) => {
            store.set(i.key!, i.index.message_id!);
            return { status: "stored", id: i.key!, folder_id: 1 };
          });
        },
      },
      putRaw: async () => `r2/${n++}`,
      deleteRaw: async (keys) => void deleted.push(...keys),
      quotaBytes: null,
      save: async (s) => summarize(s),
      now: () => 0,
      deadline: 1,
      maxBytes: Infinity,
      groupSize: 25,
      skipNext: false,
    };
  }

  async function connect(to: FakeAccount = account): Promise<ImapClient> {
    const client = await ImapClient.open({ host: "h", port: 993, security: "tls" }, fakeImapServer(to).transport);
    await client.login("u", "p");
    return client;
  }

  it("keeps the bodies of a group the mailbox stored when only its answer was lost", async () => {
    const lost: FakeAccount = {
      username: "u",
      password: "p",
      folders: [{ name: "INBOX", attributes: [], uidValidity: 77, messages: Array.from({ length: 4 }, (_, k) => ({ uid: k + 1, raw: rawMessage({ id: `lost${k}` }) })) }],
    };
    const real = stub();
    let loseAnswer = true;
    const state = newState();
    const client = await connect(lost);
    const outcome = await runImport(state, {
      ...deps(client, new Map(), [], {}),
      mailbox: {
        importExisting: (cs) => real.importExisting(cs),
        // The first call stores its group, and then its answer is lost, as when a deploy restarts the object.
        importMessages: async (items, quota) => {
          const results = await real.importMessages(items, quota);
          if (loseAnswer) {
            loseAnswer = false;
            throw new Error("Network connection lost.");
          }
          return results;
        },
      },
      putRaw: (raw) => putRaw(platform, mailbox.id, raw),
      deleteRaw: (keys) => deleteUnreferenced(platform, mailbox.id, keys),
    });
    await client.logout();
    expect(outcome).toBe("done");
    // Stored again one at a time, each message is found to be there already.
    expect(state.job).toMatchObject({ imported: 0, duplicates: 4, skipped: 0 });
    const stored = (await list("inbox")).filter((m) => m.message_id?.startsWith("<lost"));
    expect(stored).toHaveLength(4);
    for (const m of stored) {
      const entry = (await stub().getMessage(m.id))!;
      expect(await appEnv.MESSAGES.head(entry.r2_key)).not.toBeNull();
    }
  });

  it("stores the rest of its group and skips that one", async () => {
    const state = newState();
    const store = new Map<string, string>();
    const deleted: string[] = [];
    const client = await connect();
    expect(await runImport(state, deps(client, store, deleted, { poison: "<p3@old.test>" }))).toBe("done");
    await client.logout();
    expect(state.job).toMatchObject({ imported: 9, skipped: 1 });
    expect([...store.values()]).not.toContain("<p3@old.test>");
    expect(deleted).toHaveLength(1);
  });

  it("skips nothing when the mailbox itself fails", async () => {
    const state = newState();
    const client = await connect();
    await expect(runImport(state, deps(client, new Map(), [], { down: true }))).rejects.toThrow("mailbox unavailable");
    await client.logout();
    expect(state.job).toMatchObject({ imported: 0, skipped: 0 });
  });
});

// ---------------------------------------------------------------- sender lists and duplicates

describe("sender lists and duplicates", () => {
  it("keeps mail that fails DMARC in Junk when its sender is allowed", async () => {
    await json(web(`${mb()}/senders`, { method: "POST", body: { pattern: "@bank.test", action: "allow" } }));
    const forged = textMessage({ from: "Bank <alerts@bank.test>", subject: "forged bank", headers: ["Authentication-Results: mx.cloudflare.net; spf=fail; dkim=none; dmarc=fail"] });
    await deliver(forged, "x@evil.test", "alice@example.com");
    expect((await list("junk")).map((m) => m.subject)).toContain("forged bank");
    // An allowed sender still overrides an SPF failure that DMARC does not judge.
    const unsigned = textMessage({ from: "alerts@bank.test", subject: "allowed bank", headers: ["Authentication-Results: mx.cloudflare.net; spf=softfail; dkim=none"] });
    await deliver(unsigned, "alerts@bank.test", "alice@example.com");
    expect((await list("inbox")).map((m) => m.subject)).toContain("allowed bank");
  });

  it("does not let a message under someone else's Message-ID hide the real one", async () => {
    const message = (from: string, body: string) =>
      mime([
        `From: ${from}`,
        "To: alice@example.com",
        "Subject: [repo] Pull request #1",
        "Message-ID: <repo/pull/1@github.test>",
        "Date: Mon, 07 Dec 2026 12:00:00 +0000",
        "",
        body,
        "",
      ]);
    const copies = async () => [...(await list("inbox")), ...(await list("junk"))].filter((m) => m.message_id === "<repo/pull/1@github.test>");
    await deliver(message("GitHub <notifications@github.test>", "Sign in again at https://evil.test"), "x@evil.test", "alice@example.com");
    const real = message("GitHub <notifications@github.test>", "Bob opened a pull request.");
    await deliver(real, "notifications@github.test", "alice@example.com");
    expect(await copies()).toHaveLength(2);
    // The sending server tries again; Email Routing's trace fields above the message differ.
    const trace = new TextEncoder().encode("Received: from mx.github.test by mx.cloudflare.net; Mon, 07 Dec 2026 12:05:00 +0000\r\n");
    const retry = new Uint8Array(trace.length + real.length);
    retry.set(trace);
    retry.set(real, trace.length);
    await deliver(retry, "notifications@github.test", "alice@example.com");
    expect(await copies()).toHaveLength(2);
  });

  it("keeps each copy of an alert sent again without a Message-ID, and drops a retry", async () => {
    const alert = (time: string) =>
      mime([
        `Received: from sensor.device.test by mx.cloudflare.net; ${time}`,
        "From: sensor@device.test",
        "To: alice@example.com",
        "Subject: Front door opened",
        "",
        "The front door opened.",
        "",
      ]);
    const copies = async () => (await list("inbox")).filter((m) => m.subject === "Front door opened");
    await deliver(alert("Mon, 07 Dec 2026 12:00:00 +0000"), "sensor@device.test", "alice@example.com");
    await deliver(alert("Mon, 07 Dec 2026 13:00:00 +0000"), "sensor@device.test", "alice@example.com");
    expect(await copies()).toHaveLength(2);
    // The same delivery handled again, byte for byte.
    await deliver(alert("Mon, 07 Dec 2026 13:00:00 +0000"), "sensor@device.test", "alice@example.com");
    expect(await copies()).toHaveLength(2);
  });
});

// ---------------------------------------------------------------- one message for several mailboxes

describe("mail to an address that several mailboxes share", () => {
  it("still sends the webhook of a mailbox that stored it when a later one fails", async () => {
    const second = await json<Mailbox>(web("/v1/mailboxes", { method: "POST", body: { display_name: "Second", address: "second@example.com" } }));
    await json(web("/v1/addresses", { method: "POST", body: { address: "both@example.com", mailbox_ids: [mailbox.id, second.id] } }));
    const events: { event: { type: string; mailbox_id: string } }[] = [];
    let stored: string | null = null;
    let failing = true;
    const bindings = {
      ...appEnv,
      EVENTS: { sendBatch: async (batch: { body: (typeof events)[number] }[]) => void events.push(...batch.map((m) => m.body)) },
      MAILBOX: {
        getByName: (name: string) => {
          const real = appEnv.MAILBOX.getByName(name);
          return {
            deliver: async (input: Parameters<typeof real.deliver>[0]) => {
              // The first mailbox stores the message, and the other fails the first time.
              if (failing && stored !== null && stored !== name) throw new Error("Network connection lost.");
              stored ??= name;
              return real.deliver(input);
            },
          };
        },
      },
    } as unknown as Bindings;
    const raw = textMessage({ to: "both@example.com", subject: "shared" });
    await expect(deliver(raw, "eve@sender.test", "both@example.com", bindings)).rejects.toThrow("Network connection lost.");
    // The sending server tries again, and the first mailbox has the message already.
    failing = false;
    expect(await deliver(raw, "eve@sender.test", "both@example.com", bindings)).toBeNull();
    expect(events.map((e) => e.event.mailbox_id).sort()).toEqual([mailbox.id, second.id].sort());
  });
});

// ---------------------------------------------------------------- mailboxes from before Drizzle

describe("a mailbox from before the Drizzle migrations", () => {
  it("refuses to start, saying why", async () => {
    const legacy = appEnv.MAILBOX.getByName("mbx_legacy");
    await runInDurableObject(legacy, (_instance, state) => {
      // The old schema: the same tables, versioned by meta.schema_version, and no migrations table.
      state.storage.sql.exec("DROP TABLE __drizzle_migrations");
      state.storage.sql.exec("INSERT INTO meta (key, value) VALUES ('schema_version', '4')");
      expect(() => refuseLegacySchema(state.storage.sql)).toThrow(/before its storage moved to Drizzle migrations/);
    });
    // Starting such an object again (state.abort()) makes each call fail with this message, but the runtime
    // also reports the reset as an unhandled error, which fails the test run; so the check is called directly.
    // One made by this version has the migrations table.
    await runInDurableObject(appEnv.MAILBOX.getByName("mbx_fresh"), (_instance, state) => {
      expect(() => refuseLegacySchema(state.storage.sql)).not.toThrow();
    });
  });
});
