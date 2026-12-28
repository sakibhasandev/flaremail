// One run of an IMAP import against the fake server, traced: every command
// sent to the server and every question and write to the mailbox, R2 and
// the saved state, in the order they happen. A run is resumed from what it
// saved, so that order is what these tests pin.

import { describe, expect, it } from "vitest";
import { ImapClient, type FetchedMessage, type Transport } from "@flaremail/core/import/imap";
import { MailboxFull, runImport, summarize, windowAnswers, type ImportState, type RunDeps } from "@flaremail/core/import/run";
import type { ImportFolder } from "@flaremail/core/mailbox/types";
import { fakeImapServer, rawMessage, type FakeAccount, type FakeMessage } from "@flaremail/core/test/fake-imap";

const dec = new TextDecoder();

function newState(): ImportState {
  const job = {
    id: "imp_test", mailbox_id: "mbx_test", provider: "other" as const, account: "u", host: "h", status: "running" as const,
    retry_at: null, imported: 0, duplicates: 0, skipped: 0, total: 0, folders: [], error: null, created_at: 0, updated_at: 0, finished_at: null,
  };
  const config = { host: "h", port: 993, security: "tls" as const, username: "u", password: "p", include_trash_and_junk: false };
  return { job, config, folders: null, failures: 0, crashes: 0, running_since: null };
}

const message = (uid: number, id: string, extra: Partial<FakeMessage> = {}): FakeMessage => ({ uid, raw: rawMessage({ id }), ...extra });
/** A message's ID in a trace: `<a1@old.test>` is `a1`. */
const short = (messageId: string | null) => messageId!.replace(/^<(.*)@old\.test>$/, "$1");
const where = (f: ImportFolder) => ("role" in f ? f.role : f.name);

interface Mailbox {
  /** Messages the mailbox has, by short ID. */
  has: Set<string>;
  /** What the mailbox answers for a message instead of storing it. */
  answers?: Record<string, "duplicate" | "full">;
  /** Messages the mailbox cannot store: a call that holds one fails. */
  poison?: string[];
  /** Messages R2 refuses. */
  putFails?: string[];
  /** Runs when the mailbox is asked which messages it has. */
  onExisting?: () => void;
}

/** Runs an import once and returns what it did, in order, and how it ended. */
async function traceRun(
  account: FakeAccount,
  state: ImportState,
  mailbox: Mailbox,
  opts: { deadline?: number; maxBytes?: number; groupSize?: number; skipNext?: boolean } = {},
): Promise<{ trace: string[]; result: string }> {
  const trace: string[] = [];
  const { transport } = fakeImapServer(account);
  const traced: Transport = {
    read: () => transport.read(),
    write: (bytes) => {
      trace.push(`imap ${dec.decode(bytes).trimEnd()}`);
      return transport.write(bytes);
    },
    close: () => transport.close(),
  };
  const client = await ImapClient.open({ host: "h", port: 993, security: "tls" }, traced);
  await client.login("u", "p");
  trace.length = 0;
  let clock = 0;
  const deps: RunDeps = {
    client,
    mailbox: {
      importExisting: async (cs) => {
        trace.push(`exists ${cs.map((c) => c.key).join(" ")}`);
        mailbox.onExisting?.();
        return cs.map((c) => mailbox.has.has(short(c.message_id)));
      },
      importMessages: async (items) => {
        trace.push(`store ${items.map((i) => `${short(i.index.message_id)} ${where(i.folder)} [${i.flags.join(",")}] ${i.received_at} ${i.r2_key}`).join(" | ")}`);
        if (items.some((i) => mailbox.poison?.includes(short(i.index.message_id)))) throw new Error("string or blob too big");
        return items.map((i) => {
          const answer = mailbox.answers?.[short(i.index.message_id)];
          if (answer) return { status: answer };
          mailbox.has.add(short(i.index.message_id));
          return { status: "stored", id: i.key!, folder_id: 1 };
        });
      },
    },
    putRaw: async (raw) => {
      const id = short(/^Message-ID: (\S+)/im.exec(dec.decode(raw))![1]!);
      trace.push(`put ${id}`);
      if (mailbox.putFails?.includes(id)) throw new Error("R2 is down");
      return `r2/${id}`;
    },
    deleteRaw: async (keys) => void trace.push(`delete ${keys.join(" ")}`),
    quotaBytes: null,
    save: async (s) => {
      summarize(s);
      const folders = (s.folders ?? []).map((f) => `${f.name}:${f.uid_validity}:${f.last_uid}:${f.done}/${f.total}${f.finished ? "!" : ""}`);
      trace.push(`save ${s.job.imported}/${s.job.duplicates}/${s.job.skipped} ${folders.join(" ")}`);
    },
    now: () => clock++,
    deadline: opts.deadline ?? Infinity,
    maxBytes: opts.maxBytes ?? Infinity,
    groupSize: opts.groupSize ?? 2,
    skipNext: opts.skipNext ?? false,
  };
  let result: string;
  try {
    result = await runImport(state, deps);
  } catch (err) {
    result = err instanceof MailboxFull ? "mailbox full" : String(err);
  }
  const out = [...trace];
  await client.logout();
  return { trace: out, result };
}

