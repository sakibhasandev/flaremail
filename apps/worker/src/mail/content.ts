// Decoded message content: text for search and snippets, and the parsed
// view that the API returns. Bodies are decoded with postal-mime.

import PostalMime, { type Email, type Address } from "postal-mime";
import type { AttachmentInfo, EmailAddress } from "@flaremail/api";

const ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  copy: "©",
  reg: "®",
  hellip: "…",
  mdash: "—",
  ndash: "–",
  rsquo: "’",
  lsquo: "‘",
  rdquo: "”",
  ldquo: "“",
};

function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, code: string) => {
    if (code[0] === "#") {
      const n = code[1] === "x" || code[1] === "X" ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : m;
    }
    return ENTITIES[code.toLowerCase()] ?? m;
  });
}

/** A plain-text rendering of HTML, good enough for search and snippets. */
export function htmlToText(html: string): string {
  return decodeEntities(
    html
      .replace(/<(script|style|head|title)\b[\s\S]*?<\/\1\s*>/gi, " ")
      .replace(/<!--[\s\S]*?-->/g, " ")
      .replace(/<(br|\/p|\/div|\/tr|\/li|\/h[1-6])\b[^>]*>/gi, "\n")
      .replace(/<[^>]+>/g, " "),
  )
    .replace(/[ \t\f\v]+/g, " ")
    .replace(/\s*\n\s*/g, "\n")
    .trim();
}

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
  return collapsed.length > length ? `${collapsed.slice(0, length - 1)}…` : collapsed;
}

const MAX_SEARCH_BODY = 64 * 1024;

export interface ExtractedText {
  body: string;
  snippet: string;
}

/** The body text used for the search index and the snippet. */
export async function extractText(raw: Uint8Array): Promise<ExtractedText> {
  try {
    const email = await PostalMime.parse(raw, { attachmentEncoding: "arraybuffer", maxPartCount: 500 });
    const text = email.text?.trim() ? email.text : email.html ? htmlToText(email.html) : "";
    return { body: text.slice(0, MAX_SEARCH_BODY), snippet: makeSnippet(text) };
  } catch {
    return { body: "", snippet: "" };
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

export interface ParsedContent {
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
