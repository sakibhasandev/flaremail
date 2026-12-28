// Importing mail from other providers: the IMAP client's parsing, folder and
// label mapping, whole imports against a fake IMAP server, and messages
// uploaded from export files.

import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import type { Folder, ImportJob, ImportMessageResult, Mailbox, Me, MessageSummary, Page } from "@flaremail/api";
import { ImapClient, decodeFolderName, parseInternalDate, parseValues, setTransportFactory } from "@flaremail/core/import/imap";
import { MAX_LIMIT_WAITS } from "@flaremail/core/import/job";
import { runImport, summarize, type ImportState, type RunDeps } from "@flaremail/core/import/run";
import type { ImportCandidate, ImportItem, ImportItemResult } from "@flaremail/core/mailbox/types";
import { cleanFolderName, gmailFolder, parseTakeoutLabels, planFolders, takeoutPlacement } from "@flaremail/core/import/mapping";
import { filePlacement, toCrlf } from "@flaremail/core/import/file";
import { parseHeaderFields } from "@flaremail/core/mail/mime";
import type { MailImport } from "../src/index";
import { deliver, json, web } from "./helpers";
import { fakeImapServer, rawMessage, type FakeAccount } from "@flaremail/core/test/fake-imap";

const enc = new TextEncoder();
const dec = new TextDecoder();

describe("IMAP parsing", () => {
  it("reads lists, quoted strings, NIL and literals", () => {
    const literal = enc.encode("Message-ID: <a@b>\r\n\r\n");
    const values = parseValues([
      'FETCH (UID 7 FLAGS (\\Seen $Forwarded) INTERNALDATE "02-Mar-2021 10:00:00 +0000" X-GM-LABELS (\\Inbox "My \\"Work\\"") ENVELOPE NIL BODY[HEADER.FIELDS (MESSAGE-ID)] {21}',
      literal,
      ")",
    ], "FETCH ".length);
    const items = values[0] as unknown[];
    expect(items.slice(0, 4)).toEqual(["UID", "7", "FLAGS", ["\\Seen", "$Forwarded"]]);
    expect(items[5]).toBe("02-Mar-2021 10:00:00 +0000");
    expect(items[7]).toEqual(["\\Inbox", 'My "Work"']);
    expect(items[9]).toBeNull();
    expect(items[10]).toBe("BODY[HEADER.FIELDS (MESSAGE-ID)]");
    expect(dec.decode(items[11] as Uint8Array)).toBe("Message-ID: <a@b>\r\n\r\n");
  });

  it("decodes modified UTF-7 folder names", () => {
    expect(decodeFolderName("Entw&APw-rfe")).toBe("Entwürfe");
    expect(decodeFolderName("&ZeVnLIqe-")).toBe("日本語");
    expect(decodeFolderName("Tom &- Jerry")).toBe("Tom & Jerry");
    // Names a server sends without encoding them stay as written, rather than ending the import.
    expect(decodeFolderName("R&D -x")).toBe("R&D -x");
    expect(decodeFolderName("R&D-2026")).toBe("R&D-2026");
    expect(decodeFolderName("AT&TX-old")).toBe("AT&TX-old");
  });

  it("reads INTERNALDATE with its zone", () => {
    expect(parseInternalDate("17-Jul-1996 02:44:25 -0700")).toBe(Date.UTC(1996, 6, 17, 9, 44, 25));
    expect(parseInternalDate(" 2-Mar-2021 10:00:00 +0000")).toBe(Date.UTC(2021, 2, 2, 10));
    expect(parseInternalDate("yesterday")).toBeNull();
  });
});