describe("an import run, step by step", () => {
  it("groups downloads, counts what it need not download, and saves after each group", async () => {
    const inbox = {
      name: "INBOX",
      attributes: [],
      uidValidity: 3,
      messages: [
        message(1, "a1", { flags: ["\\Seen", "\\Answered", "$Junk"] }),
        message(2, "a2"),
        message(3, "a3"),
        message(4, "a4"),
        message(5, "a5"),
        message(6, "a6"),
        message(7, "a7"),
        message(8, "a8", { date: "17-Jul-1996 02:44:25 -0700" }),
      ],
    };
    const account: FakeAccount = {
      username: "u",
      password: "p",
      folders: [
        inbox,
        { name: "Empty", attributes: [], uidValidity: 4, messages: [] },
        { name: "Archive", attributes: [], uidValidity: 9, messages: [message(1, "b1"), message(2, "b2")] },
      ],
    };
    const mailbox: Mailbox = {
      has: new Set(["a2", "a4"]),
      answers: { a6: "duplicate" },
      // a7 is deleted between reading its metadata and downloading it.
      onExisting: () => (inbox.messages = inbox.messages.filter((m) => m.uid !== 7)),
    };
    const { trace, result } = await traceRun(account, newState(), mailbox);
    expect(result).toBe("done");
    expect(trace).toEqual([
      'imap A3 LIST "" "*"',
      'imap A4 STATUS "INBOX" (MESSAGES)',
      'imap A5 STATUS "Archive" (MESSAGES)',
      'imap A6 STATUS "Empty" (MESSAGES)',
      "save 0/0/0 INBOX:null:0:0/8 Archive:null:0:0/2 Empty:null:0:0/0",
      'imap A7 EXAMINE "INBOX"',
      "imap A8 UID SEARCH UID 1:*",
      "imap A9 UID FETCH 1:8 (UID FLAGS INTERNALDATE RFC822.SIZE BODY.PEEK[HEADER.FIELDS (MESSAGE-ID)])",
      "exists imap:u@h:INBOX:3:1 imap:u@h:INBOX:3:2 imap:u@h:INBOX:3:3 imap:u@h:INBOX:3:4 imap:u@h:INBOX:3:5 imap:u@h:INBOX:3:6 imap:u@h:INBOX:3:7 imap:u@h:INBOX:3:8",
      // a2 is already there but waits in the group after a1; a4 starts a group, so it is counted at once.
      "imap A10 UID FETCH 1,3 (UID FLAGS INTERNALDATE RFC822.SIZE BODY.PEEK[])",
      "put a1",
      "put a3",
      "store a1 inbox [\\Seen,\\Answered] 1577836800000 r2/a1 | a3 inbox [] 1577836800000 r2/a3",
      "save 2/1/0 INBOX:3:3:3/8 Archive:null:0:0/2 Empty:null:0:0/0",
      "imap A11 UID FETCH 5:6 (UID FLAGS INTERNALDATE RFC822.SIZE BODY.PEEK[])",
      "put a5",
      "put a6",
      "store a5 inbox [] 1577836800000 r2/a5 | a6 inbox [] 1577836800000 r2/a6",
      // The mailbox had a6 after all, so its new R2 object goes.
      "delete r2/a6",
      "save 3/3/0 INBOX:3:6:6/8 Archive:null:0:0/2 Empty:null:0:0/0",
      "imap A12 UID FETCH 7:8 (UID FLAGS INTERNALDATE RFC822.SIZE BODY.PEEK[])",
      // a7 was deleted on the server, so it is skipped.
      "put a8",
      "store a8 inbox [] 837596665000 r2/a8",
      "save 4/3/1 INBOX:3:8:8/8 Archive:null:0:0/2 Empty:null:0:0/0",
      // Saved after the group, after the window and once the folder is finished.
      "save 4/3/1 INBOX:3:8:8/8 Archive:null:0:0/2 Empty:null:0:0/0",
      "save 4/3/1 INBOX:3:8:8/8! Archive:null:0:0/2 Empty:null:0:0/0",
      'imap A13 EXAMINE "Archive"',
      "imap A14 UID SEARCH UID 1:*",
      "imap A15 UID FETCH 1:2 (UID FLAGS INTERNALDATE RFC822.SIZE BODY.PEEK[HEADER.FIELDS (MESSAGE-ID)])",
      "exists imap:u@h:Archive:9:1 imap:u@h:Archive:9:2",
      "imap A16 UID FETCH 1:2 (UID FLAGS INTERNALDATE RFC822.SIZE BODY.PEEK[])",
      "put b1",
      "put b2",
      "store b1 archive [] 1577836800000 r2/b1 | b2 archive [] 1577836800000 r2/b2",
      "save 6/3/1 INBOX:3:8:8/8! Archive:9:2:2/2 Empty:null:0:0/0",
      "save 6/3/1 INBOX:3:8:8/8! Archive:9:2:2/2 Empty:null:0:0/0",
      "save 6/3/1 INBOX:3:8:8/8! Archive:9:2:2/2! Empty:null:0:0/0",
      // An empty folder is not searched.
      'imap A17 EXAMINE "Empty"',
      "save 6/3/1 INBOX:3:8:8/8! Archive:9:2:2/2! Empty:4:0:0/0!",
    ]);
  });

  it("stops, without passing over the messages, when R2 refuses a write, and imports them on the next run", async () => {
    const account: FakeAccount = {
      username: "u",
      password: "p",
      folders: [{ name: "INBOX", attributes: [], uidValidity: 3, messages: [message(1, "c1"), message(2, "c2"), message(3, "c3")] }],
    };
    const mailbox: Mailbox = { has: new Set(), putFails: ["c2"] };
    const state = newState();
    const first = await traceRun(account, state, mailbox, { groupSize: 3 });
    expect(first.result).toBe("Error: R2 is down");
    // What the group had already written is deleted, and nothing is stored or counted.
    expect(first.trace).toContain("delete r2/c1");
    expect(first.trace.some((t) => t.startsWith("store"))).toBe(false);
    expect(state.job.skipped).toBe(0);
    expect(state.folders![0]!.last_uid).toBe(0);

    mailbox.putFails = [];
    const second = await traceRun(account, state, mailbox, { groupSize: 3 });
    expect(second.result).toBe("done");
    expect(state.job.imported).toBe(3);
    expect(state.job.skipped).toBe(0);
  });

  it("puts each Gmail message in the folder its labels choose, skipping the one that stopped earlier runs", async () => {
    const account: FakeAccount = {
      username: "u",
      password: "p",
      gmail: true,
      folders: [
        { name: "INBOX", attributes: [], uidValidity: 1, messages: [] },
        {
          name: "[Gmail]/All Mail",
          attributes: ["\\All"],
          uidValidity: 11,
          messages: [
            message(4, "g0", { gmailId: "900", labels: ["\\Inbox"] }),
            message(5, "g1", { gmailId: "901", labels: ["\\Draft"] }),
            message(6, "g2", { gmailId: "902", labels: ["\\Draft"], flags: ["\\Draft", "\\Seen"] }),
            message(7, "g3", { gmailId: "903", labels: ["Caf&AOk-", "\\Important"] }),
            message(9, "g4", { gmailId: "904", labels: ["\\Sent", "\\Inbox"], flags: ["\\Seen"] }),
          ],
        },
      ],
    };
    const { trace, result } = await traceRun(account, newState(), { has: new Set() }, { groupSize: 25, skipNext: true });
    expect(result).toBe("done");
    expect(trace).toEqual([
      'imap A3 LIST "" "*"',
      'imap A4 STATUS "[Gmail]/All Mail" (MESSAGES)',
      "save 0/0/0 [Gmail]/All Mail:null:0:0/5",
      'imap A5 EXAMINE "[Gmail]/All Mail"',
      "imap A6 UID SEARCH UID 1:*",
      "imap A7 UID FETCH 4:7,9 (UID FLAGS INTERNALDATE RFC822.SIZE X-GM-MSGID X-GM-LABELS BODY.PEEK[HEADER.FIELDS (MESSAGE-ID)])",
      "exists gm:u@h:900 gm:u@h:901 gm:u@h:902 gm:u@h:903 gm:u@h:904",
      // g0 is the message to skip, so it is never downloaded, and the position past it is saved at once.
      "save 0/0/1 [Gmail]/All Mail:11:4:1/5",
      // A draft gets the draft flag once.
      "imap A8 UID FETCH 5:7,9 (UID FLAGS INTERNALDATE RFC822.SIZE X-GM-MSGID X-GM-LABELS BODY.PEEK[])",
      "put g1",
      "put g2",
      "put g3",
      "put g4",
      "store g1 drafts [\\Draft] 1577836800000 r2/g1 | g2 drafts [\\Draft,\\Seen] 1577836800000 r2/g2 | g3 Café [] 1577836800000 r2/g3 | g4 sent [\\Seen] 1577836800000 r2/g4",
      "save 4/0/1 [Gmail]/All Mail:11:9:5/5",
      "save 4/0/1 [Gmail]/All Mail:11:9:5/5",
      "save 4/0/1 [Gmail]/All Mail:11:9:5/5!",
    ]);
  });

  it("stops when its bytes or time run out, continues where it stopped, and starts over a renumbered folder", async () => {
    const inbox = { name: "INBOX", attributes: [], uidValidity: 3, messages: [1, 2, 3, 4, 5].map((k) => message(k * 10, `c${k}`)) };
    const account: FakeAccount = { username: "u", password: "p", folders: [inbox, { name: "Later", attributes: [], uidValidity: 4, messages: [message(1, "d1")] }] };
    const state = newState();
    const mailbox: Mailbox = { has: new Set() };
    const byBytes = await traceRun(account, state, mailbox, { maxBytes: 1 });
    expect(byBytes.result).toBe("more");
    expect(byBytes.trace).toEqual([
      'imap A3 LIST "" "*"',
      'imap A4 STATUS "INBOX" (MESSAGES)',
      'imap A5 STATUS "Later" (MESSAGES)',
      "save 0/0/0 INBOX:null:0:0/5 Later:null:0:0/1",
      'imap A6 EXAMINE "INBOX"',
      "imap A7 UID SEARCH UID 1:*",
      "imap A8 UID FETCH 10,20,30,40,50 (UID FLAGS INTERNALDATE RFC822.SIZE BODY.PEEK[HEADER.FIELDS (MESSAGE-ID)])",
      "exists imap:u@h:INBOX:3:10 imap:u@h:INBOX:3:20 imap:u@h:INBOX:3:30 imap:u@h:INBOX:3:40 imap:u@h:INBOX:3:50",
      "imap A9 UID FETCH 10,20 (UID FLAGS INTERNALDATE RFC822.SIZE BODY.PEEK[])",
      "put c1",
      "put c2",
      "store c1 inbox [] 1577836800000 r2/c1 | c2 inbox [] 1577836800000 r2/c2",
      // Over its byte budget after one group.
      "save 2/0/0 INBOX:3:20:2/5 Later:null:0:0/1",
    ]);
    // The server renumbers the folder before the next run.
    inbox.uidValidity = 30;
    const renumbered = await traceRun(account, state, mailbox, { deadline: 2 });
    expect(renumbered.result).toBe("more");
    expect(renumbered.trace).toEqual([
      'imap A3 EXAMINE "INBOX"',
      "imap A4 UID SEARCH UID 1:*",
      "imap A5 UID FETCH 10,20,30,40,50 (UID FLAGS INTERNALDATE RFC822.SIZE BODY.PEEK[HEADER.FIELDS (MESSAGE-ID)])",
      // Searched from the start again. c1 and c2 are counted as there already, and time runs out before the next group.
      "exists imap:u@h:INBOX:30:10 imap:u@h:INBOX:30:20 imap:u@h:INBOX:30:30 imap:u@h:INBOX:30:40 imap:u@h:INBOX:30:50",
    ]);
    const byTime = await traceRun(account, state, mailbox, { deadline: 4 });
    expect(byTime.result).toBe("more");
    expect(byTime.trace).toEqual([
      'imap A3 EXAMINE "INBOX"',
      "imap A4 UID SEARCH UID 21:*",
      "imap A5 UID FETCH 30,40,50 (UID FLAGS INTERNALDATE RFC822.SIZE BODY.PEEK[HEADER.FIELDS (MESSAGE-ID)])",
      "exists imap:u@h:INBOX:30:30 imap:u@h:INBOX:30:40 imap:u@h:INBOX:30:50",
      "imap A6 UID FETCH 30,40 (UID FLAGS INTERNALDATE RFC822.SIZE BODY.PEEK[])",
      "put c3",
      "put c4",
      "store c3 inbox [] 1577836800000 r2/c3 | c4 inbox [] 1577836800000 r2/c4",
      "save 4/2/0 INBOX:30:40:4/5 Later:null:0:0/1",
      "imap A7 UID FETCH 50 (UID FLAGS INTERNALDATE RFC822.SIZE BODY.PEEK[])",
      "put c5",
      "store c5 inbox [] 1577836800000 r2/c5",
      "save 5/2/0 INBOX:30:50:5/5 Later:null:0:0/1",
      "save 5/2/0 INBOX:30:50:5/5 Later:null:0:0/1",
      "save 5/2/0 INBOX:30:50:5/5! Later:null:0:0/1",
    ]);
    const rest = await traceRun(account, state, mailbox);
    expect(rest.result).toBe("done");
    expect(rest.trace).toEqual([
      'imap A3 EXAMINE "Later"',
      "imap A4 UID SEARCH UID 1:*",
      "imap A5 UID FETCH 1 (UID FLAGS INTERNALDATE RFC822.SIZE BODY.PEEK[HEADER.FIELDS (MESSAGE-ID)])",
      "exists imap:u@h:Later:4:1",
      "imap A6 UID FETCH 1 (UID FLAGS INTERNALDATE RFC822.SIZE BODY.PEEK[])",
      "put d1",
      "store d1 Later [] 1577836800000 r2/d1",
      "save 6/2/0 INBOX:30:50:5/5! Later:4:1:1/1",
      "save 6/2/0 INBOX:30:50:5/5! Later:4:1:1/1",
      "save 6/2/0 INBOX:30:50:5/5! Later:4:1:1/1!",
    ]);
  });

  it("stores a failed group's messages one at a time, and stops at a message that does not fit", async () => {
    const account: FakeAccount = {
      username: "u",
      password: "p",
      folders: [{ name: "INBOX", attributes: [], uidValidity: 3, messages: [1, 2, 3, 4, 5, 6].map((k) => message(k, `e${k}`)) }],
    };
    const state = newState();
    const mailbox: Mailbox = { has: new Set(), poison: ["e2"], answers: { e5: "full" } };
    const { trace, result } = await traceRun(account, state, mailbox, { groupSize: 3 });
    expect(result).toBe("mailbox full");
    expect(trace).toEqual([
      'imap A3 LIST "" "*"',
      'imap A4 STATUS "INBOX" (MESSAGES)',
      "save 0/0/0 INBOX:null:0:0/6",
      'imap A5 EXAMINE "INBOX"',
      "imap A6 UID SEARCH UID 1:*",
      "imap A7 UID FETCH 1:6 (UID FLAGS INTERNALDATE RFC822.SIZE BODY.PEEK[HEADER.FIELDS (MESSAGE-ID)])",
      "exists imap:u@h:INBOX:3:1 imap:u@h:INBOX:3:2 imap:u@h:INBOX:3:3 imap:u@h:INBOX:3:4 imap:u@h:INBOX:3:5 imap:u@h:INBOX:3:6",
      "imap A8 UID FETCH 1:3 (UID FLAGS INTERNALDATE RFC822.SIZE BODY.PEEK[])",
      "put e1",
      "put e2",
      "put e3",
      "store e1 inbox [] 1577836800000 r2/e1 | e2 inbox [] 1577836800000 r2/e2 | e3 inbox [] 1577836800000 r2/e3",
      // The group failed, so each message is stored alone; e2 fails alone too, while the mailbox still answers.
      "store e1 inbox [] 1577836800000 r2/e1",
      "store e2 inbox [] 1577836800000 r2/e2",
      "exists ",
      "store e3 inbox [] 1577836800000 r2/e3",
      "delete r2/e2",
      "save 2/0/1 INBOX:3:3:3/6",
      "imap A9 UID FETCH 4:6 (UID FLAGS INTERNALDATE RFC822.SIZE BODY.PEEK[])",
      "put e4",
      "put e5",
      "put e6",
      "store e4 inbox [] 1577836800000 r2/e4 | e5 inbox [] 1577836800000 r2/e5 | e6 inbox [] 1577836800000 r2/e6",
      "delete r2/e5",
      // Counted up to e5, which did not fit; e6 waits for more room.
      "save 3/0/1 INBOX:3:4:4/6",
    ]);
  });
});

