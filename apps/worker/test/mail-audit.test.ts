// Regressions from a review of mail handling: a message with more MIME parts than
// postal-mime reads still opens, a mailbox that fails does not keep a shared address's
// other mailboxes from their mail, a delivery event that comes before its send is recorded
// is brought back, a search for words the index does not hold finds nothing, and the sweep
// goes on past a mailbox that cannot be asked and saves its place page by page.
// Storage is shared by the tests in this file.

import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:workers";
import type { Folder, Mailbox, MessageDetail, MessageSummary, OutboundMessage, Page, SendResult } from "@flaremail/api";
import type { Bindings } from "../src/cloudflare/bindings";
import { getMailbox, getSetting, setSetting } from "@flaremail/core/directory/directory";
import { extractText, parseContent } from "@flaremail/core/mail/content";
import { sendRaw } from "@flaremail/core/mail/send";
import { retryDelay } from "@flaremail/core/queues/events";
import { sweep } from "@flaremail/core/queues/sweep";
import { cloudflarePlatform } from "../src/cloudflare/platform";
import { handleSendingEventsBatch, type SendingEvent } from "../src/cloudflare/sending-events";
import { aliceMailbox, deliver, json, mime, textMessage, web, platform } from "./helpers";

const appEnv = env as unknown as Bindings;
let alice: Mailbox;
let userId: string;

beforeAll(async () => {
  const made = await aliceMailbox();
  alice = made.mailbox;
  userId = made.me.user!.id;
});

afterEach(() => {
  vi.restoreAllMocks();
});

const list = async (mailbox: Mailbox, query: string) =>
  (await json<Page<MessageSummary>>(web(`/v1/mailboxes/${mailbox.id}/messages?${query}`))).items;

/** A multipart/mixed message of `count` small text parts, the first of which says `first`. */
function manyParts(count: number, subject: string, first: string): Uint8Array {
  const lines = [
    "From: Eve <eve@sender.test>",
    "To: alice@example.com",
    `Subject: ${subject}`,
    `Message-ID: <${subject.replace(/\W/g, "")}@sender.test>`,
    "Date: Mon, 07 Dec 2026 12:00:00 +0000",
    "Reply-To: replies@sender.test",
    "MIME-Version: 1.0",
    "Content-Type: multipart/mixed; boundary=B",
    "",
  ];
  for (let i = 0; i < count; i++) lines.push("--B", "Content-Type: text/plain; charset=utf-8", "Content-Transfer-Encoding: quoted-printable", "", i === 0 ? first : "x");
  lines.push("--B--", "");
  return mime(lines);
}

describe("a message with more parts than postal-mime reads", () => {
  it("still opens, with its header and its first text part", async () => {
    const raw = manyParts(1001, "a thousand and one parts", "caf=C3=A9 first");
    expect(await deliver(raw, "eve@sender.test", "alice@example.com")).toBeNull();
    const row = (await list(alice, "folder=inbox")).find((m) => m.subject === "a thousand and one parts")!;
    expect(row.snippet).toBe("café first");

    const opened = await web(`/v1/mailboxes/${alice.id}/messages/${row.id}`);
    expect(opened.status).toBe(200);
    const detail = (await opened.json()) as MessageDetail;
    expect(detail.text?.trim()).toBe("café first");
    expect(detail.reply_to).toEqual([{ name: null, address: "replies@sender.test" }]);
    // The header as the message has it, not the cut-down copy's.
    expect(detail.headers.find((h) => h.name === "Content-Type")?.value).toBe("multipart/mixed; boundary=B");
    expect(detail.headers.filter((h) => h.name === "Subject")).toEqual([{ name: "Subject", value: "a thousand and one parts" }]);
    // Its attachments are left out, not a failure: the original can be downloaded.
    expect(detail.attachments).toEqual([]);
    expect((await web(`/v1/mailboxes/${alice.id}/messages/${row.id}/attachments/0`)).status).toBe(404);
    expect((await web(`/v1/mailboxes/${alice.id}/messages/${row.id}/raw`)).status).toBe(200);
  });

  it("gives a snippet and search text to one past the indexing limit, and the first HTML part too", async () => {
    expect((await extractText(manyParts(501, "five hundred and one", "searchable start"))).body.trim()).toBe("searchable start");
    const both = mime([
      "From: a@x.test",
      "Content-Type: multipart/mixed; boundary=B",
      "",
      "--B",
      "Content-Type: multipart/alternative; boundary=A",
      "",
      "--A",
      "Content-Type: text/plain",
      "",
      "plain body",
      "--A",
      "Content-Type: text/html",
      "",
      "<p>html body</p>",
      "--A--",
      ...Array.from({ length: 1000 }, () => ["--B", "Content-Type: application/octet-stream", "", "x"]).flat(),
      "--B--",
      "",
    ]);
    const content = await parseContent(both);
    expect(content.text?.trim()).toBe("plain body");
    expect(content.html?.trim()).toBe("<p>html body</p>");
    expect(content.attachments).toEqual([]);
  });
});

