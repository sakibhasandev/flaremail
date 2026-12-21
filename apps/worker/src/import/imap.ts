// A small IMAP client for imports: sign in, list folders, read messages.
// It runs in the Worker over Cloudflare's outbound TCP sockets and does only
// what an import needs (RFC 3501, plus SPECIAL-USE folder attributes and
// Gmail's X-GM-EXT-1). Everything it opens is read with EXAMINE and
// BODY.PEEK, so the import never changes the account it reads from.

import { connect } from "cloudflare:sockets";

/** A byte stream to an IMAP server. Tests pass a fake one. */
export interface Transport {
  /** The next bytes from the server, or null when it has closed the connection. */
  read(): Promise<Uint8Array | null>;
  write(bytes: Uint8Array): Promise<void>;
  /** Upgrades the connection to TLS, for STARTTLS. */
  startTls?(): Transport;
  close(): Promise<void>;
}

export interface ServerAddress {
  host: string;
  port: number;
  security: "tls" | "starttls";
}

/** Opens a TCP connection with Cloudflare's socket API. */
export function socketTransport(server: ServerAddress): Transport {
  const wrap = (socket: ReturnType<typeof connect>): Transport => {
    const reader = socket.readable.getReader();
    const writer = socket.writable.getWriter();
    return {
      async read() {
        const { value, done } = await reader.read();
        return done ? null : (value as Uint8Array);
      },
      write: (bytes) => writer.write(bytes),
      startTls() {
        reader.releaseLock();
        writer.releaseLock();
        // The certificate is checked against the hostname given to connect().
        return wrap(socket.startTls());
      },
      async close() {
        try {
          await socket.close();
        } catch {
          // Already closed.
        }
      },
    };
  };
  return wrap(
    connect(
      { hostname: server.host, port: server.port },
      { secureTransport: server.security === "tls" ? "on" : "starttls", allowHalfOpen: false },
    ),
  );
}

// ---------------------------------------------------------------- errors

type ImapErrorKind = "auth" | "connection" | "limit" | "protocol";

export class ImapError extends Error {
  constructor(
    readonly kind: ImapErrorKind,
    message: string,
  ) {
    super(message);
    this.name = "ImapError";
  }
}

/** Response codes and texts that mean the provider is limiting this account for now. */
const LIMIT_TEXT = /\[(OVERQUOTA|LIMIT|THROTTLED|UNAVAILABLE)\]|bandwidth|too many (simultaneous )?connections|exceeded|try again later/i;

// ---------------------------------------------------------------- values

/** A parsed IMAP value: atom or string, literal bytes, NIL, or a parenthesized list. */
type ImapValue = string | Uint8Array | null | ImapValue[];

