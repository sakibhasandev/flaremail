// Reads the structure of a raw message without decoding its bodies: header
// fields, the MIME tree with the byte offsets of every part, and the fields
// of IMAP's ENVELOPE. The result is stored in the mailbox index when the
// message arrives, so that listing and syncing never read R2.

import type { AttachmentPreview, EmailAddress, Envelope, EnvelopeAddress, MimePart } from "@flaremail/api";

const CR = 13;
const LF = 10;
const MAX_DEPTH = 24;
const MAX_PARTS = 1000;

export interface HeaderField {
  /** The name as written. */
  name: string;
  /** The value unfolded and trimmed, still encoded. */
  value: string;
}

export interface ParsedMessage {
  /** Byte offset where the body starts, after the blank line that ends the header. */
  bodyStart: number;
  /** The header block as text, including the blank line that ends it. */
  header: string;
  fields: HeaderField[];
  structure: MimePart;
  envelope: Envelope;
}

const utf8 = new TextDecoder("utf-8");
const encoder = new TextEncoder();

// ---------------------------------------------------------------- header block

/** Returns the offset where the body starts, just after the blank line that ends the header. */
export function findBodyStart(buf: Uint8Array, start: number, end: number): number {
  if (start < end && buf[start] === LF) return start + 1;
  if (start + 1 < end && buf[start] === CR && buf[start + 1] === LF) return start + 2;
  for (let i = start; i < end; i++) {
    if (buf[i] !== LF) continue;
    if (i + 1 < end && buf[i + 1] === LF) return i + 2;
    if (i + 2 < end && buf[i + 1] === CR && buf[i + 2] === LF) return i + 3;
  }
  return end;
}

export function parseHeaderFields(text: string): HeaderField[] {
  const fields: HeaderField[] = [];
  let current: HeaderField | null = null;
  for (const line of text.split(/\r?\n/)) {
    if (line === "") break;
    if ((line[0] === " " || line[0] === "\t") && current) {
      current.value += line;
      continue;
    }
    const colon = line.indexOf(":");
    if (colon <= 0) {
      current = null;
      continue;
    }
    current = { name: line.slice(0, colon).trim(), value: line.slice(colon + 1) };
    fields.push(current);
  }
  for (const f of fields) f.value = f.value.trim();
  return fields;
}

export function getHeader(fields: HeaderField[], name: string): string | null {
  const lower = name.toLowerCase();
  for (const f of fields) if (f.name.toLowerCase() === lower) return f.value;
  return null;
}

export function getHeaders(fields: HeaderField[], name: string): string[] {
  const lower = name.toLowerCase();
  return fields.filter((f) => f.name.toLowerCase() === lower).map((f) => f.value);
}

// ---------------------------------------------------------------- encoded words (RFC 2047)

function decodeCharset(bytes: Uint8Array, charset: string): string {
  const label = charset.split("*")[0]!.trim().toLowerCase();
  try {
    return new TextDecoder(label).decode(bytes);
  } catch {
    try {
      return new TextDecoder("windows-1252").decode(bytes);
    } catch {
      return utf8.decode(bytes);
    }
  }
}

function decodeQ(text: string): Uint8Array {
  const out: number[] = [];
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (c === "_") out.push(32);
    else if (c === "=" && /^[0-9a-fA-F]{2}$/.test(text.slice(i + 1, i + 3))) {
      out.push(parseInt(text.slice(i + 1, i + 3), 16));
      i += 2;
    } else out.push(c.charCodeAt(0) & 0xff);
  }
  return new Uint8Array(out);
}

function decodeB(text: string): Uint8Array {
  const clean = text.replace(/[^A-Za-z0-9+/]/g, "");
  const padded = clean + "=".repeat((4 - (clean.length % 4)) % 4);
  try {
    const bin = atob(padded);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return new Uint8Array(0);
  }
}

const ENCODED_WORD = /=\?([^?\s]+)\?([bBqQ])\?([^?\s]*)\?=/g;