describe("what must not stop an import for good", () => {
  it("saves its place as it skips the message that stopped earlier runs, so the next one stopping a run does not undo the skip", async () => {
    const account: FakeAccount = {
      username: "u",
      password: "p",
      folders: [{ name: "INBOX", attributes: [], uidValidity: 3, messages: [message(1, "k1"), message(2, "k2"), message(3, "k3")] }],
    };
    const state = newState();
    state.crashes = 3;
    // k1 stopped three runs. This run skips it, and k2 then ends it too (R2 failing stands in for a stopped isolate).
    const first = await traceRun(account, state, { has: new Set(), putFails: ["k2"] }, { groupSize: 1, skipNext: true });
    expect(first.result).toBe("Error: R2 is down");
    expect(first.trace).toContain("save 0/0/1 INBOX:3:1:1/3");
    expect(state.folders![0]!.last_uid).toBe(1);
    // k2 gets tries of its own before it is skipped in turn.
    expect(state.crashes).toBe(0);
    // The run after three more of those skips k2, not k1 again, and finishes.
    const second = await traceRun(account, state, { has: new Set() }, { groupSize: 1, skipNext: true });
    expect(second.result).toBe("done");
    expect(second.trace.some((t) => t.startsWith("put k1") || t.startsWith("put k2"))).toBe(false);
    expect(state.job).toMatchObject({ imported: 1, skipped: 2 });
  });

  it("does not take a message too large for the one that stopped earlier runs", async () => {
    const account: FakeAccount = {
      username: "u",
      password: "p",
      folders: [
        { name: "INBOX", attributes: [], uidValidity: 3, messages: [{ uid: 1, raw: rawMessage({ id: "huge", body: "x".repeat(26 * 1024 * 1024) }) }, message(2, "m2"), message(3, "m3")] },
      ],
    };
    const state = newState();
    const { trace, result } = await traceRun(account, state, { has: new Set() }, { groupSize: 1, skipNext: true });
    expect(result).toBe("done");
    // Neither the large message nor m2, the one earlier runs stopped at, is downloaded.
    expect(trace.filter((t) => t.startsWith("put"))).toEqual(["put m3"]);
    expect(state.job).toMatchObject({ imported: 1, skipped: 2 });
  });

  it("leaves out a folder the server will not open, says so beside it, and imports the rest", async () => {
    const account: FakeAccount = {
      username: "u",
      password: "p",
      folders: [
        { name: "INBOX", attributes: [], uidValidity: 3, messages: [message(1, "n1")] },
        { name: "Shared", attributes: [], uidValidity: 4, messages: [message(1, "n2")], refuse: "Permission denied" },
        { name: "Work", attributes: [], uidValidity: 5, messages: [message(1, "n3")] },
      ],
    };
    const state = newState();
    const { trace, result } = await traceRun(account, state, { has: new Set() });
    expect(result).toBe("done");
    expect(trace.filter((t) => t.startsWith("put"))).toEqual(["put n1", "put n3"]);
    expect(state.job.folders).toEqual([
      { source: "INBOX", target: "Inbox", total: 1, done: 1 },
      { source: "Shared", target: "Shared", total: 0, done: 0, error: "EXAMINE failed: Permission denied" },
      { source: "Work", target: "Work", total: 1, done: 1 },
    ]);
    expect(state.job).toMatchObject({ imported: 2, total: 2 });
  });

  it("still stops for a limit or a refused sign-in on one folder, which are about the whole account", async () => {
    for (const [refuse, kind] of [["[LIMIT] Too many folders open", "limit"], ["[AUTHENTICATIONFAILED] Session expired", "auth"]] as const) {
      const account: FakeAccount = {
        username: "u",
        password: "p",
        // Counted without trouble, so that opening it is what fails.
        folders: [{ name: "INBOX", attributes: [], uidValidity: 3, messages: [] }, { name: "Odd", attributes: [], uidValidity: 4, messages: [] }],
      };
      const state = newState();
      expect((await traceRun(account, state, { has: new Set() })).result).toBe("done");
      state.folders![1]!.finished = false;
      account.folders[1]!.refuse = refuse;
      const { result } = await traceRun(account, state, { has: new Set() });
      expect(result).toContain(kind === "limit" ? "[LIMIT]" : "[AUTHENTICATIONFAILED]");
      expect(state.folders![1]!.error).toBeUndefined();
    }
  });
});

describe("a window's FETCH answers", () => {
  const answer = (uid: number, extra: Partial<FetchedMessage> = {}): FetchedMessage => ({
    uid,
    flags: [],
    internal_date: null,
    size: null,
    gmail_message_id: null,
    gmail_labels: null,
    message_id: null,
    raw: null,
    ...extra,
  });

  it("keeps only the UIDs asked about, so a flag change on new mail cannot move the position past the rest", () => {
    const got = windowAnswers(
      [
        answer(2002, { size: 10, message_id: "<a@x>" }),
        // Unsolicited (RFC 3501, 7.4.2): a message read elsewhere while the import runs.
        answer(30005, { flags: ["\\Seen"] }),
        answer(2001, { size: 5 }),
        answer(2002, { flags: ["\\Seen"] }),
      ],
      [2001, 2002, 2003],
    );
    expect(got.map((m) => [m.uid, m.size])).toEqual([
      [2001, 5],
      [2002, 10],
    ]);
  });
});