/** One server response line, with any literals it carried. */
interface ImapResponse {
  /** `*` for untagged, `+` for a continuation, or a command tag. */
  tag: string;
  /** The text after the tag, with each literal's `{n}` marker left in place. */
  text: string;
  /** The response as text segments and literals, in order. */
  parts: (string | Uint8Array)[];
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function concat(chunks: Uint8Array[], total?: number): Uint8Array {
  const size = total ?? chunks.reduce((n, c) => n + c.length, 0);
  const out = new Uint8Array(size);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}

/** Characters that end an atom outside brackets: a space, a parenthesis or a literal's marker. */
const ATOM_END = new Set([" ", "(", ")", "\u0000"]);

/**
 * Tokenizes a response from `start` on. Literals are taken from `parts`:
 * a text segment that ends in `{n}` is followed by the literal's bytes.
 */
export function parseValues(parts: (string | Uint8Array)[], start = 0): ImapValue[] {
  // Flatten into one string, with each literal replaced by a marker character.
  const literals: Uint8Array[] = [];
  let text = "";
  for (const p of parts) {
    if (typeof p === "string") {
      text += p;
    } else {
      text = text.replace(/\{\d+\+?\}$/, "");
      text += "\u0000";
      literals.push(p);
    }
  }
  let i = start;
  let literal = 0;
  const skipSpaces = () => {
    while (text[i] === " ") i++;
  };
  const readList = (close: string): ImapValue[] => {
    const out: ImapValue[] = [];
    for (;;) {
      skipSpaces();
      if (i >= text.length) return out;
      if (text[i] === close) {
        i++;
        return out;
      }
      out.push(readValue());
    }
  };
  const readValue = (): ImapValue => {
    const ch = text[i];
    if (ch === "(") {
      i++;
      return readList(")");
    }
    if (ch === "\u0000") {
      i++;
      return literals[literal++] ?? new Uint8Array();
    }
    return ch === '"' ? readQuoted() : readAtom();
  };
  /** A quoted string, with its backslash escapes undone. */
  const readQuoted = (): string => {
    i++;
    let s = "";
    while (i < text.length && text[i] !== '"') {
      if (text[i] === "\\" && i + 1 < text.length) i++;
      s += text[i++];
    }
    i++;
    return s;
  };
  /** An atom, or NIL. Brackets may hold spaces and parentheses, as in BODY[HEADER.FIELDS (A B)]. */
  const readAtom = (): string | null => {
    let s = "";
    let depth = 0;
    while (i < text.length) {
      const c = text[i]!;
      if (c === "[") depth++;
      else if (c === "]") depth--;
      else if (depth <= 0 && ATOM_END.has(c)) break;
      s += c;
      i++;
    }
    if (s === "") {
      // A stray character; skip it so parsing always moves forward.
      i++;
      return "";
    }
    return s.toUpperCase() === "NIL" ? null : s;
  };
  return readList("\uffff");
}

function asString(v: ImapValue | undefined): string | null {
  if (typeof v === "string") return v;
  if (v instanceof Uint8Array) return decoder.decode(v);
  return null;
}

function asList(v: ImapValue | undefined): ImapValue[] {
  return Array.isArray(v) ? v : [];
}

/** Quotes a string for a command, or returns null when it needs a literal. */
function quoted(s: string): string | null {
  if (/[\r\n\u0080-\uffff\u0000]/.test(s)) return null;
  return `"${s.replace(/["\\]/g, "\\$&")}"`;
}

/** A command argument: sent as it is, or as a literal. */
type CommandArg = string | { literal: string | Uint8Array };

/**
 * Splits a command into the lines and literals to send, in order. Each line
 * but the last ends in the `{n}` marker of the literal after it, `{n+}` when
 * the server takes literals without waiting (LITERAL+).
 */
function commandSegments(tag: string, args: CommandArg[], literalPlus: boolean): (string | Uint8Array)[] {
  const segments: (string | Uint8Array)[] = [];
  let line = tag;
  for (const arg of args) {
    if (typeof arg === "string") {
      line += ` ${arg}`;
      continue;
    }
    const bytes = typeof arg.literal === "string" ? encoder.encode(arg.literal) : arg.literal;
    line += ` {${bytes.length}${literalPlus ? "+" : ""}}`;
    segments.push(line, bytes);
    line = "";
  }
  segments.push(line);
  return segments;
}

// ---------------------------------------------------------------- folder names

/** Decodes an IMAP folder name from modified UTF-7 (RFC 3501, section 5.1.3). */
export function decodeFolderName(name: string): string {
  return name.replace(/&([^-]*)-/g, (_, b64: string) => {
    if (b64 === "") return "&";
    const bin = atob(b64.replace(/,/g, "/").padEnd(Math.ceil(b64.length / 4) * 4, "="));
    let out = "";
    for (let k = 0; k + 1 < bin.length; k += 2) out += String.fromCharCode((bin.charCodeAt(k) << 8) | bin.charCodeAt(k + 1));
    return out;
  });
}

// ---------------------------------------------------------------- the client

export interface ListedFolder {
  /** The name as the server sent it, to use in commands. */
  name: string;
  /** The name decoded for people to read. */
  display: string;
  delimiter: string | null;
  /** Attributes in lower case, such as `\\noselect` or `\\sent`. */
  attributes: string[];
}

interface FolderStatus {
  exists: number;
  uid_validity: number | null;
  uid_next: number | null;
}

export interface FetchedMessage {
  uid: number;
  flags: string[];
  /** INTERNALDATE, when the server sent one. */
  internal_date: number | null;
  size: number | null;
  /** Gmail only. */
  gmail_message_id: string | null;
  gmail_labels: string[] | null;
  /** The Message-ID header field's value, when asked for. */
  message_id: string | null;
  /** The whole message, when asked for. */
  raw: Uint8Array | null;
}

const READ_TIMEOUT = 90_000;

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/** Parses an INTERNALDATE such as `17-Jul-1996 02:44:25 -0700`. */
export function parseInternalDate(value: string): number | null {
  const m = /^\s*(\d{1,2})-([A-Za-z]{3})-(\d{4}) (\d{2}):(\d{2}):(\d{2}) ([+-])(\d{2})(\d{2})\s*$/.exec(value);
  if (!m) return null;
  const month = MONTHS.indexOf(m[2]!.toLowerCase());
  if (month < 0) return null;
  const utc = Date.UTC(Number(m[3]), month, Number(m[1]), Number(m[4]), Number(m[5]), Number(m[6]));
  const offset = (Number(m[8]) * 60 + Number(m[9])) * 60_000 * (m[7] === "-" ? -1 : 1);
  return utc - offset;
}

export class ImapClient {
  private buffer: Uint8Array = new Uint8Array(0);
  private tagCounter = 0;
  private capabilities = new Set<string>();
  private closed = false;