/** Decodes RFC 2047 encoded words. Adjacent words in one charset are joined before decoding, so a character split between them survives. */
export function decodeWords(value: string): string {
  if (!value.includes("=?")) return value;
  const out: string[] = [];
  let last = 0;
  let pending: { charset: string; bytes: Uint8Array[] } | null = null;
  const flush = () => {
    if (!pending) return;
    const total = pending.bytes.reduce((n, b) => n + b.length, 0);
    const joined = new Uint8Array(total);
    let o = 0;
    for (const b of pending.bytes) {
      joined.set(b, o);
      o += b.length;
    }
    out.push(decodeCharset(joined, pending.charset));
    pending = null;
  };
  for (const m of value.matchAll(ENCODED_WORD)) {
    const between = value.slice(last, m.index);
    const charset = m[1]!.toLowerCase();
    const bytes = m[2]!.toLowerCase() === "b" ? decodeB(m[3]!) : decodeQ(m[3]!);
    if (pending && /^\s*$/.test(between) && pending.charset === charset) {
      pending.bytes.push(bytes);
    } else {
      flush();
      // Whitespace between two encoded words is not part of the text.
      if (!(last > 0 && /^\s*$/.test(between))) out.push(between);
      pending = { charset, bytes: [bytes] };
    }
    last = m.index + m[0].length;
  }
  flush();
  out.push(value.slice(last));
  return out.join("");
}

// ---------------------------------------------------------------- parameters (RFC 2045, RFC 2231)

function splitOutsideQuotes(value: string, sep: string): string[] {
  const parts: string[] = [];
  let current = "";
  let quoted = false;
  for (let i = 0; i < value.length; i++) {
    const c = value[i]!;
    if (c === "\\" && quoted && i + 1 < value.length) {
      current += c + value[i + 1];
      i++;
    } else if (c === '"') {
      quoted = !quoted;
      current += c;
    } else if (c === sep && !quoted) {
      parts.push(current);
      current = "";
    } else current += c;
  }
  parts.push(current);
  return parts;
}

function unquote(value: string): string {
  const v = value.trim();
  if (v.length >= 2 && v.startsWith('"') && v.endsWith('"')) {
    return v.slice(1, -1).replace(/\\(.)/g, "$1");
  }
  return v;
}

function percentDecode(text: string, charset: string): string {
  const bytes: number[] = [];
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "%" && /^[0-9a-fA-F]{2}$/.test(text.slice(i + 1, i + 3))) {
      bytes.push(parseInt(text.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      for (const b of encoder.encode(text[i]!)) bytes.push(b);
    }
  }
  return decodeCharset(new Uint8Array(bytes), charset || "utf-8");
}

/** Parses `value; name=param; …`, joining RFC 2231 continuations and decoding encoded parameters. */
function parseParameterized(header: string): {
  value: string;
  params: Record<string, string>;
} {
  const [first, ...rest] = splitOutsideQuotes(header, ";");
  const value = (first ?? "").trim().toLowerCase();
  const params: Record<string, string> = {};
  const continued = new Map<string, { index: number; value: string; encoded: boolean }[]>();
  for (const raw of rest) {
    const eq = raw.indexOf("=");
    if (eq <= 0) continue;
    const name = raw.slice(0, eq).trim().toLowerCase();
    const val = unquote(raw.slice(eq + 1));
    const m = /^([^*]+)(?:\*(\d+))?(\*)?$/.exec(name);
    if (!m) continue;
    const [, base, index, star] = m;
    if (index === undefined && !star) {
      params[base!] = decodeWords(val);
      continue;
    }
    const list = continued.get(base!) ?? [];
    list.push({ index: index === undefined ? 0 : Number(index), value: val, encoded: !!star });
    continued.set(base!, list);
  }
  for (const [base, list] of continued) {
    list.sort((a, b) => a.index - b.index);
    let charset = "";
    let text = "";
    list.forEach((seg, i) => {
      let v = seg.value;
      if (seg.encoded && i === 0) {
        const parts = v.split("'");
        if (parts.length >= 3) {
          charset = parts[0]!;
          v = parts.slice(2).join("'");
        }
      }
      text += seg.encoded ? percentDecode(v, charset) : v;
    });
    params[base] = text;
  }
  return { value, params };
}

// ---------------------------------------------------------------- addresses (RFC 5322)

type Token =
  | { kind: "text"; value: string }
  | { kind: "quoted"; value: string }
  | { kind: "angle"; value: string }
  | { kind: "comment"; value: string }
  | { kind: "special"; value: "," | ":" | ";" };

