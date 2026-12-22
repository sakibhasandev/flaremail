// Decoded message content: text for search and snippets, and the parsed
// view that the API returns. Bodies are decoded with postal-mime.

import PostalMime, { type Email, type Address } from "postal-mime";
import type { AttachmentInfo, EmailAddress } from "@flaremail/api";
import { anchors, decodeEntities, htmlToText } from "./html";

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

/** The body text used for the search index and the snippet, and with `links`, the hosts its links go to. */
export async function extractText(raw: Uint8Array, opts: { links?: boolean } = {}): Promise<ExtractedText> {
  try {
    const email = await PostalMime.parse(raw, { attachmentEncoding: "arraybuffer", maxPartCount: 500 });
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

/** Parses a message for display. */
export async function parseContent(raw: Uint8Array | ArrayBuffer): Promise<ParsedContent> {
  const email = await PostalMime.parse(raw, { attachmentEncoding: "arraybuffer", maxPartCount: 1000 });
  return {
    email,
    headers: email.headers.map((h) => ({ name: h.originalKey || h.key, value: h.value })),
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