  constructor(private transport: Transport) {}

  /** Connects, reads the greeting and upgrades with STARTTLS when asked. */
  static async open(server: ServerAddress, transport: Transport): Promise<ImapClient> {
    const client = new ImapClient(transport);
    try {
      const greeting = await client.readResponse();
      if (/^BYE\b/i.test(greeting.text)) throw new ImapError("connection", `The server refused the connection: ${greeting.text}`);
      client.readCapabilityCode(greeting.text);
      if (server.security === "starttls") {
        await client.command("STARTTLS");
        if (!transport.startTls) throw new ImapError("connection", "This connection cannot start TLS.");
        client.transport = transport.startTls();
        client.buffer = new Uint8Array(0);
        client.capabilities.clear();
      }
      return client;
    } catch (err) {
      await client.close();
      throw toImapError(err);
    }
  }

  get isGmail(): boolean {
    return this.capabilities.has("X-GM-EXT-1");
  }

  has(capability: string): boolean {
    return this.capabilities.has(capability.toUpperCase());
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.transport.close();
  }

  /** Signs out politely, then closes. Never throws. */
  async logout(): Promise<void> {
    try {
      if (!this.closed) await withTimeout(this.command("LOGOUT"), 5_000);
    } catch {
      // The server may close first.
    }
    await this.close();
  }

  // ---------------------------------------------------------------- reading

  private async fill(): Promise<void> {
    const chunk = await withTimeout(this.transport.read(), READ_TIMEOUT);
    if (chunk === null) {
      this.closed = true;
      throw new ImapError("connection", "The server closed the connection.");
    }
    this.buffer = this.buffer.length ? concat([this.buffer, chunk]) : chunk;
  }

  private async readLine(): Promise<string> {
    for (;;) {
      const end = this.buffer.indexOf(0x0a);
      if (end >= 0) {
        const line = this.buffer.subarray(0, end > 0 && this.buffer[end - 1] === 0x0d ? end - 1 : end);
        const text = decoder.decode(line);
        this.buffer = this.buffer.subarray(end + 1);
        return text;
      }
      await this.fill();
    }
  }

  /** Reads exactly n bytes. Chunks are joined once at the end, so a large message is not copied over and over. */
  private async readBytes(n: number): Promise<Uint8Array> {
    if (this.buffer.length >= n) {
      const out = this.buffer.slice(0, n);
      this.buffer = this.buffer.subarray(n);
      return out;
    }
    const chunks: Uint8Array[] = [this.buffer];
    let have = this.buffer.length;
    while (have < n) {
      const chunk = await withTimeout(this.transport.read(), READ_TIMEOUT);
      if (chunk === null) {
        this.closed = true;
        throw new ImapError("connection", "The server closed the connection.");
      }
      chunks.push(chunk);
      have += chunk.length;
    }
    const all = concat(chunks, have);
    this.buffer = all.subarray(n);
    return all.subarray(0, n);
  }

  /** Reads one response, including the literals it carries. */
  async readResponse(): Promise<ImapResponse> {
    const parts: (string | Uint8Array)[] = [];
    let text = "";
    for (;;) {
      const line = await this.readLine();
      parts.push(line);
      text += line;
      const m = /\{(\d+)\+?\}$/.exec(line);
      if (!m) break;
      parts.push(await this.readBytes(Number(m[1])));
    }
    const space = text.indexOf(" ");
    const tag = space < 0 ? text : text.slice(0, space);
    const rest = space < 0 ? "" : text.slice(space + 1);
    // Strip the tag from the first text segment so parseValues starts after it.
    const first = parts[0] as string;
    parts[0] = space < 0 ? "" : first.slice(Math.min(space + 1, first.length));
    return { tag, text: rest, parts };
  }