/** A token that starts at a given position, and `end`, the position after which reading goes on. */
type Read = { token: Token; end: number };

/** Reads a quoted string that starts at `start`, with its backslash escapes removed. */
function readQuoted(value: string, start: number): Read {
  let q = "";
  let i = start + 1;
  for (; i < value.length && value[i] !== '"'; i++) {
    if (value[i] === "\\" && i + 1 < value.length) i++;
    q += value[i];
  }
  return { token: { kind: "quoted", value: q }, end: i };
}

/** Reads a comment that starts at `start`, with the comments nested in it, without its outer parentheses. */
function readComment(value: string, start: number): Read {
  let depth = 1;
  let comment = "";
  let i = start + 1;
  for (; i < value.length && depth > 0; i++) {
    const d = value[i]!;
    if (d === "\\" && i + 1 < value.length) {
      comment += value[++i];
      continue;
    }
    if (d === "(") depth++;
    if (d === ")") depth--;
    if (depth > 0) comment += d;
  }
  return { token: { kind: "comment", value: comment }, end: i - 1 };
}

/** Reads an address in angle brackets that starts at `start`. Without a `>`, it runs to the end. */
function readAngle(value: string, start: number): Read {
  const close = value.indexOf(">", start);
  const end = close < 0 ? value.length : close;
  return { token: { kind: "angle", value: value.slice(start + 1, end).trim() }, end };
}

/** The tokens that run from an opening character to its closing one, by the opening character. */
const DELIMITED = new Map<string, (value: string, start: number) => Read>([
  ['"', readQuoted],
  ["(", readComment],
  ["<", readAngle],
]);

const isSpecial = (c: string): c is "," | ":" | ";" => c === "," || c === ":" || c === ";";
const isSpace = (c: string) => c === " " || c === "\t" || c === "\r" || c === "\n";

function tokenizeAddresses(value: string): Token[] {
  const tokens: Token[] = [];
  let text = "";
  const pushText = () => {
    if (text.trim()) tokens.push({ kind: "text", value: text.trim() });
    text = "";
  };
  for (let i = 0; i < value.length; i++) {
    const c = value[i]!;
    const read = DELIMITED.get(c);
    if (read) {
      pushText();
      const { token, end } = read(value, i);
      tokens.push(token);
      i = end;
    } else if (isSpecial(c)) {
      pushText();
      tokens.push({ kind: "special", value: c });
    } else if (isSpace(c)) {
      if (text && !text.endsWith(" ")) text += " ";
    } else text += c;
  }
  pushText();
  return tokens;
}

function mailboxFromTokens(tokens: Token[]): EnvelopeAddress | null {
  if (tokens.length === 0) return null;
  const angle = tokens.find((t) => t.kind === "angle");
  if (angle) {
    const nameParts = tokens
      .slice(0, tokens.indexOf(angle))
      .filter((t) => t.kind === "text" || t.kind === "quoted")
      .map((t) => t.value);
    const name = decodeWords(nameParts.join(" ")).trim();
    // Source routes (`<@a,@b:user@host>`) are obsolete; keep the address after the colon.
    const address = angle.value.replace(/^@[^:]*:/, "").replace(/\s+/g, "");
    return { name: name || null, address };
  }
  const address = tokens
    .filter((t) => t.kind === "text" || t.kind === "quoted")
    .map((t) => (t.kind === "quoted" ? `"${t.value}"` : t.value))
    .join("")
    .replace(/\s+/g, "");
  const comment = tokens.find((t) => t.kind === "comment");
  if (!address) return null;
  return { name: comment ? decodeWords(comment.value).trim() || null : null, address };
}