describe("a search for words the index does not hold", () => {
  it("finds nothing, where one without words lists the folder", async () => {
    await deliver(textMessage({ subject: "findable", body: "plain words" }), "eve@sender.test", "alice@example.com");
    expect(await list(alice, `folder=inbox&q=${encodeURIComponent("!!!")}`)).toEqual([]);
    expect(await list(alice, `folder=inbox&q=${encodeURIComponent("subject:...")}`)).toEqual([]);
    expect(await list(alice, `folder=inbox&sort=relevance&q=${encodeURIComponent("€")}`)).toEqual([]);
    // Punctuation beside a word is still ignored.
    expect((await list(alice, `folder=inbox&q=${encodeURIComponent("findable !!!")}`)).map((m) => m.subject)).toEqual(["findable"]);
    // Operators alone still narrow the folder's list, an OR left between them too.
    expect((await list(alice, "folder=inbox&q=is:unread")).length).toBeGreaterThan(0);
    expect((await list(alice, "folder=inbox&q=is:unread%20OR%20is:unstarred")).length).toBeGreaterThan(0);
  });
});

describe("one folder's counts", () => {
  it("are the same read alone as in the list of folders", async () => {
    const folders = (await json<Page<Folder>>(web(`/v1/mailboxes/${alice.id}/folders`))).items;
    const inbox = folders.find((f) => f.role === "inbox")!;
    expect(inbox.total).toBeGreaterThan(0);
    const alone = await appEnv.MAILBOX.getByName(alice.id).getFolder("inbox");
    expect(alone).toEqual(inbox);
    const sent = folders.find((f) => f.role === "sent")!;
    expect(await appEnv.MAILBOX.getByName(alice.id).getFolder("sent")).toEqual(sent);
  });
});

describe("an address that feeds several mailboxes", () => {
  /** Bindings whose mailbox object `failing` refuses every delivery. */
  function without(failing: string): Bindings {
    const MAILBOX = {
      getByName: (name: string) => {
        const real = appEnv.MAILBOX.getByName(name);
        if (name !== failing) return real;
        return {
          deliver: async () => {
            throw new Error("Durable Object storage operation exceeded timeout.");
          },
          arrivalQuestions: (input: Parameters<typeof real.arrivalQuestions>[0]) => real.arrivalQuestions(input),
          referencedKeys: (keys: string[]) => real.referencedKeys(keys),
        };
      },
    };
    return { ...appEnv, MAILBOX } as unknown as Bindings;
  }

  it("still reaches the others when one fails, and has the sender try again", async () => {
    const bob = await json<Mailbox>(web("/v1/mailboxes", { method: "POST", body: { display_name: "Bob", address: "bob@example.com", user_ids: [userId] } }));
    const cara = await json<Mailbox>(web("/v1/mailboxes", { method: "POST", body: { display_name: "Cara", address: "cara@example.com", user_ids: [userId] } }));
    await json(web("/v1/addresses", { method: "POST", body: { address: "team@example.com", mailbox_ids: [bob.id, cara.id] } }));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const subjects = async (m: Mailbox) => (await list(m, "folder=inbox")).map((s) => s.subject);

    // Whichever of the two comes first, one of these has the failing mailbox ahead of the other.
    for (const [failing, other, subject] of [
      [bob, cara, "bob is down"],
      [cara, bob, "cara is down"],
    ] as const) {
      const raw = textMessage({ to: "team@example.com", subject });
      await expect(deliver(raw, "eve@sender.test", "team@example.com", without(failing.id))).rejects.toThrow("exceeded timeout");
      expect(await subjects(other)).toContain(subject);
      expect(await subjects(failing)).not.toContain(subject);
      // The sender's next try reaches the one that failed, and the other keeps a single copy.
      expect(await deliver(raw, "eve@sender.test", "team@example.com")).toBeNull();
      expect(await subjects(failing)).toContain(subject);
      expect((await subjects(other)).filter((s) => s === subject)).toHaveLength(1);
    }
    expect(warn).toHaveBeenCalledWith("Could not deliver to one of an address's mailboxes", bob.id, expect.any(Error));
  });
});

describe("a raw send", () => {
  it("keeps its subject decoded, for the list of sent mail", async () => {
    const row = (await getMailbox(platform.db, alice.id))!;
    const raw = mime(["From: alice@example.com", "To: bob@sender.test", "Subject: =?UTF-8?B?Q2Fmw6kgbWVudQ==?=", "", "body", ""]);
    const sent = await sendRaw(platform, row, raw, { recipients: ["bob@sender.test"], idempotencyKey: null, saveCopy: false });
    const outbound = (await json<Page<OutboundMessage>>(web(`/v1/mailboxes/${alice.id}/outbound`))).items;
    expect(outbound.find((o) => o.id === sent.outbound_id)?.subject).toBe("Café menu");
  });
});