  private readCapabilityCode(text: string): void {
    const m = /\[CAPABILITY ([^\]]*)\]/i.exec(text);
    if (m) this.setCapabilities(m[1]!);
  }

  private setCapabilities(list: string): void {
    this.capabilities = new Set(list.trim().split(/\s+/).map((c) => c.toUpperCase()));
  }

  // ---------------------------------------------------------------- commands

  /**
   * Sends a command and collects its untagged responses. Arguments that are
   * Uint8Array or need it are sent as literals. Throws on NO or BAD.
   */
  async command(...args: CommandArg[]): Promise<ImapResponse[]> {
    if (this.closed) throw new ImapError("connection", "The connection is closed.");
    const tag = `A${++this.tagCounter}`;
    const segments = commandSegments(tag, args, this.has("LITERAL+"));
    const untagged: ImapResponse[] = [];
    for (let k = 0; k < segments.length; k++) {
      const seg = segments[k]!;
      if (typeof seg !== "string") {
        await this.transport.write(seg);
        continue;
      }
      await this.transport.write(encoder.encode(`${seg}\r\n`));
      if (segments[k + 1] instanceof Uint8Array && !this.has("LITERAL+")) {
        // Wait for the server's go-ahead before sending the literal.
        await this.readContinuation(tag, args[0] as string, untagged);
      }
    }
    return this.readCompletion(tag, args[0], untagged);
  }

  /** Reads up to the server's go-ahead for a literal, keeping the untagged responses before it. Throws when the server refuses. */
  private async readContinuation(tag: string, command: string, untagged: ImapResponse[]): Promise<void> {
    for (;;) {
      const res = await this.readResponse();
      if (res.tag === "+") return;
      if (res.tag === tag) throw this.failure(res, command);
      untagged.push(res);
    }
  }

  /** Reads up to the command's tagged response, and returns the untagged ones before it. Throws on NO or BAD. */
  private async readCompletion(tag: string, first: CommandArg | undefined, untagged: ImapResponse[]): Promise<ImapResponse[]> {
    for (;;) {
      const res = await this.readResponse();
      if (res.tag === tag) {
        if (/^OK\b/i.test(res.text)) {
          this.readCapabilityCode(res.text);
          return untagged;
        }
        throw this.failure(res, typeof first === "string" ? first : "command");
      }
      if (res.tag === "*") {
        this.readUntagged(res, first);
        untagged.push(res);
      }
      // Other continuations are not expected; ignore them.
    }
  }

  /** Acts on what any command can get: BYE ends the session (unless it answers LOGOUT), CAPABILITY replaces the list. */
  private readUntagged(res: ImapResponse, first: CommandArg | undefined): void {
    if (/^BYE\b/i.test(res.text) && !/^LOGOUT/i.test(String(first))) {
      this.closed = true;
      throw new ImapError(LIMIT_TEXT.test(res.text) ? "limit" : "connection", `The server ended the session: ${res.text.slice(4)}`);
    }
    if (/^CAPABILITY\b/i.test(res.text)) this.setCapabilities(res.text.slice("CAPABILITY".length));
  }

  private failure(res: ImapResponse, command: string): ImapError {
    const text = res.text.replace(/^(NO|BAD)\s*/i, "");
    if (LIMIT_TEXT.test(res.text)) return new ImapError("limit", text);
    if (/^(LOGIN|AUTHENTICATE)/i.test(command) || /\[(AUTHENTICATIONFAILED|AUTHORIZATIONFAILED)\]/i.test(res.text)) {
      return new ImapError("auth", text || "The server refused the username or password.");
    }
    return new ImapError("protocol", `${command.split(" ")[0]} failed: ${text}`);
  }

