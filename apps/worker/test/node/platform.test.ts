// flaremail on a platform that is not Cloudflare (platform.ts), in plain Node: setup, receiving,
// reading, search, sending, delivery reports, live updates, imports and deleting a mailbox. The
// behaviour itself is tested in the Workers runtime (test/*.test.ts); this is about it needing
// nothing that a Platform does not give.

import { Hono } from "hono";
import { beforeAll, describe, expect, it, vi } from "vitest";
import type { Contact, Folder, ImportJob, LiveEvent, Mailbox, Me, MessageSummary, OutboundMessage, Page, SendResult } from "@flaremail/api";
import { createApp, dailyTasks, handleDeliveryReport, receiveEmail } from "../../src/engine";
import { fakeImapServer, rawMessage } from "../fake-imap";
import { localPlatform, SIGNED_IN } from "./platform";

const DAY = 24 * 60 * 60 * 1000;
const WEB = "https://mail.test";

const account = {
  username: "me@old.test",
  password: "app-password",
  folders: [
    { name: "INBOX", attributes: [], uidValidity: 1, messages: [1, 2, 3].map((uid) => ({ uid, raw: rawMessage({ id: `old-${uid}`, to: "me@old.test" }), flags: ["\\Seen"] })) },
    { name: "Travel", attributes: [], uidValidity: 1, messages: [{ uid: 1, raw: rawMessage({ id: "trip", to: "me@old.test", subject: "Train tickets" }) }] },
  ],
};
const platform = localPlatform(() => fakeImapServer(account).transport);
// This platform is set up by its own code, so it has no setup routes.
const app = createApp(new Hono());

async function web<T>(path: string, init: { method?: string; body?: unknown; headers?: Record<string, string> } = {}): Promise<T> {
  const background: Promise<unknown>[] = [];
  const res = await app.fetch(
    new Request(`${WEB}/v1${path}`, {
      method: init.method ?? "GET",
      headers: { Origin: WEB, "Content-Type": "application/json", [SIGNED_IN]: "owner@example.com", ...init.headers },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    }),
    platform,
    { waitUntil: (p: Promise<unknown>) => void background.push(p), passThroughOnException: () => {}, props: {} },
  );
  await Promise.all(background);
  const text = await res.text();
  if (!res.ok) throw new Error(`${res.status}: ${text}`);
  return (text ? JSON.parse(text) : undefined) as T;
}

/** Delivers a message to alice@example.com, and returns why it was refused, if it was. */
async function deliver(lines: string[], to = "alice@example.com"): Promise<string | null> {
  let refused: string | null = null;
  const raw = new Response(lines.join("\r\n")).body!;
  await receiveEmail({ from: "eve@sender.test", to, raw, reject: (reason) => void (refused = reason) }, platform);
  return refused;
}

const letter = (id: string, subject: string, body: string, fields: string[] = []) => [
  ...fields,
  "From: Eve <eve@sender.test>",
  "To: alice@example.com",
  `Subject: ${subject}`,
  `Message-ID: <${id}@sender.test>`,
  "Date: Mon, 07 Dec 2026 12:00:00 +0000",
  "",
  body,
  "",
];

let mailbox: Mailbox;
const mb = () => `/mailboxes/${mailbox.id}`;
const messages = async (query: string) => (await web<Page<MessageSummary>>(`${mb()}/messages?${query}`)).items;

beforeAll(async () => {
  const me = await web<Me>("/me");
  expect(me.user).toMatchObject({ email: "owner@example.com", role: "owner" });
  await web("/domains", { method: "POST", body: { name: "example.com" } });
  mailbox = await web<Mailbox>("/mailboxes", { method: "POST", body: { display_name: "Alice", address: "alice@example.com", user_ids: [me.user!.id] } });
});

