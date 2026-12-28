// Decoded message content: text for search and snippets, and the parsed
// view that the API returns. Bodies are decoded with postal-mime.

import PostalMime, { type Email, type Address } from "postal-mime";
import type { AttachmentInfo, EmailAddress, MimePart } from "@flaremail/api";
import { randomId } from "../lib/crypto";
import { anchors, decodeEntities, htmlToText } from "./html";
import { parseMessage, type ParsedMessage } from "./mime";

/** The line a mail app puts above a quoted reply, such as "On Mon, 7 Dec 2026, Bob <bob@x> wrote:". */
const ATTRIBUTION = /^On .{4,300}wrote:$/;

export function makeSnippet(text: string, length = 200): string {
  const collapsed = text
    // Drop quoted replies so the snippet shows what is new.
    .split("\n")
    .filter((line) => !line.trimStart().startsWith(">") && !ATTRIBUTION.test(line.trim()))
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
  if (collapsed.length <= length) return collapsed;
  // An emoji is two UTF-16 units; half of one at the cut is left out.
  return `${collapsed.slice(0, length - 1).replace(/[\uD800-\uDBFF]$/, "")}…`;
}

const MAX_SEARCH_BODY = 64 * 1024;

const MAX_LINK_HOSTS = 20;

/** The hosts of a message's web links, from its HTML's links and the addresses written in its text, first seen first. */
export function linkHosts(html: string | null | undefined, text: string): string[] {
  const hosts = new Set<string>();
  const add = (url: string) => {
    try {
      const u = new URL(url.trim());
      if ((u.protocol === "https:" || u.protocol === "http:") && u.hostname) hosts.add(u.hostname.toLowerCase());
    } catch {
      // Not an address.
    }
    return hosts.size >= MAX_LINK_HOSTS;
  };
  if (html) {
    for (const a of anchors(html)) if (add(decodeEntities(a.href))) return [...hosts];
  }
  for (const m of text.matchAll(/\bhttps?:\/\/[^\s<>"'()]+/gi)) if (add(m[0])) break;
  return [...hosts];
}

interface ExtractedText {
  body: string;
  snippet: string;
  /** With `links`: the hosts its links go to, at most 20. */
  links: string[];
}

const encoder = new TextEncoder();

/** The first part of a type that is shown as the body, not attached: in the message itself, never in one it carries. */
function firstBodyPart(part: MimePart, subtype: "plain" | "html"): MimePart | null {
  if (part.parts) {
    for (const child of part.parts) {
      const found = firstBodyPart(child, subtype);
      if (found) return found;
    }
    return null;
  }
  const shown = part.type === "text" && part.subtype === subtype && part.disposition?.value !== "attachment";
  return shown && part.body_end > part.body_start ? part : null;
}

/**
 * A message with the same header as `raw` and only its first plain-text and first HTML part,
 * each as written. postal-mime reads this one whatever it refused in the whole message.
 */
function bodyOnly(raw: Uint8Array, parsed: ParsedMessage): Uint8Array {
  const boundary = randomId("flaremail-body", 32);
  const kept = parsed.fields.filter((f) => !/^content-(?:type|transfer-encoding|disposition)$/i.test(f.name));
  const head = [...kept.map((f) => `${f.name}: ${f.value}`), `Content-Type: multipart/alternative; boundary="${boundary}"`];
  const chunks: Uint8Array[] = [encoder.encode(`${head.join("\r\n")}\r\n\r\n`)];
  if (parsed.structure.parts) {
    for (const subtype of ["plain", "html"] as const) {
      const part = firstBodyPart(parsed.structure, subtype);
      if (part) chunks.push(encoder.encode(`--${boundary}\r\n`), raw.subarray(part.header_start, part.body_end), encoder.encode("\r\n"));
    }
  }
  chunks.push(encoder.encode(`--${boundary}--\r\n`));
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}

/** What is left to show of a message that postal-mime does not read as a whole (see `decode`). */
interface Decoded {
  email: Email;
  /** The message's own header fields, when `email` is of a cut-down copy whose header differs. */
  fields?: ParsedMessage["fields"];
}

/**
 * Decodes a message with postal-mime, which refuses one with more parts than `maxPartCount`,
 * or with parts nested too deep. Such a message is delivered and listed all the same, so it
 * still has to open: it is then read from its header and its first text and HTML parts, found
 * with this package's own parser (mime.ts), which refuses nothing. Its attachments are left
 * out; they are in the original message, which can be downloaded.
 */
async function decode(raw: Uint8Array, maxPartCount: number): Promise<Decoded> {
  try {
    return { email: await PostalMime.parse(raw, { attachmentEncoding: "arraybuffer", maxPartCount }) };
  } catch (err) {
    const parsed = parseMessage(raw);
    try {
      const email = await PostalMime.parse(bodyOnly(raw, parsed), { attachmentEncoding: "arraybuffer", maxPartCount });
      return { email: { ...email, attachments: [] }, fields: parsed.fields };
    } catch {
      // Not even its header: the message opens with the fields this package read, and no body.
      console.warn("Could not decode a message", err);
      return { email: { headers: [], headerLines: [], attachments: [] }, fields: parsed.fields };
    }
  }
}

/** The body text used for the search index and the snippet, and with `links`, the hosts its links go to. */
export async function extractText(raw: Uint8Array, opts: { links?: boolean } = {}): Promise<ExtractedText> {
  try {
    const { email } = await decode(raw, 500);
    const text = email.text?.trim() ? email.text : email.html ? htmlToText(email.html) : "";
    const links = opts.links ? linkHosts(email.html, email.text ?? text) : [];
    return { body: text.slice(0, MAX_SEARCH_BODY), snippet: makeSnippet(text), links };
  } catch {
    return { body: "", snippet: "", links: [] };
  }
}

function toAddresses(list: Address[] | Address | undefined): EmailAddress[] {
  if (!list) return [];
  const arr = Array.isArray(list) ? list : [list];
  const out: EmailAddress[] = [];
  for (const a of arr) {
    if (a.group) for (const m of a.group) out.push({ name: m.name || null, address: m.address });
    else if (a.address) out.push({ name: a.name || null, address: a.address });
  }
  return out;
}

interface ParsedContent {
  headers: { name: string; value: string }[];
  text: string | null;
  html: string | null;
  attachments: AttachmentInfo[];
  replyTo: EmailAddress[];
  bcc: EmailAddress[];
  email: Email;
}

function attachmentSize(content: ArrayBuffer | Uint8Array | string): number {
  if (typeof content === "string") return new TextEncoder().encode(content).length;
  return content.byteLength;
}

/** Parses a message for display. One that postal-mime refuses opens with its header and first text and HTML parts (see `decode`). */
export async function parseContent(raw: Uint8Array | ArrayBuffer): Promise<ParsedContent> {
  const { email, fields } = await decode(raw instanceof Uint8Array ? raw : new Uint8Array(raw), 1000);
  return {
    email,
    headers: fields ? fields.map((f) => ({ name: f.name, value: f.value })) : email.headers.map((h) => ({ name: h.originalKey || h.key, value: h.value })),
    text: email.text ?? null,
    html: email.html ?? null,
    replyTo: toAddresses(email.replyTo),
    bcc: toAddresses(email.bcc),
    attachments: email.attachments.map((a, index) => ({
      index,
      filename: a.filename,
      content_type: a.mimeType || "application/octet-stream",
      size: attachmentSize(a.content),
      disposition: a.disposition === "attachment" || a.disposition === "inline" ? (a.disposition as "attachment" | "inline") : null,
      content_id: a.contentId ? a.contentId.replace(/^<|>$/g, "") : null,
    })),
  };
}