  /** Signs in with AUTHENTICATE PLAIN when the server offers it, otherwise LOGIN. */
  async login(username: string, password: string): Promise<void> {
    if (this.capabilities.size === 0) await this.command("CAPABILITY");
    if (this.has("AUTH=PLAIN")) {
      const bytes = encoder.encode(`\u0000${username}\u0000${password}`);
      let bin = "";
      for (const b of bytes) bin += String.fromCharCode(b);
      const token = btoa(bin);
      if (this.has("SASL-IR")) {
        await this.command("AUTHENTICATE", "PLAIN", token);
      } else {
        await this.authenticateWithContinuation(token);
      }
    } else if (this.has("LOGINDISABLED")) {
      throw new ImapError("auth", "The server does not allow signing in with a password on this connection.");
    } else {
      const user = quoted(username);
      const pass = quoted(password);
      await this.command(
        "LOGIN",
        ...(user ? [user] : [{ literal: username }]),
        ...(pass ? [pass] : [{ literal: password }]),
      );
    }
    // The capabilities often change after signing in (Gmail adds X-GM-EXT-1).
    await this.command("CAPABILITY");
  }

  private async authenticateWithContinuation(token: string): Promise<void> {
    const tag = `A${++this.tagCounter}`;
    await this.transport.write(encoder.encode(`${tag} AUTHENTICATE PLAIN\r\n`));
    for (;;) {
      const res = await this.readResponse();
      if (res.tag === "+") {
        await this.transport.write(encoder.encode(`${token}\r\n`));
        continue;
      }
      if (res.tag === tag) {
        if (/^OK\b/i.test(res.text)) {
          this.readCapabilityCode(res.text);
          return;
        }
        throw this.failure(res, "AUTHENTICATE");
      }
    }
  }

  /** Every folder, with its SPECIAL-USE attributes where the server reports them. */
  async list(): Promise<ListedFolder[]> {
    const responses = await this.command("LIST", '""', '"*"');
    const out: ListedFolder[] = [];
    for (const res of responses) {
      if (!/^LIST\b/i.test(res.text)) continue;
      const values = parseValues(res.parts, "LIST".length);
      const attributes = asList(values[0]).map((a) => (asString(a) ?? "").toLowerCase());
      const delimiter = asString(values[1]);
      const name = asString(values[2]);
      if (name === null) continue;
      out.push({ name, display: decodeFolderName(name), delimiter, attributes });
    }
    return out;
  }

  /** Opens a folder read-only. */
  async examine(name: string): Promise<FolderStatus> {
    const q = quoted(name);
    const responses = await this.command("EXAMINE", ...(q ? [q] : [{ literal: name }]));
    const status: FolderStatus = { exists: 0, uid_validity: null, uid_next: null };
    for (const res of responses) {
      let m = /^(\d+) EXISTS/i.exec(res.text);
      if (m) status.exists = Number(m[1]);
      m = /\[UIDVALIDITY (\d+)\]/i.exec(res.text);
      if (m) status.uid_validity = Number(m[1]);
      m = /\[UIDNEXT (\d+)\]/i.exec(res.text);
      if (m) status.uid_next = Number(m[1]);
    }
    return status;
  }

  /** How many messages a folder holds, without opening it. */
  async messageCount(name: string): Promise<number> {
    const q = quoted(name);
    const responses = await this.command("STATUS", ...(q ? [q] : [{ literal: name }]), "(MESSAGES)");
    for (const res of responses) {
      const m = /\(.*MESSAGES (\d+).*\)\s*$/i.exec(res.text);
      if (/^STATUS\b/i.test(res.text) && m) return Number(m[1]);
    }
    return 0;
  }

  /** The UIDs in the open folder from `from` on, in ascending order. */
  async searchUids(from: number): Promise<number[]> {
    const responses = await this.command("UID", "SEARCH", "UID", `${from}:*`);
    const uids: number[] = [];
    for (const res of responses) {
      if (!/^SEARCH\b/i.test(res.text)) continue;
      for (const n of res.text.slice("SEARCH".length).trim().split(/\s+/)) {
        const uid = Number(n);
        // `n:*` also matches the last message when every UID is below n.
        if (Number.isInteger(uid) && uid >= from) uids.push(uid);
      }
    }
    return [...new Set(uids)].sort((a, b) => a - b);
  }

  /**
   * Fetches messages by UID set from the open folder. `body` adds the whole
   * message; `messageId` adds the Message-ID header field.
   */
  async fetch(uids: string, opts: { body?: boolean; messageId?: boolean } = {}): Promise<FetchedMessage[]> {
    const items = ["UID", "FLAGS", "INTERNALDATE", "RFC822.SIZE"];
    if (this.isGmail) items.push("X-GM-MSGID", "X-GM-LABELS");
    if (opts.messageId) items.push("BODY.PEEK[HEADER.FIELDS (MESSAGE-ID)]");
    if (opts.body) items.push("BODY.PEEK[]");
    return this.parseFetches(await this.command("UID", "FETCH", uids, `(${items.join(" ")})`));
  }