/** Parses an address list, keeping groups (`Team: a@x, b@y;`). */
export function parseAddressList(value: string | null): EnvelopeAddress[] {
  if (!value) return [];
  const tokens = tokenizeAddresses(value);
  const result: EnvelopeAddress[] = [];
  let current: Token[] = [];
  let group: { name: string; members: EnvelopeAddress[] } | null = null;
  const flush = () => {
    const mb = mailboxFromTokens(current);
    current = [];
    if (!mb) return;
    if (group) group.members.push(mb);
    else result.push(mb);
  };
  for (const t of tokens) {
    if (t.kind === "special" && t.value === ":" && !group) {
      const name = current
        .filter((x) => x.kind === "text" || x.kind === "quoted")
        .map((x) => x.value)
        .join(" ");
      group = { name: decodeWords(name).trim(), members: [] };
      current = [];
    } else if (t.kind === "special" && t.value === ";" && group) {
      flush();
      result.push({ name: group.name || null, address: "", group: group.members });
      group = null;
    } else if (t.kind === "special" && t.value === ",") {
      flush();
    } else current.push(t);
  }
  flush();
  if (group) result.push({ name: group.name || null, address: "", group: group.members });
  return result;
}

/** Flattens groups into plain addresses. */
export function flattenAddresses(list: EnvelopeAddress[]): EmailAddress[] {
  const out: EmailAddress[] = [];
  for (const a of list) {
    if (a.group) for (const m of a.group) out.push({ name: m.name, address: m.address });
    else if (a.address) out.push({ name: a.name, address: a.address });
  }
  return out;
}

// ---------------------------------------------------------------- envelope and dates

export function buildEnvelope(fields: HeaderField[]): Envelope {
  const from = parseAddressList(getHeader(fields, "from"));
  const sender = parseAddressList(getHeader(fields, "sender"));
  const replyTo = parseAddressList(getHeader(fields, "reply-to"));
  const subject = getHeader(fields, "subject");
  return {
    date: getHeader(fields, "date"),
    subject: subject === null ? null : decodeWords(subject),
    from,
    sender: sender.length ? sender : from,
    reply_to: replyTo.length ? replyTo : from,
    to: parseAddressList(getHeader(fields, "to")),
    cc: parseAddressList(getHeader(fields, "cc")),
    bcc: parseAddressList(getHeader(fields, "bcc")),
    in_reply_to: getHeader(fields, "in-reply-to"),
    message_id: getHeader(fields, "message-id"),
  };
}

/** Replaces each parenthesized comment, nested ones included, with a space. */
function stripComments(value: string): string {
  if (!value.includes("(")) return value;
  let out = "";
  let depth = 0;
  for (const c of value) {
    if (c === "(") {
      if (depth++ === 0) out += " ";
    } else if (c === ")" && depth > 0) depth--;
    else if (depth === 0) out += c;
  }
  return out;
}

/** Parses an RFC 5322 date, or returns null. */
export function parseDate(value: string | null): number | null {
  if (!value) return null;
  const cleaned = stripComments(value).replace(/\s+/g, " ").trim();
  const t = Date.parse(cleaned);
  return Number.isFinite(t) ? t : null;
}

/** Extracts message IDs (`<…>`) from a References or In-Reply-To value. */
export function parseMessageIds(value: string | null): string[] {
  if (!value) return [];
  return [...value.matchAll(/<[^<>\s]+>/g)].map((m) => m[0]);
}

// ---------------------------------------------------------------- MIME tree

/** Whether `buf` holds `needle` at `at`, within `end`. */
function bytesAt(buf: Uint8Array, needle: Uint8Array, at: number, end: number): boolean {
  if (at + needle.length > end) return false;
  for (let j = 0; j < needle.length; j++) if (buf[at + j] !== needle[j]) return false;
  return true;
}

function countLines(buf: Uint8Array, start: number, end: number): number {
  let n = 0;
  for (let i = start; i < end; i++) if (buf[i] === LF) n++;
  if (end > start && buf[end - 1] !== LF) n++;
  return n;
}

/**
 * Splits a multipart body into the byte ranges of its parts. A delimiter
 * starts a line, so it is looked for only at line starts, and each comparison
 * ends by the end of its line (a boundary holds no line break): the body is
 * read about once, whatever the boundary's length.
 */
