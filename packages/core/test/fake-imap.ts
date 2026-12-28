// A fake IMAP server for import tests, behind the client's Transport
// interface. It plays either Gmail (X-GM-EXT-1, All Mail with labels) or an
// ordinary server, and answers just the commands an import sends.

import type { Transport } from "../src/import/imap";

export interface FakeMessage {
  uid: number;
  raw: string;
  flags?: string[];
  /** INTERNALDATE, such as `02-Mar-2021 10:00:00 +0000`. */
  date?: string;
  gmailId?: string;
  labels?: string[];
}

interface FakeFolder {
  name: string;
  attributes: string[];
  uidValidity: number;
  messages: FakeMessage[];
  /** Answer EXAMINE and STATUS of this folder with `NO` and this text, as for a shared folder the account may not read. */
  refuse?: string;
}

export interface FakeAccount {
  username: string;
  password: string;
  gmail?: boolean;
  delimiter?: string;
  folders: FakeFolder[];
  /** Answer every UID FETCH of bodies with this error instead, such as Gmail's download limit. */
  failBodiesWith?: string;
  /** How many UID FETCHes of bodies each connection answers before `failBodiesWith` applies. Default 0. */
  failBodiesAfter?: number;
}

const enc = new TextEncoder();
const dec = new TextDecoder();

function parseSet(set: string): (uid: number) => boolean {
  const ranges = set.split(",").map((part) => {
    const [a, b] = part.split(":");
    const lo = a === "*" ? Infinity : Number(a);
    const hi = b === undefined ? lo : b === "*" ? Infinity : Number(b);
    return [Math.min(lo, hi), Math.max(lo, hi)] as const;
  });
  return (uid) => ranges.some(([lo, hi]) => uid >= lo && uid <= hi);
}

function quote(s: string): string {
  return `"${s.replace(/["\\]/g, "\\$&")}"`;
}

/** Arguments of a command line: quoted strings and atoms. */
function args(line: string): string[] {
  const out: string[] = [];
  const re = /"((?:[^"\\]|\\.)*)"|(\([^)]*\))|(\S+)/g;
  for (const m of line.matchAll(re)) out.push(m[1] !== undefined ? m[1].replace(/\\(.)/g, "$1") : (m[2] ?? m[3])!);
  return out;
}

/** Gmail's FETCH items: the message's ID and its labels, with system labels such as \Inbox unquoted. */
function gmailItems(m: FakeMessage): string {
  return ` X-GM-MSGID ${m.gmailId ?? m.uid} X-GM-LABELS (${(m.labels ?? []).map((l) => (l.startsWith("\\") ? l : quote(l))).join(" ")})`;
}

/** BODY[HEADER.FIELDS (MESSAGE-ID)]: the Message-ID line, or an empty header. */
function messageIdHeader(raw: string): Uint8Array {
  const id = /^Message-ID:.*$/im.exec(raw)?.[0] ?? "";
  return enc.encode(id ? `${id}\r\n\r\n` : "\r\n");
}

/** One message's FETCH response, the `seq`th in its folder: its UID, flags, date and size, Gmail's items, and the parts asked for. */
function fetchResponse(account: FakeAccount, m: FakeMessage, seq: number, items: string, wantsBody: boolean): (string | Uint8Array)[] {
  const raw = enc.encode(m.raw);
  let head = `* ${seq} FETCH (UID ${m.uid} FLAGS (${(m.flags ?? []).join(" ")}) INTERNALDATE ${quote(m.date ?? "01-Jan-2020 00:00:00 +0000")} RFC822.SIZE ${raw.length}`;
  if (account.gmail) head += gmailItems(m);
  const parts: (string | Uint8Array)[] = [];
  if (items.includes("HEADER.FIELDS")) {
    const header = messageIdHeader(m.raw);
    parts.push(`${head} BODY[HEADER.FIELDS (MESSAGE-ID)] {${header.length}}\r\n`, header);
    head = "";
  }
  if (wantsBody) {
    parts.push(`${head} BODY[] {${raw.length}}\r\n`, raw);
    head = "";
  }
  parts.push(`${head})\r\n`);
  return parts;
}

/** A command as the server reads it: its tag and arguments, and how to say it completed. */
interface Command {
  tag: string;
  args: string[];
  ok: (text?: string) => void;
}