describe("a delivery event no mailbox has a record of", () => {
  function event(messageId: string, at: Date | null, sender = "alice@example.com"): SendingEvent {
    return {
      type: "cf.email.sending.message.bounced",
      source: { type: "email.sending", domain: "example.com" },
      payload: { eventId: crypto.randomUUID(), messageId, sender, recipient: "carol@sender.test", bounce: { reason: "550 no such user" } },
      ...(at && { metadata: { eventTimestamp: at.toISOString() } }),
    };
  }

  async function consume(body: SendingEvent, attempts = 1) {
    const message = { body, attempts, ack: vi.fn(), retry: vi.fn() };
    await handleSendingEventsBatch({ messages: [message] }, platform);
    return message;
  }

  it("is brought back while the send may not be recorded yet, then dropped", async () => {
    const early = await consume(event("<not-yet@cf.test>", new Date()), 2);
    expect(early.ack).not.toHaveBeenCalled();
    expect(early.retry).toHaveBeenCalledWith({ delaySeconds: retryDelay(2) });

    // Old enough that the send would be recorded: it is something else's mail.
    const old = await consume(event("<never@cf.test>", new Date(Date.now() - 6 * 60 * 1000)));
    expect(old.ack).toHaveBeenCalledTimes(1);
    expect(old.retry).not.toHaveBeenCalled();

    // Without a time to go by, a few tries stand in for it.
    expect((await consume(event("<untimed@cf.test>", null), 3)).retry).toHaveBeenCalledTimes(1);
    expect((await consume(event("<untimed@cf.test>", null), 4)).ack).toHaveBeenCalledTimes(1);

    // From an address that is no mailbox's: never flaremail's to match.
    const stranger = await consume(event("<theirs@cf.test>", new Date(), "billing@example.com"));
    expect(stranger.ack).toHaveBeenCalledTimes(1);
    expect(stranger.retry).not.toHaveBeenCalled();
  });

  it("is applied on the try after the send is recorded", async () => {
    const sent = await json<SendResult>(
      web(`/v1/mailboxes/${alice.id}/send`, { method: "POST", body: { from: "alice@example.com", to: ["carol@sender.test"], subject: "late record", text: "x" } }),
    );
    const done = await consume(event(sent.cloudflare_message_ids[0]!, new Date()), 2);
    expect(done.ack).toHaveBeenCalledTimes(1);
    expect(done.retry).not.toHaveBeenCalled();
    const outbound = (await json<Page<OutboundMessage>>(web(`/v1/mailboxes/${alice.id}/outbound`))).items;
    expect(outbound.find((o) => o.id === sent.outbound_id)?.recipients).toEqual([{ address: "carol@sender.test", status: "bounced", detail: "550 no such user" }]);
  });
});

describe("the sweep", () => {
  it("goes on past a mailbox that cannot say what it uses, and keeps that mailbox's objects", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const objects = [
      { key: `mailboxes/${alice.id}/unsure`, uploaded: new Date(0) },
      { key: "mailboxes/mbx_gone/a", uploaded: new Date(0) },
    ];
    const remove = vi.fn(async () => {});
    const MESSAGES = { list: vi.fn(async () => ({ objects, truncated: false })), delete: remove };
    const MAILBOX = {
      getByName: () => ({
        referencedKeys: async () => {
          throw new Error("Durable Object is overloaded.");
        },
      }),
    };
    await setSetting(platform.db, "sweep_cursor", "");
    expect(await sweep(cloudflarePlatform({ ...appEnv, MESSAGES, MAILBOX } as unknown as Bindings))).toEqual({ checked: 2, deleted: 1 });
    expect(remove.mock.calls).toEqual([[["mailboxes/mbx_gone/a"]]]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("could not ask a mailbox"), alice.id, expect.any(Error));
  });

  it("saves its place after each page, so a run that fails starts the next one further on", async () => {
    let page = 0;
    const list = vi.fn(async () => {
      page++;
      if (page === 3) throw new Error("R2 is unavailable.");
      return { objects: [{ key: `mailboxes/mbx_gone/${page}`, uploaded: new Date(0) }], truncated: true, cursor: `c${page}` };
    });
    const bindings = { ...appEnv, MESSAGES: { list, delete: vi.fn(async () => {}) } } as unknown as Bindings;
    await setSetting(platform.db, "sweep_cursor", "");
    await expect(sweep(cloudflarePlatform(bindings))).rejects.toThrow("R2 is unavailable.");
    expect(await getSetting(platform.db, "sweep_cursor")).toBe("c2");
    await setSetting(platform.db, "sweep_cursor", "");
  });
});