export function splitMultipart(
  buf: Uint8Array,
  start: number,
  end: number,
  boundary: string,
): { start: number; end: number }[] {
  const delim = encoder.encode(`--${boundary}`);
  const parts: { start: number; end: number }[] = [];
  let partStart = -1;
  for (let line = start; line < end; ) {
    const lf = buf.subarray(line, end).indexOf(LF);
    const next = lf < 0 ? end : line + lf + 1;
    const delimiter = delimiterAt(buf, delim, line, end);
    if (delimiter) {
      if (partStart >= 0) parts.push({ start: partStart, end: endBeforeLineBreak(buf, partStart, line) });
      if (delimiter === "close") return parts;
      partStart = next;
    }
    line = next;
  }
  // No closing delimiter: the last part runs to the end.
  if (partStart >= 0) parts.push({ start: partStart, end });
  return parts;
}

/** Whether the line at `line` is a delimiter, `--boundary` with only white space after it, or the closing `--boundary--`. */
function delimiterAt(buf: Uint8Array, delim: Uint8Array, line: number, end: number): "open" | "close" | null {
  if (!bytesAt(buf, delim, line, end)) return null;
  const after = line + delim.length;
  if (after + 1 < end && buf[after] === 45 && buf[after + 1] === 45) return "close";
  let k = after;
  while (k < end && (buf[k] === 32 || buf[k] === 9)) k++;
  // Otherwise the boundary is a prefix of something longer on this line.
  return k >= end || buf[k] === CR || buf[k] === LF ? "open" : null;
}

/** Where a part that runs up to a delimiter at `line` ends: the line break before a delimiter belongs to the delimiter. */
function endBeforeLineBreak(buf: Uint8Array, partStart: number, line: number): number {
  let partEnd = line;
  if (partEnd > partStart && buf[partEnd - 1] === LF) partEnd--;
  if (partEnd > partStart && buf[partEnd - 1] === CR) partEnd--;
  return partEnd;
}

const join = (prefix: string, n: number | string) => (prefix ? `${prefix}.${n}` : String(n));

interface Ctx {
  buf: Uint8Array;
  parts: number;
}

function parsePart(
  ctx: Ctx,
  start: number,
  end: number,
  /** For a message root, the prefix; otherwise the part's own number. */
  number: string,
  isMessageRoot: boolean,
  defaultType: [string, string],
  depth: number,
): { part: MimePart; fields: HeaderField[] } {
  ctx.parts++;
  const { buf } = ctx;
  const { part, fields } = describePart(buf, start, end, number, isMessageRoot, defaultType);
  const bodyStart = part.body_start;
  const canDescend = depth < MAX_DEPTH && ctx.parts < MAX_PARTS;
  if (part.type === "multipart") {
    part.parts = canDescend ? childParts(ctx, part, depth) : [];
    // IMAP needs at least one child; describe a multipart without parts as one empty text part.
    if (part.parts.length === 0) part.parts.push(emptyTextPart(join(part.part, 1), bodyStart));
  } else if (part.type === "message" && (part.subtype === "rfc822" || part.subtype === "global") && canDescend) {
    part.lines = countLines(buf, bodyStart, end);
    const nested = parsePart(ctx, bodyStart, end, part.part, true, ["text", "plain"], depth + 1);
    part.message = { envelope: buildEnvelope(nested.fields), structure: nested.part };
  } else if (part.type === "text") {
    part.lines = countLines(buf, bodyStart, end);
  }
  return { part, fields };
}

/** The type, subtype and parameters Content-Type gives. One that names no type makes the part text/plain, without parameters. */
function contentType(header: string | null, defaultType: [string, string]): Pick<MimePart, "type" | "subtype" | "params"> {
  let type = defaultType[0];
  let subtype = defaultType[1];
  let params: Record<string, string> = {};
  if (header) {
    const parsed = parseParameterized(header);
    const slash = parsed.value.indexOf("/");
    if (slash > 0 && slash < parsed.value.length - 1) {
      type = parsed.value.slice(0, slash);
      subtype = parsed.value.slice(slash + 1);
      params = parsed.params;
    } else {
      type = "text";
      subtype = "plain";
    }
  }
  if (type === "text" && !params.charset) params.charset = "us-ascii";
  return { type, subtype, params };
}