export function fakeImapServer(account: FakeAccount): { transport: Transport; commands: string[] } {
  const pending: Uint8Array[] = [];
  let wake: (() => void) | null = null;
  let closed = false;
  let authed = false;
  let selected: FakeFolder | null = null;
  let bodyFetches = 0;
  let input = "";
  const commands: string[] = [];
  const delimiter = account.delimiter ?? "/";

  const send = (...parts: (string | Uint8Array)[]) => {
    for (const p of parts) pending.push(typeof p === "string" ? enc.encode(p) : p);
    wake?.();
  };
  const capabilities = () =>
    `IMAP4rev1 AUTH=PLAIN SASL-IR UIDPLUS${authed && account.gmail ? " X-GM-EXT-1" : ""}`;

  send(`* OK [CAPABILITY ${capabilities()}] Fake IMAP ready\r\n`);

  const uidSearch = (folder: FakeFolder, c: Command) => {
    const match = parseSet(c.args[2]!);
    let uids = folder.messages.map((m) => m.uid).filter(match);
    // n:* matches the last message even when every UID is below n.
    if (uids.length === 0 && folder.messages.length) uids = [folder.messages[folder.messages.length - 1]!.uid];
    send(`* SEARCH${uids.map((u) => ` ${u}`).join("")}\r\n`);
    c.ok();
  };

  const uidFetch = (folder: FakeFolder, c: Command) => {
    const match = parseSet(c.args[1]!);
    const items = c.args.slice(2).join(" ");
    const wantsBody = items.includes("BODY.PEEK[]");
    if (wantsBody && account.failBodiesWith && bodyFetches++ >= (account.failBodiesAfter ?? 0)) {
      return send(`${c.tag} NO ${account.failBodiesWith}\r\n`);
    }
    folder.messages.forEach((m, k) => {
      if (match(m.uid)) send(...fetchResponse(account, m, k + 1, items, wantsBody));
    });
    c.ok();
  };

  /** What each command does, by its name in capitals. */
  const handlers = new Map<string, (c: Command) => void>([
    [
      "CAPABILITY",
      (c) => {
        send(`* CAPABILITY ${capabilities()}\r\n`);
        c.ok();
      },
    ],
    [
      "AUTHENTICATE",
      (c) => {
        const [, user, pass] = atob(c.args[1] ?? "").split("\u0000");
        if (user !== account.username || pass !== account.password) {
          return send(`${c.tag} NO [AUTHENTICATIONFAILED] Invalid credentials (Failure)\r\n`);
        }
        authed = true;
        c.ok(`${user} authenticated (Success)`);
      },
    ],
    [
      "LIST",
      (c) => {
        for (const f of account.folders) {
          send(`* LIST (${f.attributes.join(" ")}) ${quote(delimiter)} ${quote(f.name)}\r\n`);
        }
        c.ok();
      },
    ],
    [
      "STATUS",
      (c) => {
        const f = account.folders.find((x) => x.name === c.args[0]);
        if (!f) return send(`${c.tag} NO No such folder\r\n`);
        if (f.refuse) return send(`${c.tag} NO ${f.refuse}\r\n`);
        send(`* STATUS ${quote(f.name)} (MESSAGES ${f.messages.length})\r\n`);
        c.ok();
      },
    ],
    [
      "EXAMINE",
      (c) => {
        selected = account.folders.find((x) => x.name === c.args[0]) ?? null;
        if (!selected) return send(`${c.tag} NO No such folder\r\n`);
        if (selected.refuse) {
          const text = selected.refuse;
          selected = null;
          return send(`${c.tag} NO ${text}\r\n`);
        }
        const next = Math.max(0, ...selected.messages.map((m) => m.uid)) + 1;
        send(
          `* ${selected.messages.length} EXISTS\r\n`,
          `* OK [UIDVALIDITY ${selected.uidValidity}] UIDs valid\r\n`,
          `* OK [UIDNEXT ${next}] Predicted next UID\r\n`,
        );
        c.ok("[READ-ONLY] EXAMINE completed");
      },
    ],
    [
      "UID",
      (c) => {
        if (!selected) return send(`${c.tag} BAD No folder selected\r\n`);
        const sub = c.args[0]!.toUpperCase();
        if (sub === "SEARCH") return uidSearch(selected, c);
        if (sub === "FETCH") return uidFetch(selected, c);
        send(`${c.tag} BAD Unknown UID command\r\n`);
      },
    ],
    [
      "LOGOUT",
      (c) => {
        send(`* BYE Logging out\r\n`);
        c.ok();
        closed = true;
      },
    ],
  ]);

  const handle = (line: string) => {
    commands.push(line);
    const space = line.indexOf(" ");
    const tag = line.slice(0, space);
    const rest = line.slice(space + 1);
    const [command, ...a] = args(rest);
    const cmd = command!.toUpperCase();
    const ok = (text = `${cmd} completed`) => send(`${tag} OK ${text}\r\n`);
    const handler = handlers.get(cmd);
    if (handler) handler({ tag, args: a, ok });
    else send(`${tag} BAD Unknown command\r\n`);
  };

  const transport: Transport = {
    async read() {
      while (pending.length === 0) {
        if (closed) return null;
        await new Promise<void>((resolve) => (wake = resolve));
        wake = null;
      }
      return pending.shift()!;
    },
    async write(bytes) {
      input += dec.decode(bytes);
      let end: number;
      while ((end = input.indexOf("\r\n")) >= 0) {
        const line = input.slice(0, end);
        input = input.slice(end + 2);
        handle(line);
      }
    },
    async close() {
      closed = true;
      wake?.();
    },
  };
  return { transport, commands };
}

/** A small message with CRLF line ends. */
export function rawMessage(opts: { id: string; from?: string; to?: string; subject?: string; body?: string; date?: string }): string {
  return [
    `From: ${opts.from ?? "Old Friend <friend@old.test>"}`,
    `To: ${opts.to ?? "me@gmail.test"}`,
    `Subject: ${opts.subject ?? `About ${opts.id}`}`,
    `Message-ID: <${opts.id}@old.test>`,
    `Date: ${opts.date ?? "Tue, 02 Mar 2021 10:00:00 +0000"}`,
    "",
    opts.body ?? `Body of ${opts.id}.`,
    "",
  ].join("\r\n");
}