describe("folder and label mapping", () => {
  const folder = (name: string, attributes: string[] = [], delimiter = "/") => ({
    name,
    display: decodeFolderName(name),
    delimiter,
    attributes: attributes.map((a) => a.toLowerCase()),
  });

  it("imports only All Mail from Gmail, plus Spam and Trash when asked", () => {
    const listed = [
      folder("INBOX"),
      folder("[Gmail]", ["\\Noselect"]),
      folder("[Gmail]/All Mail", ["\\All"]),
      folder("[Gmail]/Sent Mail", ["\\Sent"]),
      folder("[Gmail]/Spam", ["\\Junk"]),
      folder("[Gmail]/Trash", ["\\Trash"]),
      folder("Work"),
    ];
    expect(planFolders(listed, { gmail: true, includeTrashAndJunk: false })).toEqual([
      { name: "[Gmail]/All Mail", display: "[Gmail]/All Mail", target: { gmail_labels: true } },
    ]);
    expect(planFolders(listed, { gmail: true, includeTrashAndJunk: true }).map((p) => p.target)).toEqual([
      { gmail_labels: true },
      { role: "junk" },
      { role: "trash" },
    ]);
  });

  it("maps other servers' folders by special use, then by name", () => {
    const listed = [
      folder("INBOX.Work.2026", [], "."),
      folder("INBOX", [], "."),
      folder("Sent Items", [], "."),
      folder("Gesendet", ["\\Sent"], "."),
      folder("Deleted Items", [], "."),
      folder("Starred", ["\\Flagged"], "."),
      folder("Archive", [], "."),
      folder("Pro*jects", [], "."),
    ];
    const plan = planFolders(listed, { gmail: false, includeTrashAndJunk: false });
    expect(plan.map((p) => [p.name, p.target])).toEqual([
      ["INBOX", { role: "inbox" }],
      ["Gesendet", { role: "sent" }],
      ["Sent Items", { role: "sent" }],
      ["Archive", { role: "archive" }],
      ["INBOX.Work.2026", { name: "Work/2026" }],
      ["Pro*jects", { name: "Pro_jects" }],
    ]);
  });

  it("treats a folder inside Trash or Junk as deleted mail or spam: left out with them, under them otherwise", () => {
    const listed = [
      folder("INBOX", [], "."),
      folder("INBOX.Trash", [], "."),
      folder("INBOX.Trash.Old Projects", [], "."),
      folder("INBOX.Trash.Old Projects.2019", [], "."),
      // The server marks this one, whatever it is called.
      folder("Papierkorb2", ["\\Trash"], "."),
      folder("Papierkorb2.Alt", [], "."),
      folder("Spam", [], "."),
      folder("Spam.Newsletters", [], "."),
      // Not inside Trash: only a name that starts the same.
      folder("Trashy novels", [], "."),
      folder("Work.Trash", [], "."),
    ];
    const without = planFolders(listed, { gmail: false, includeTrashAndJunk: false });
    expect(without.map((p) => [p.name, p.target])).toEqual([
      ["INBOX", { role: "inbox" }],
      ["Trashy novels", { name: "Trashy novels" }],
      ["Work.Trash", { name: "Work/Trash" }],
    ]);
    const withThem = planFolders(listed, { gmail: false, includeTrashAndJunk: true });
    expect(withThem.map((p) => [p.name, p.target])).toEqual([
      ["INBOX", { role: "inbox" }],
      ["Trashy novels", { name: "Trashy novels" }],
      ["Work.Trash", { name: "Work/Trash" }],
      ["Spam", { role: "junk" }],
      ["Spam.Newsletters", { name: "Junk/Newsletters" }],
      ["INBOX.Trash", { role: "trash" }],
      ["INBOX.Trash.Old Projects", { name: "Trash/Old Projects" }],
      ["INBOX.Trash.Old Projects.2019", { name: "Trash/Old Projects/2019" }],
      ["Papierkorb2", { role: "trash" }],
      ["Papierkorb2.Alt", { name: "Trash/Alt" }],
    ]);
    // Gmail's Trash holds no folders, and its labels are not read from the list.
    expect(planFolders([folder("[Gmail]/Trash", ["\\Trash"]), folder("[Gmail]/Trash/x")], { gmail: true, includeTrashAndJunk: true })).toHaveLength(1);
  });

  it("puts each Gmail message in one folder", () => {
    expect(gmailFolder(["\\Inbox", "\\Sent", "Work"])).toEqual({ role: "sent" });
    expect(gmailFolder(["\\Important", "\\Inbox", "Work"])).toEqual({ role: "inbox" });
    expect(gmailFolder(["\\Starred", "Clients/Acme", "Work"])).toEqual({ name: "Clients/Acme" });
    expect(gmailFolder(["\\Draft"])).toEqual({ role: "drafts" });
    expect(gmailFolder([])).toEqual({ role: "archive" });
    expect(gmailFolder(["Spam", "Inbox"])).toEqual({ role: "junk" });
    expect(gmailFolder(["constructor"])).toEqual({ name: "constructor" });
  });

  it("reads Takeout labels and flags", () => {
    expect(parseTakeoutLabels('Inbox,"Clients, big",=?UTF-8?Q?Pr=C3=BCfung?=')).toEqual(["Inbox", "Clients, big", "Prüfung"]);
    expect(takeoutPlacement("Archived,Category Updates,Unread")).toEqual({ folder: { role: "archive" }, flags: [] });
    expect(takeoutPlacement("Opened,Starred,Receipts")).toEqual({ folder: { name: "Receipts" }, flags: ["\\Seen", "\\Flagged"] });
  });

  it("reads flags from Thunderbird and mbox status headers", () => {
    const fields = (lines: string[]) => parseHeaderFields(lines.join("\r\n"));
    expect(filePlacement(fields(["X-Mozilla-Status: 0005"]), { role: "inbox" }).flags).toEqual(["\\Seen", "\\Flagged"]);
    expect(filePlacement(fields(["Status: O"]), { role: "inbox" }).flags).toEqual([]);
    expect(filePlacement(fields(["Subject: x"]), { role: "sent" }).flags).toEqual(["\\Seen"]);
  });

  it("cleans names flaremail cannot use", () => {
    expect(cleanFolderName("INBOX/Projects", "/")).toBe("Projects");
    expect(cleanFolderName(" a / b ", "/")).toBe("a/b");
    expect(cleanFolderName("INBOX", "/")).toBe("INBOX");
    expect(cleanFolderName("///", "/")).toBeNull();
  });

  it("adds CRs to bare line feeds", () => {
    expect(dec.decode(toCrlf(enc.encode("a\nb\r\nc\n")))).toBe("a\r\nb\r\nc\r\n");
  });
});