  private parseFetches(responses: ImapResponse[]): FetchedMessage[] {
    const out: FetchedMessage[] = [];
    for (const res of responses) {
      const m = /^(\d+) FETCH /i.exec(res.text);
      if (!m) continue;
      // Skip "<seq> FETCH " in the first segment.
      const msg = readFetchItems(asList(parseValues(res.parts, m[0].length)[0]));
      if (msg.uid > 0) out.push(msg);
    }
    return out;
  }
}

/** The strings in a list value, without empty ones. */
function asStrings(v: ImapValue | undefined): string[] {
  return asList(v).map((s) => asString(s) ?? "").filter(Boolean);
}

/** The Message-ID in a BODY[HEADER.FIELDS (MESSAGE-ID)] item, kept with its angle brackets as the mailbox index stores it. */
function headerMessageId(v: ImapValue | undefined): string | null {
  const header = asString(v) ?? "";
  const id = /^message-id:\s*(.*(?:\r?\n[ \t].*)*)/im.exec(header)?.[1]?.replace(/\s+/g, "") ?? "";
  return /<[^<>\s]+>/.exec(id)?.[0] ?? (id || null);
}

/** How each FETCH item an import asks for is read into the message, by item name. */
const FETCH_ITEMS: Record<string, (msg: FetchedMessage, v: ImapValue | undefined) => void> = {
  UID: (msg, v) => {
    msg.uid = Number(asString(v));
  },
  FLAGS: (msg, v) => {
    msg.flags = asStrings(v);
  },
  INTERNALDATE: (msg, v) => {
    msg.internal_date = parseInternalDate(asString(v) ?? "");
  },
  "RFC822.SIZE": (msg, v) => {
    msg.size = Number(asString(v));
  },
  "X-GM-MSGID": (msg, v) => {
    msg.gmail_message_id = asString(v);
  },
  "X-GM-LABELS": (msg, v) => {
    msg.gmail_labels = asStrings(v);
  },
  "BODY[]": (msg, v) => {
    msg.raw = v instanceof Uint8Array ? v : typeof v === "string" ? encoder.encode(v) : null;
  },
};

/** Reads one FETCH response's items, each a name and a value, into a message. Its UID is 0 when it had none. */
function readFetchItems(items: ImapValue[]): FetchedMessage {
  const msg: FetchedMessage = {
    uid: 0,
    flags: [],
    internal_date: null,
    size: null,
    gmail_message_id: null,
    gmail_labels: null,
    message_id: null,
    raw: null,
  };
  for (let k = 0; k + 1 < items.length; k += 2) {
    const key = (asString(items[k]) ?? "").toUpperCase();
    // The header fields item is named with the fields asked for.
    if (key.startsWith("BODY[HEADER.FIELDS")) msg.message_id = headerMessageId(items[k + 1]);
    else FETCH_ITEMS[key]?.(msg, items[k + 1]);
  }
  return msg;
}

/** Wraps any error from talking to the server as an ImapError. */
/** A server's or runtime's message without its closing period, to quote inside a sentence. */
export function quoteMessage(message: string): string {
  return message.replace(/[.\s]+$/, "");
}

function toImapError(err: unknown): ImapError {
  if (err instanceof ImapError) return err;
  const message = quoteMessage(err instanceof Error ? err.message : String(err));
  return new ImapError("connection", `the connection failed (${message})`);
}

let transportFactory: (server: ServerAddress) => Transport = socketTransport;

/** Tests replace the network with a fake server; null restores it. */
export function setTransportFactory(factory: ((server: ServerAddress) => Transport) | null): void {
  transportFactory = factory ?? socketTransport;
}

const CONNECT_TIMEOUT = 30_000;

/** Connects to the server and signs in. */
export async function connectAndLogin(server: ServerAddress, username: string, password: string): Promise<ImapClient> {
  let client: ImapClient | null = null;
  try {
    client = await withTimeout(ImapClient.open(server, transportFactory(server)), CONNECT_TIMEOUT);
    await withTimeout(client.login(username, password), CONNECT_TIMEOUT);
    return client;
  } catch (err) {
    await client?.close();
    throw toImapError(err);
  }
}

async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new ImapError("connection", "The server stopped responding.")), ms);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