describe("flaremail without Cloudflare", () => {
  it("runs outside the Workers runtime", () => {
    expect(process.versions.node).toBeTruthy();
    expect("WebSocketPair" in globalThis).toBe(false);
  });

  it("asks the platform who is signed in", async () => {
    await expect(web("/me", { headers: { [SIGNED_IN]: "" } })).rejects.toThrow("401");
  });

  it("receives, stores and finds mail, and reports it to open inboxes", async () => {
    await web(`${mb()}/events`, { headers: { Upgrade: "websocket" } });
    expect(await deliver(letter("lunch", "Lunch on Friday", "Shall we try the noodle place?"))).toBeNull();
    expect(await deliver(letter("nobody", "Hello", "Hi"), "nobody@example.com")).toBe("No such user here");

    const [found] = await messages("q=noodle");
    expect(found).toMatchObject({ subject: "Lunch on Friday", from: { address: "eve@sender.test" } });
    expect(platform.files.stored.size).toBe(1);

    const updates = platform.liveUpdates.get(mailbox.id)!.map((text) => JSON.parse(text) as LiveEvent);
    expect(updates.map((u) => u.type)).toEqual(["hello", "changed"]);
    expect(updates[1]!.modseq).toBeGreaterThan(updates[0]!.modseq);
  });

  it("trusts only the results that its own mail server writes", async () => {
    const failed = (server: string) => [`Authentication-Results: ${server}; dmarc=fail header.from=sender.test; spf=fail; dkim=fail`];
    await deliver(letter("forged", "From another server", "x", failed("mx.cloudflare.net")));
    await deliver(letter("checked", "From our server", "x", failed("mx.mail.test")));
    expect((await messages("folder=junk")).map((m) => m.subject)).toEqual(["From our server"]);
  });

  it("changes messages, and refuses a change it cannot make", async () => {
    const [found] = await messages("q=noodle");
    await web(`${mb()}/messages/${found!.id}`, { method: "PATCH", body: { flags: { add: ["\\Flagged"] } } });
    expect((await messages("q=noodle"))[0]!.flags).toContain("\\Flagged");
    await expect(web(`${mb()}/messages/${found!.id}`, { method: "PATCH", body: { folder_id: 9999 } })).rejects.toThrow("404");
    expect((await messages("folder=inbox")).map((m) => m.id)).toContain(found!.id);
  });

  it("sends mail and records what became of it", async () => {
    const result = await web<SendResult>(`${mb()}/send`, {
      method: "POST",
      body: { from: "alice@example.com", to: ["bob@sender.test"], subject: "Hello Bob", text: "Hi" },
    });
    expect(platform.sent).toMatchObject([{ subject: "Hello Bob", to: [{ address: "bob@sender.test" }] }]);
    expect((await messages("folder=sent"))[0]!.id).toBe(result.sent_copy!.id);

    await handleDeliveryReport(
      { providerId: platform.sent[0]!.providerId, sender: "alice@example.com", recipient: "bob@sender.test", status: "delivered", detail: "250 OK" },
      platform,
    );
    const [record] = (await web<Page<OutboundMessage>>(`${mb()}/outbound`)).items;
    expect(record!.recipients).toMatchObject([{ address: "bob@sender.test", status: "delivered" }]);
    expect((await web<Page<Contact>>(`${mb()}/contacts`)).items.map((c) => c.address)).toContain("bob@sender.test");
  });

  it("imports mail over the platform's sockets, in runs from its timer", async () => {
    const job = await web<ImportJob>(`${mb()}/imports`, {
      method: "POST",
      body: { provider: "other", username: account.username, password: account.password, host: "imap.old.test", port: 993, security: "tls" },
    });
    expect(job.status).toBe("running");
    expect(await platform.runTimers()).toBe(1);
    expect(await web<ImportJob>(`${mb()}/imports/${job.id}`)).toMatchObject({ status: "done", imported: 4 });
    const folders = (await web<Page<Folder>>(`${mb()}/folders`)).items;
    expect(folders.map((f) => f.name)).toContain("Travel");
    expect(await messages("q=tickets")).toHaveLength(1);
    // The password is gone, and nothing is left to run.
    expect(await platform.runTimers()).toBe(0);
  });

  it("does the day's maintenance", async () => {
    expect(await platform.runTimers(Date.now() + 2 * DAY)).toBe(1);
    const fetched = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("offline"));
    const logged = [vi.spyOn(console, "log"), vi.spyOn(console, "error"), vi.spyOn(console, "warn")].map((s) => s.mockImplementation(() => {}));
    try {
      await Promise.all(dailyTasks(platform));
    } finally {
      for (const spy of [fetched, ...logged]) spy.mockRestore();
    }
    expect(await messages("q=noodle")).toHaveLength(1);
  });

  it("deletes a mailbox with everything in it", async () => {
    expect(platform.files.stored.size).toBeGreaterThan(0);
    await web(mb(), { method: "DELETE" });
    expect((await platform.runJobs()).map((j) => j.kind)).toContain("purge_mailbox");
    expect(platform.files.stored.size).toBe(0);
    expect(platform.liveUpdates.has(mailbox.id)).toBe(false);
  });
});
