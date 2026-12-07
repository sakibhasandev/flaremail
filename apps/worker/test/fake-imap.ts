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

export interface FakeFolder {
  name: string;
  attributes: string[];
  uidValidity: number;
  messages: FakeMessage[];
}

export interface FakeAccount {
  username: string;
  password: string;
  gmail?: boolean;
  delimiter?: string;
  folders: FakeFolder[];
  /** Answer every UID FETCH of bodies with this error instead, such as Gmail's download limit. */
  failBodiesWith?: string;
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

export function fakeImapServer(account: FakeAccount): { transport: Transport; commands: string[] } {
  const pending: Uint8Array[] = [];
  let wake: (() => void) | null = null;
  let closed = false;
  let authed = false;
  let selected: FakeFolder | null = null;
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

  const handle = (line: string) => {
    commands.push(line);
    const space = line.indexOf(" ");
    const tag = line.slice(0, space);
    const rest = line.slice(space + 1);
    const [command, ...a] = args(rest);
    const cmd = command!.toUpperCase();
    const ok = (text = `${cmd} completed`) => send(`${tag} OK ${text}\r\n`);
    switch (cmd) {
      case "CAPABILITY":
        send(`* CAPABILITY ${capabilities()}\r\n`);
        return ok();
      case "AUTHENTICATE": {
        const [, user, pass] = atob(a[1] ?? "").split("\u0000");
        if (user !== account.username || pass !== account.password) {
          return send(`${tag} NO [AUTHENTICATIONFAILED] Invalid credentials (Failure)\r\n`);
        }
        authed = true;
        return ok(`${user} authenticated (Success)`);
      }
      case "LIST":
        for (const f of account.folders) {
          send(`* LIST (${f.attributes.join(" ")}) ${quote(delimiter)} ${quote(f.name)}\r\n`);
        }
        return ok();
      case "STATUS": {
        const f = account.folders.find((x) => x.name === a[0]);
        if (!f) return send(`${tag} NO No such folder\r\n`);
        send(`* STATUS ${quote(f.name)} (MESSAGES ${f.messages.length})\r\n`);
        return ok();
      }
      case "EXAMINE": {
        selected = account.folders.find((x) => x.name === a[0]) ?? null;
        if (!selected) return send(`${tag} NO No such folder\r\n`);
        const next = Math.max(0, ...selected.messages.map((m) => m.uid)) + 1;
        send(
          `* ${selected.messages.length} EXISTS\r\n`,
          `* OK [UIDVALIDITY ${selected.uidValidity}] UIDs valid\r\n`,
          `* OK [UIDNEXT ${next}] Predicted next UID\r\n`,
        );
        return ok("[READ-ONLY] EXAMINE completed");
      }
      case "UID": {
        if (!selected) return send(`${tag} BAD No folder selected\r\n`);
        const sub = a[0]!.toUpperCase();
        if (sub === "SEARCH") {
          const match = parseSet(a[2]!);
          let uids = selected.messages.map((m) => m.uid).filter(match);
          // n:* matches the last message even when every UID is below n.
          if (uids.length === 0 && selected.messages.length) uids = [selected.messages[selected.messages.length - 1]!.uid];
          send(`* SEARCH${uids.map((u) => ` ${u}`).join("")}\r\n`);
          return ok();
        }
        if (sub === "FETCH") {
          const match = parseSet(a[1]!);
          const items = a.slice(2).join(" ");
          const wantsBody = items.includes("BODY.PEEK[]");
          if (wantsBody && account.failBodiesWith) return send(`${tag} NO ${account.failBodiesWith}\r\n`);
          selected.messages.forEach((m, k) => {
            if (!match(m.uid)) return;
            const raw = enc.encode(m.raw);
            let head = `* ${k + 1} FETCH (UID ${m.uid} FLAGS (${(m.flags ?? []).join(" ")}) INTERNALDATE ${quote(m.date ?? "01-Jan-2020 00:00:00 +0000")} RFC822.SIZE ${raw.length}`;
            if (account.gmail) {
              head += ` X-GM-MSGID ${m.gmailId ?? m.uid} X-GM-LABELS (${(m.labels ?? []).map((l) => (l.startsWith("\\") ? l : quote(l))).join(" ")})`;
            }
            const parts: (string | Uint8Array)[] = [];
            if (items.includes("HEADER.FIELDS")) {
              const id = /^Message-ID:.*$/im.exec(m.raw)?.[0] ?? "";
              const header = enc.encode(id ? `${id}\r\n\r\n` : "\r\n");
              parts.push(`${head} BODY[HEADER.FIELDS (MESSAGE-ID)] {${header.length}}\r\n`, header);
              head = "";
            }
            if (wantsBody) {
              parts.push(`${head} BODY[] {${raw.length}}\r\n`, raw);
              head = "";
            }
            parts.push(`${head})\r\n`);
            send(...parts);
          });
          return ok();
        }
        return send(`${tag} BAD Unknown UID command\r\n`);
      }
      case "LOGOUT":
        send(`* BYE Logging out\r\n`);
        ok();
        closed = true;
        return;
      default:
        return send(`${tag} BAD Unknown command\r\n`);
    }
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