// ---------------------------------------------------------------- whole imports

let mailbox: Mailbox;
const mb = () => `/v1/mailboxes/${mailbox.id}`;

beforeAll(async () => {
  const me = await json<Me>(web("/v1/me"));
  await json(web("/v1/domains", { method: "POST", body: { name: "import.test", mode: "manual" } }));
  mailbox = await json<Mailbox>(
    web("/v1/mailboxes", { method: "POST", body: { display_name: "Me", address: "me@import.test", user_ids: [me.user!.id] } }),
  );
});

afterEach(() => setTransportFactory(null));

let servers: ReturnType<typeof fakeImapServer>[] = [];
function serve(account: FakeAccount): void {
  servers = [];
  setTransportFactory(() => {
    const server = fakeImapServer(account);
    servers.push(server);
    return server.transport;
  });
}

async function runUntilDone(id: string): Promise<ImportJob> {
  const stub = env.IMPORTS.getByName(id);
  for (let i = 0; i < 50; i++) {
    await runDurableObjectAlarm(stub);
    const job = await json<ImportJob>(web(`${mb()}/imports/${id}`));
    if (job.status !== "running") return job;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error("The import did not finish.");
}

async function folders(): Promise<Folder[]> {
  return (await json<Page<Folder>>(web(`${mb()}/folders`))).items;
}

async function messagesIn(folder: string): Promise<MessageSummary[]> {
  return (await json<Page<MessageSummary>>(web(`${mb()}/messages?folder=${folder}&limit=100`))).items;
}

const gmail: FakeAccount = {
  username: "me@gmail.test",
  password: "abcdefghijklmnop",
  gmail: true,
  folders: [
    { name: "INBOX", attributes: ["\\HasNoChildren"], uidValidity: 1, messages: [] },
    { name: "[Gmail]", attributes: ["\\Noselect", "\\HasChildren"], uidValidity: 1, messages: [] },
    {
      name: "[Gmail]/All Mail",
      attributes: ["\\All", "\\HasNoChildren"],
      uidValidity: 11,
      messages: [
        { uid: 3, gmailId: "1001", labels: ["\\Inbox", "\\Important"], flags: ["\\Seen"], date: "02-Mar-2021 10:00:00 +0000", raw: rawMessage({ id: "g1", subject: "Hello from Gmail" }) },
        { uid: 5, gmailId: "1002", labels: ["\\Sent"], flags: ["\\Seen"], raw: rawMessage({ id: "g2", from: "me@gmail.test", to: "friend@old.test" }) },
        { uid: 9, gmailId: "1003", labels: ["Receipts/2021", "\\Starred"], flags: ["\\Flagged"], raw: rawMessage({ id: "g3" }) },
        { uid: 12, gmailId: "1004", labels: [], flags: ["\\Seen"], raw: rawMessage({ id: "g4" }) },
        { uid: 13, gmailId: "1005", labels: ["\\Inbox"], raw: rawMessage({ id: "forwarded" }) },
      ],
    },
    { name: "[Gmail]/Spam", attributes: ["\\Junk"], uidValidity: 12, messages: [{ uid: 1, gmailId: "1006", raw: rawMessage({ id: "spam" }) }] },
  ],
};

describe("importing from Gmail", () => {
  let job: ImportJob;

  it("refuses a wrong password at once", async () => {
    serve({ ...gmail, password: "something else" });
    const res = await web(`${mb()}/imports`, {
      method: "POST",
      body: { provider: "gmail", username: "me@gmail.test", password: "abcd efgh ijkl mnop" },
    });
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("refused the sign-in");
  });

  it("imports All Mail into one folder per message, keeping dates and flags", async () => {
    // A message that was forwarded here before the move is not imported twice.
    expect(await deliver(enc.encode(rawMessage({ id: "forwarded", to: "me@import.test" })), "friend@old.test", "me@import.test")).toBeNull();
    serve(gmail);
    // Gmail shows app passwords in groups of four; the spaces are dropped.
    const started = await json<ImportJob>(
      web(`${mb()}/imports`, { method: "POST", body: { provider: "gmail", username: "me@gmail.test", password: "abcd efgh ijkl mnop" } }),
    );
    expect(started.status).toBe("running");
    job = await runUntilDone(started.id);
    expect(job).toMatchObject({ status: "done", imported: 4, duplicates: 1, skipped: 0, total: 5, error: null });
    expect(job.folders).toEqual([{ source: "[Gmail]/All Mail", target: "By Gmail label", total: 5, done: 5 }]);

    const inbox = await messagesIn("inbox");
    const hello = inbox.find((m) => m.subject === "Hello from Gmail")!;
    expect(hello.flags).toContain("\\Seen");
    expect(hello.received_at).toBe(Date.UTC(2021, 2, 2, 10));
    expect(inbox.filter((m) => m.message_id === "<forwarded@old.test>")).toHaveLength(1);
    expect((await messagesIn("sent")).map((m) => m.message_id)).toEqual(["<g2@old.test>"]);
    expect((await messagesIn("archive")).map((m) => m.message_id)).toEqual(["<g4@old.test>"]);
    const receipts = (await folders()).find((f) => f.name === "Receipts/2021")!;
    expect(receipts).toBeDefined();
    const [g3] = await messagesIn(String(receipts.id));
    expect(g3?.flags).toEqual(["\\Flagged"]);
    // Spam was left out, and nothing was ever written to the account.
    expect((await messagesIn("junk"))).toHaveLength(0);
    const sent = servers.flatMap((s) => s.commands).join("\n");
    expect(sent).not.toMatch(/\b(STORE|SELECT|EXPUNGE|APPEND|COPY|MOVE)\b/);
  });

  it("downloads nothing when run again", async () => {
    serve(gmail);
    const again = await json<ImportJob>(
      web(`${mb()}/imports`, { method: "POST", body: { provider: "gmail", username: "me@gmail.test", password: "abcdefghijklmnop" } }),
    );
    const done = await runUntilDone(again.id);
    expect(done).toMatchObject({ status: "done", imported: 0, duplicates: 5 });
    expect(servers.flatMap((s) => s.commands).some((c) => c.includes("BODY.PEEK[]"))).toBe(false);
  });

  it("says what to change in Gmail when it hides All Mail, rather than finishing with nothing", async () => {
    serve({ ...gmail, folders: gmail.folders.filter((f) => f.name !== "[Gmail]/All Mail") });
    const started = await json<ImportJob>(
      web(`${mb()}/imports`, {
        method: "POST",
        body: { provider: "gmail", username: "me@gmail.test", password: "abcdefghijklmnop", include_trash_and_junk: true },
      }),
    );
    const ended = await runUntilDone(started.id);
    expect(ended).toMatchObject({ status: "failed", imported: 0 });
    expect(ended.error?.message).toMatch(/Show in IMAP/);
    expect((await web(`${mb()}/imports/${ended.id}`, { method: "DELETE" })).status).toBe(204);
  });

  it("lists imports, newest first, and removes them", async () => {
    const list = await json<Page<ImportJob>>(web(`${mb()}/imports`));
    expect(list.items.length).toBeGreaterThanOrEqual(2);
    expect(list.items[list.items.length - 1]!.id).toBe(job.id);
    expect((await web(`${mb()}/imports/${job.id}`, { method: "DELETE" })).status).toBe(204);
    expect((await web(`${mb()}/imports/${job.id}`)).status).toBe(404);
    // The mail it imported stays.
    expect((await messagesIn("sent")).length).toBe(1);
  });

  it("waits and tries again later when Gmail limits downloads", async () => {
    serve({
      ...gmail,
      username: "busy@gmail.test",
      failBodiesWith: "[OVERQUOTA] Account exceeded command or bandwidth limits.",
      folders: gmail.folders.map((f) =>
        f.name === "[Gmail]/All Mail" ? { ...f, messages: [{ uid: 1, gmailId: "2001", labels: ["\\Inbox"], raw: rawMessage({ id: "limited" }) }] } : f,
      ),
    });
    const started = await json<ImportJob>(
      web(`${mb()}/imports`, { method: "POST", body: { provider: "gmail", username: "busy@gmail.test", password: "abcdefghijklmnop" } }),
    );
    const waiting = await runUntilDone(started.id);
    expect(waiting.status).toBe("waiting");
    expect(waiting.error?.code).toBe("provider_limit");
    expect(waiting.retry_at).toBeGreaterThan(Date.now() + 30 * 60_000);
    // Only one import of an account at a time.
    const twice = await web(`${mb()}/imports`, {
      method: "POST",
      body: { provider: "gmail", username: "BUSY@gmail.test", password: "abcdefghijklmnop" },
    });
    expect(twice.status).toBe(409);
    expect((await web(`${mb()}/imports/${started.id}`, { method: "DELETE" })).status).toBe(204);
  });
});

describe("importing from another IMAP server", () => {
  it("keeps the folders, mapping the special ones", async () => {
    serve({
      username: "me@host.test",
      password: "secret",
      delimiter: ".",
      folders: [
        { name: "INBOX", attributes: [], uidValidity: 5, messages: [{ uid: 1, flags: ["\\Seen", "\\Answered"], raw: rawMessage({ id: "o1" }) }] },
        { name: "INBOX.Projects", attributes: [], uidValidity: 6, messages: [{ uid: 40, raw: rawMessage({ id: "o2" }) }, { uid: 900, raw: rawMessage({ id: "o3" }) }] },
        { name: "Sent Items", attributes: [], uidValidity: 7, messages: [{ uid: 2, flags: ["\\Seen"], raw: rawMessage({ id: "o4" }) }] },
        { name: "Trash", attributes: ["\\Trash"], uidValidity: 8, messages: [{ uid: 1, raw: rawMessage({ id: "o5" }) }] },
        { name: "Big", attributes: [], uidValidity: 9, messages: [{ uid: 1, raw: rawMessage({ id: "big", body: "x".repeat(26 * 1024 * 1024) }) }] },
      ],
    });
    const started = await json<ImportJob>(
      web(`${mb()}/imports`, {
        method: "POST",
        body: { provider: "other", host: "imap.host.test", port: 993, username: "me@host.test", password: "secret" },
      }),
    );
    const job = await runUntilDone(started.id);
    expect(job).toMatchObject({ status: "done", imported: 4, skipped: 1, duplicates: 0 });
    expect(job.folders.map((f) => [f.source, f.target])).toEqual([
      ["INBOX", "Inbox"],
      ["Sent Items", "Sent"],
      ["Big", "Big"],
      ["INBOX.Projects", "Projects"],
    ]);
    const projects = (await folders()).find((f) => f.name === "Projects")!;
    expect((await messagesIn(String(projects.id))).length).toBe(2);
    const o1 = (await messagesIn("inbox")).find((m) => m.message_id === "<o1@old.test>")!;
    expect(o1.flags.sort()).toEqual(["\\Answered", "\\Seen"]);
    // The 26 MiB message was never downloaded.
    let inBig = false;
    let bigDownloads = 0;
    for (const c of servers.flatMap((s) => s.commands)) {
      if (c.includes("EXAMINE")) inBig = c.includes('"Big"');
      else if (inBig && c.includes("BODY.PEEK[]")) bigDownloads++;
    }
    expect(bigDownloads).toBe(0);
  });

  it("stops with a clear error when the mailbox is full", async () => {
    await json(web(`/v1/mailboxes/${mailbox.id}`, { method: "PATCH", body: { quota_bytes: 1 } }));
    serve({
      username: "full@host.test",
      password: "secret",
      folders: [{ name: "INBOX", attributes: [], uidValidity: 1, messages: [{ uid: 1, raw: rawMessage({ id: "nofit" }) }] }],
    });
    const started = await json<ImportJob>(
      web(`${mb()}/imports`, {
        method: "POST",
        body: { provider: "other", host: "imap.host.test", username: "full@host.test", password: "secret" },
      }),
    );
    const job = await runUntilDone(started.id);
    expect(job.status).toBe("failed");
    expect(job.error?.code).toBe("mailbox_full");
    await json(web(`/v1/mailboxes/${mailbox.id}`, { method: "PATCH", body: { quota_bytes: null } }));
  });

  it("leaves out a folder inside Trash unless Trash is asked for, and a folder the server will not open", async () => {
    serve({
      username: "tidy@host.test",
      password: "secret",
      folders: [
        { name: "INBOX", attributes: [], uidValidity: 1, messages: [{ uid: 1, raw: rawMessage({ id: "t1" }) }] },
        { name: "Trash", attributes: ["\\Trash"], uidValidity: 2, messages: [] },
        { name: "Trash/Old Projects", attributes: [], uidValidity: 3, messages: [{ uid: 1, raw: rawMessage({ id: "t2" }) }] },
        { name: "Team", attributes: [], uidValidity: 4, messages: [{ uid: 1, raw: rawMessage({ id: "t3" }) }], refuse: "Permission denied" },
        { name: "Zebra", attributes: [], uidValidity: 5, messages: [{ uid: 1, raw: rawMessage({ id: "t4" }) }] },
      ],
    });
    const started = await json<ImportJob>(
      web(`${mb()}/imports`, { method: "POST", body: { provider: "other", host: "imap.host.test", username: "tidy@host.test", password: "secret" } }),
    );
    const job = await runUntilDone(started.id);
    // The refused folder did not end the import: Zebra, sorted after it, came across.
    expect(job).toMatchObject({ status: "done", imported: 2, error: null });
    expect(job.folders).toEqual([
      { source: "INBOX", target: "Inbox", total: 1, done: 1 },
      { source: "Team", target: "Team", total: 0, done: 0, error: "EXAMINE failed: Permission denied" },
      { source: "Zebra", target: "Zebra", total: 1, done: 1 },
    ]);
    expect((await folders()).some((f) => /Old Projects/.test(f.name))).toBe(false);
    expect((await web(`${mb()}/imports/${job.id}`, { method: "DELETE" })).status).toBe(204);
  });

  /** An import's saved state, changed by `change` when given. Undefined once the import has ended and deleted it. */
  const savedState = (id: string, change?: (s: ImportState) => void) =>
    runInDurableObject(env.IMPORTS.getByName(id), async (_instance: MailImport, ctx) => {
      const state = await ctx.storage.get<ImportState>("state");
      if (state && change) {
        change(state);
        await ctx.storage.put("state", state);
      }
      return state;
    });

  /** Starts an import of `account`, changes its saved state, and runs it once. */
  async function runOnce(account: FakeAccount, change: (s: ImportState) => void): Promise<ImportJob> {
    serve(account);
    const started = await json<ImportJob>(
      web(`${mb()}/imports`, { method: "POST", body: { provider: "other", host: "imap.host.test", username: account.username, password: account.password } }),
    );
    await savedState(started.id, change);
    return runUntilDone(started.id);
  }

  const twoFolders = (username: string): FakeAccount => ({
    username,
    password: "secret",
    failBodiesWith: "Server busy",
    folders: [
      { name: "INBOX", attributes: [], uidValidity: 1, messages: [{ uid: 1, raw: rawMessage({ id: `${username}-1` }) }] },
      { name: "Later", attributes: [], uidValidity: 2, messages: [{ uid: 1, raw: rawMessage({ id: `${username}-2` }) }] },
    ],
  });

  it("gives up after failures in a row only when nothing was copied between them", async () => {
    // One more failure would end either import. The first copies a folder before the server fails it.
    const moving = await runOnce({ ...twoFolders("moving@host.test"), failBodiesAfter: 1 }, (s) => (s.failures = 6));
    expect(moving).toMatchObject({ status: "waiting", imported: 1 });
    expect((await savedState(moving.id))?.failures).toBe(1);
    expect((await web(`${mb()}/imports/${moving.id}`, { method: "DELETE" })).status).toBe(204);

    const stuck = await runOnce(twoFolders("stuck@host.test"), (s) => (s.failures = 6));
    expect(stuck).toMatchObject({ status: "failed", imported: 0 });
    expect(stuck.error?.code).toBe("protocol");
    expect(await savedState(stuck.id)).toBeUndefined();
    expect((await web(`${mb()}/imports/${stuck.id}`, { method: "DELETE" })).status).toBe(204);
  });

  it("stops waiting for a provider's limit after two days with nothing copied, and forgets the password", async () => {
    const limited = (username: string): FakeAccount => ({ ...twoFolders(username), failBodiesWith: "[UNAVAILABLE] Account locked, try again later" });
    const waiting = await runOnce(limited("patient@host.test"), (s) => (s.limit_waits = MAX_LIMIT_WAITS - 1));
    expect(waiting.status).toBe("waiting");
    expect((await savedState(waiting.id))?.limit_waits).toBe(MAX_LIMIT_WAITS);
    expect((await web(`${mb()}/imports/${waiting.id}`, { method: "DELETE" })).status).toBe(204);

    const ended = await runOnce(limited("locked@host.test"), (s) => (s.limit_waits = MAX_LIMIT_WAITS));
    expect(ended.status).toBe("failed");
    expect(ended.error?.code).toBe("provider_limit");
    expect(ended.error?.message).toMatch(/two days/);
    expect(await savedState(ended.id)).toBeUndefined();
    expect((await web(`${mb()}/imports/${ended.id}`, { method: "DELETE" })).status).toBe(204);

    // Mail copied before the limit starts the count again.
    const moving = await runOnce({ ...limited("partly@host.test"), failBodiesAfter: 1 }, (s) => (s.limit_waits = MAX_LIMIT_WAITS));
    expect(moving).toMatchObject({ status: "waiting", imported: 1 });
    expect((await savedState(moving.id))?.limit_waits).toBe(1);
    expect((await web(`${mb()}/imports/${moving.id}`, { method: "DELETE" })).status).toBe(204);
  });

  it("keeps no password when the import could not be recorded", async () => {
    const account: FakeAccount = { username: "twice@host.test", password: "secret", folders: [{ name: "INBOX", attributes: [], uidValidity: 1, messages: [] }] };
    serve(account);
    const input = {
      id: "imp_recorded_once",
      mailbox_id: mailbox.id,
      provider: "other" as const,
      config: { host: "imap.host.test", port: 993, security: "tls" as const, username: account.username, password: account.password, include_trash_and_junk: false },
    };
    await runInDurableObject(env.IMPORTS.getByName(input.id), (instance: MailImport) => instance.start(input));
    // A second object cannot record a job under the same ID, and must then hold nothing.
    const other = env.IMPORTS.getByName("imp_not_recorded");
    const outcome = await runInDurableObject(other, async (instance: MailImport, ctx) => {
      const error = await instance.start(input).then(
        () => null,
        (err: unknown) => err,
      );
      return { failed: error !== null, state: await ctx.storage.get("state"), alarm: await ctx.storage.getAlarm() };
    });
    expect(outcome).toEqual({ failed: true, state: undefined, alarm: null });
    // The first import is untouched.
    expect((await savedState(input.id))?.config.password).toBe("secret");
    expect((await web(`${mb()}/imports/${input.id}`, { method: "DELETE" })).status).toBe(204);
  });

  it("checks the request", async () => {
    const bad = async (body: unknown) => (await web(`${mb()}/imports`, { method: "POST", body })).status;
    // Addresses that only something beside flaremail could have, never a mail provider.
    for (const host of ["127.0.0.1", "10.0.0.5", "192.168.1.10", "172.16.0.1", "169.254.169.254", "0.0.0.0", "100.64.0.1", "imap.localhost", "[::1]", "::1"]) {
      expect(await bad({ provider: "other", host, username: "a", password: "b" })).toBe(400);
    }
    expect(await bad({ provider: "outlook", username: "a", password: "b" })).toBe(400);
    expect(await bad({ provider: "other", username: "a", password: "b" })).toBe(400);
    expect(await bad({ provider: "other", host: "not a host", username: "a", password: "b" })).toBe(400);
    expect(await bad({ provider: "other", host: "imap.x.test", port: 25, username: "a", password: "b" })).toBe(400);
    expect(await bad({ provider: "gmail", username: "a" })).toBe(400);
  });
});

describe("importing from a file", () => {
  const fetchRaw = (raw: string, query: string): Promise<Response> =>
    exports.default.fetch(
      new Request(`http://localhost${mb()}/imports/messages${query}`, {
        method: "POST",
        headers: { Origin: "http://localhost", "Content-Type": "message/rfc822" },
        body: raw,
      }),
    );

  it("uses Takeout's labels, and recognizes the same message uploaded again", async () => {
    const raw = ["X-Gmail-Labels: Opened,Starred,Travel", rawMessage({ id: "takeout1", subject: "Flight" })].join("\r\n");
    const first = await json<ImportMessageResult>(fetchRaw(raw, "?received_at=1600000000000"));
    expect(first.status).toBe("stored");
    const travel = (await folders()).find((f) => f.name === "Travel")!;
    const [msg] = await messagesIn(String(travel.id));
    expect(msg).toMatchObject({ id: first.id, subject: "Flight", received_at: 1600000000000 });
    expect(msg!.flags.sort()).toEqual(["\\Flagged", "\\Seen"]);
    const again = await json<ImportMessageResult>(fetchRaw(raw, ""));
    expect(again).toEqual({ status: "duplicate", id: null, folder_id: null });
  });

  it("stores files with bare line feeds as CRLF, in the folder chosen", async () => {
    const raw = rawMessage({ id: "thunderbird1", subject: "From Thunderbird" }).replace(/\r\n/g, "\n");
    const res = await json<ImportMessageResult>(fetchRaw(raw, "?folder_name=Old%20mail/2019"));
    expect(res.status).toBe("stored");
    const folder = (await folders()).find((f) => f.name === "Old mail/2019")!;
    expect(folder.id).toBe(res.folder_id);
    const stored = dec.decode(await (await web(`${mb()}/messages/${res.id}/raw`)).arrayBuffer());
    expect(stored).toContain("Subject: From Thunderbird\r\n");
    expect(stored).not.toMatch(/[^\r]\n/);
  });
});

describe("resuming a run", () => {
  const account: FakeAccount = {
    username: "u",
    password: "p",
    folders: [
      {
        name: "INBOX",
        attributes: [],
        uidValidity: 3,
        messages: Array.from({ length: 23 }, (_, k) => ({ uid: k * 3 + 1, raw: rawMessage({ id: `r${k}` }) })),
      },
      { name: "Later", attributes: [], uidValidity: 4, messages: [{ uid: 7, raw: rawMessage({ id: "later" }) }] },
    ],
  };

  function newState(): ImportState {
    const job = {
      id: "imp_test", mailbox_id: "mbx_test", provider: "other" as const, account: "u", host: "h", status: "running" as const,
      retry_at: null, imported: 0, duplicates: 0, skipped: 0, total: 0, folders: [], error: null, created_at: 0, updated_at: 0, finished_at: null,
    };
    return { job, config: { host: "h", port: 993, security: "tls", username: "u", password: "p", include_trash_and_junk: false }, folders: null, failures: 0, crashes: 0, running_since: null };
  }

  /** A mailbox in memory, and a clock that moves one tick per question. */
  function deps(client: ImapClient, store: Map<string, string>, opts: { ticks: number; groupSize?: number; skipNext?: boolean }): RunDeps {
    let clock = 0;
    return {
      client,
      mailbox: {
        importExisting: async (cs: ImportCandidate[]) => cs.map((c) => store.has(c.key!)),
        importMessages: async (items: ImportItem[]): Promise<ImportItemResult[]> =>
          items.map((i) => {
            if (store.has(i.key!)) return { status: "duplicate" };
            store.set(i.key!, i.index.message_id!);
            return { status: "stored", id: i.key!, folder_id: 1 };
          }),
      },
      putRaw: async () => "r2",
      deleteRaw: async () => {},
      quotaBytes: null,
      save: async (s) => summarize(s),
      now: () => clock++,
      deadline: opts.ticks,
      maxBytes: Infinity,
      groupSize: opts.groupSize ?? 4,
      skipNext: opts.skipNext ?? false,
    };
  }

  async function connect(): Promise<ImapClient> {
    const client = await ImapClient.open({ host: "h", port: 993, security: "tls" }, fakeImapServer(account).transport);
    await client.login("u", "p");
    return client;
  }

  it("stops when its time is up and continues where it stopped, without repeating or missing a message", async () => {
    const state = newState();
    const store = new Map<string, string>();
    let runs = 0;
    for (;;) {
      runs++;
      const client = await connect();
      const outcome = await runImport(state, deps(client, store, { ticks: 6 }));
      await client.logout();
      if (outcome === "done") break;
      expect(runs).toBeLessThan(40);
    }
    expect(runs).toBeGreaterThan(2);
    expect(state.job).toMatchObject({ imported: 24, duplicates: 0, skipped: 0, total: 24 });
    expect(new Set(store.values()).size).toBe(24);
    expect(state.folders!.map((f) => [f.done, f.total, f.finished])).toEqual([[23, 23, true], [1, 1, true]]);
  });

  it("skips the message that stopped earlier runs", async () => {
    const state = newState();
    const store = new Map<string, string>();
    const client = await connect();
    expect(await runImport(state, deps(client, store, { ticks: 1e9, groupSize: 1, skipNext: true }))).toBe("done");
    await client.logout();
    expect(state.job).toMatchObject({ imported: 23, skipped: 1 });
    expect([...store.values()]).not.toContain("<r0@old.test>");
  });
});