/** A part as its header describes it, before the parts inside it are read. */
function describePart(
  buf: Uint8Array,
  start: number,
  end: number,
  number: string,
  isMessageRoot: boolean,
  defaultType: [string, string],
): { part: MimePart; fields: HeaderField[] } {
  const bodyStart = findBodyStart(buf, start, end);
  const fields = parseHeaderFields(utf8.decode(buf.subarray(start, bodyStart)));
  const { type, subtype, params } = contentType(getHeader(fields, "content-type"), defaultType);

  const dispositionHeader = getHeader(fields, "content-disposition");
  const disposition = dispositionHeader ? parseParameterized(dispositionHeader) : null;
  const language = getHeader(fields, "content-language");
  const description = getHeader(fields, "content-description");

  // A message whose root is not multipart numbers its body as part 1.
  const partNumber = isMessageRoot && type !== "multipart" ? join(number, 1) : number;

  const part: MimePart = {
    part: partNumber,
    type,
    subtype,
    params,
    id: getHeader(fields, "content-id"),
    description: description === null ? null : decodeWords(description),
    encoding: (getHeader(fields, "content-transfer-encoding") ?? "7bit").trim().toLowerCase() || "7bit",
    size: end - bodyStart,
    lines: null,
    md5: getHeader(fields, "content-md5"),
    disposition: disposition ? { value: disposition.value, params: disposition.params } : null,
    language: language
      ? language
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)
      : null,
    location: getHeader(fields, "content-location"),
    header_start: start,
    body_start: bodyStart,
    body_end: end,
  };
  return { part, fields };
}

/** The parts of a multipart part, read up to MAX_PARTS. The parts of a digest are messages unless they say otherwise. */
function childParts(ctx: Ctx, parent: MimePart, depth: number): MimePart[] {
  const boundary = parent.params.boundary;
  if (!boundary) return [];
  const childDefault: [string, string] = parent.subtype === "digest" ? ["message", "rfc822"] : ["text", "plain"];
  const children: MimePart[] = [];
  const ranges = splitMultipart(ctx.buf, parent.body_start, parent.body_end, boundary);
  ranges.forEach((r, i) => {
    if (ctx.parts >= MAX_PARTS) return;
    children.push(parsePart(ctx, r.start, r.end, join(parent.part, i + 1), false, childDefault, depth + 1).part);
  });
  return children;
}

/** An empty text/plain part at `at`, which stands in for the missing parts of a multipart. */
function emptyTextPart(number: string, at: number): MimePart {
  return {
    part: number,
    type: "text",
    subtype: "plain",
    params: { charset: "us-ascii" },
    id: null,
    description: null,
    encoding: "7bit",
    size: 0,
    lines: 0,
    md5: null,
    disposition: null,
    language: null,
    location: null,
    header_start: at,
    body_start: at,
    body_end: at,
  };
}

/** Parses a raw message's header, envelope and MIME structure. */
export function parseMessage(buf: Uint8Array): ParsedMessage {
  const ctx: Ctx = { buf, parts: 0 };
  const { part, fields } = parsePart(ctx, 0, buf.length, "", true, ["text", "plain"], 0);
  const bodyStart = part.body_start;
  return {
    bodyStart,
    header: utf8.decode(buf.subarray(0, bodyStart)),
    fields,
    structure: part,
    envelope: buildEnvelope(fields),
  };
}

/** True when the structure has a part that is meant to be shown as an attachment. */
export function hasAttachments(part: MimePart): boolean {
  if (part.parts) return part.parts.some(hasAttachments);
  return isAttachment(part);
}

function isAttachment(part: MimePart): boolean {
  if (part.disposition?.value === "attachment") return true;
  if (part.type === "text" || part.type === "multipart") return false;
  if (part.disposition?.value === "inline" && part.id) return false;
  return Boolean(part.params.name || part.disposition?.params.filename);
}

/** The names and types of the first `limit` parts `hasAttachments` counts, in message order. */
export function attachmentPreview(root: MimePart, limit = 5): AttachmentPreview[] {
  const out: AttachmentPreview[] = [];
  const walk = (part: MimePart) => {
    if (out.length >= limit) return;
    if (part.parts) {
      part.parts.forEach(walk);
      return;
    }
    if (!isAttachment(part)) return;
    const type = `${part.type}/${part.subtype}`;
    out.push({
      filename: part.disposition?.params.filename || part.params.name || (type === "message/rfc822" ? "message.eml" : "attachment"),
      content_type: type,
    });
  };
  walk(root);
  return out;
}
