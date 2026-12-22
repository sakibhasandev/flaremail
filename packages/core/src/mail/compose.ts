// Builds RFC 5322 messages: the copy of a sent message kept in Sent, drafts,
// and delivery-failure notices.

import type { EmailAddress } from "@flaremail/api";
import { base64Encode, randomToken } from "../lib/crypto";

const encoder = new TextEncoder();
const CRLF = "\r\n";

export interface ComposeAttachment {
  filename: string;
  contentType: string;
  content: Uint8Array;
  disposition?: "attachment" | "inline";
  contentId?: string;
}

export interface ComposeInput {
  from: EmailAddress;
  to?: EmailAddress[];
  cc?: EmailAddress[];
  /** Kept in Sent copies and drafts so the sender can see them. */
  bcc?: EmailAddress[];
  replyTo?: EmailAddress | null;
  subject: string;
  text?: string;
  html?: string;
  inReplyTo?: string | null;
  references?: string[];
  attachments?: ComposeAttachment[];
  messageId: string;
  date?: Date;
  headers?: Record<string, string>;
}

const isPrintableAscii = (s: string) => /^[\x20-\x7e]*$/.test(s);

/** Encodes a header value as RFC 2047 words when it is not plain ASCII. */
export function encodeHeaderText(text: string): string {
  if (isPrintableAscii(text)) return text;
  const words: string[] = [];
  let chunk = "";
  let chunkBytes = 0;
  for (const ch of text) {
    const n = encoder.encode(ch).length;
    if (chunkBytes + n > 45) {
      words.push(chunk);
      chunk = "";
      chunkBytes = 0;
    }
    chunk += ch;
    chunkBytes += n;
  }
  if (chunk) words.push(chunk);
  return words.map((w) => `=?UTF-8?B?${base64Encode(encoder.encode(w))}?=`).join(`${CRLF} `);
}

/** A value written into a header as it is, with anything that could end the line taken out. */
const oneLine = (value: string) => String(value).replace(/[\r\n\0]/g, "");

function formatAddress(a: EmailAddress): string {
  const address = oneLine(a.address);
  if (!a.name) return address;
  let name: string;
  if (!isPrintableAscii(a.name)) name = encodeHeaderText(a.name);
  else if (/^[A-Za-z0-9!#$%&'*+/=?^_`{|}~ -]+$/.test(a.name)) name = a.name;
  else name = `"${a.name.replace(/(["\\])/g, "\\$1")}"`;
  return `${name} <${address}>`;
}

function addressHeader(name: string, list: EmailAddress[] | undefined): string | null {
  if (!list?.length) return null;
  return `${name}: ${list.map(formatAddress).join(`,${CRLF} `)}`;
}

/** RFC 5322 date, such as `Mon, 07 Dec 2026 10:15:00 +0000`. */
export function formatDate(date: Date): string {
  const days = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const pad = (n: number) => String(n).padStart(2, "0");
  return (
    `${days[date.getUTCDay()]}, ${pad(date.getUTCDate())} ${months[date.getUTCMonth()]} ${date.getUTCFullYear()} ` +
    `${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())} +0000`
  );
}

export function newMessageId(domain: string): string {
  return `<${randomToken(18)}@${domain}>`;
}

function quotedPrintable(text: string): string {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const out: string[] = [];
  for (const line of lines) {
    const bytes = encoder.encode(line);
    let encoded = "";
    let lineLen = 0;
    const push = (token: string) => {
      if (lineLen + token.length > 75) {
        encoded += `=${CRLF}`;
        lineLen = 0;
      }
      encoded += token;
      lineLen += token.length;
    };
    bytes.forEach((b, i) => {
      const last = i === bytes.length - 1;
      if ((b === 32 || b === 9) && !last) push(String.fromCharCode(b));
      else if (b >= 33 && b <= 126 && b !== 61) push(String.fromCharCode(b));
      else push(`=${b.toString(16).toUpperCase().padStart(2, "0")}`);
    });
    out.push(encoded);
  }
  return out.join(CRLF);
}

function textPart(subtype: "plain" | "html", body: string): string {
  const normalized = body.replace(/\r\n?/g, "\n");
  const simple = /^[\x00-\x7f]*$/.test(normalized) && normalized.split("\n").every((l) => l.length <= 998);
  const headers = [`Content-Type: text/${subtype}; charset=utf-8`];
  if (simple) {
    headers.push("Content-Transfer-Encoding: 7bit");
    return `${headers.join(CRLF)}${CRLF}${CRLF}${normalized.replace(/\n/g, CRLF)}`;
  }
  headers.push("Content-Transfer-Encoding: quoted-printable");
  return `${headers.join(CRLF)}${CRLF}${CRLF}${quotedPrintable(normalized)}`;
}

function base64Lines(bytes: Uint8Array): string {
  return base64Encode(bytes).replace(/.{1,76}/g, (m) => m + CRLF).trimEnd();
}

function encodeParam(name: string, value: string): string {
  if (isPrintableAscii(value)) return `${name}="${value.replace(/(["\\])/g, "\\$1")}"`;
  const pct = [...encoder.encode(value)]
    .map((b) => (/[A-Za-z0-9._-]/.test(String.fromCharCode(b)) ? String.fromCharCode(b) : `%${b.toString(16).toUpperCase().padStart(2, "0")}`))
    .join("");
  return `${name}*=UTF-8''${pct}`;
}

function attachmentPart(a: ComposeAttachment): string {
  const headers = [
    `Content-Type: ${oneLine(a.contentType)}; ${encodeParam("name", a.filename)}`,
    `Content-Disposition: ${oneLine(a.disposition ?? "attachment")}; ${encodeParam("filename", a.filename)}`,
    "Content-Transfer-Encoding: base64",
  ];
  if (a.contentId) headers.push(`Content-ID: <${oneLine(a.contentId).replace(/^<|>$/g, "")}>`);
  return `${headers.join(CRLF)}${CRLF}${CRLF}${base64Lines(a.content)}`;
}

function multipart(subtype: string, parts: string[]): string {
  const boundary = `fm_${randomToken(12)}`;
  const body = parts.map((p) => `--${boundary}${CRLF}${p}${CRLF}`).join("") + `--${boundary}--`;
  return `Content-Type: multipart/${subtype}; boundary="${boundary}"${CRLF}${CRLF}${body}`;
}

/** Builds a complete message with CRLF line endings. */
export function composeMessage(input: ComposeInput): Uint8Array {
  const headers = composeHeaders(input);
  return encoder.encode(`${headers.join(CRLF)}${CRLF}${composeBody(input)}${CRLF}`);
}

/** The message's header fields, in the order they are written. */
function composeHeaders(input: ComposeInput): string[] {
  const headers: string[] = [];
  headers.push(`From: ${formatAddress(input.from)}`);
  for (const h of [
    addressHeader("To", input.to),
    addressHeader("Cc", input.cc),
    addressHeader("Bcc", input.bcc),
    input.replyTo ? `Reply-To: ${formatAddress(input.replyTo)}` : null,
  ]) {
    if (h) headers.push(h);
  }
  headers.push(`Subject: ${encodeHeaderText(input.subject)}`);
  headers.push(`Date: ${formatDate(input.date ?? new Date())}`);
  headers.push(`Message-ID: ${input.messageId}`);
  if (input.inReplyTo) headers.push(`In-Reply-To: ${oneLine(input.inReplyTo)}`);
  if (input.references?.length) headers.push(`References: ${input.references.map(oneLine).join(`${CRLF} `)}`);
  for (const [name, value] of Object.entries(input.headers ?? {})) {
    headers.push(`${name}: ${encodeHeaderText(value)}`);
  }
  headers.push("MIME-Version: 1.0");
  return headers;
}

/** The body with its Content-Type: the text and HTML, wrapped with any attachments. */
function composeBody(input: ComposeInput): string {
  let body = textBody(input.text, input.html);
  // Images the HTML shows through `cid:` go beside it in multipart/related, the rest in multipart/mixed.
  const all = input.attachments ?? [];
  const isInline = (a: ComposeAttachment) => input.html !== undefined && a.disposition === "inline" && Boolean(a.contentId);
  const inline = all.filter(isInline);
  const attached = all.filter((a) => !isInline(a));
  if (inline.length) body = multipart("related", [body, ...inline.map(attachmentPart)]);
  if (attached.length) body = multipart("mixed", [body, ...attached.map(attachmentPart)]);
  return body;
}

/** One text part, or the text and the HTML in multipart/alternative. A message with neither has an empty text part. */
function textBody(text: string | undefined, html: string | undefined): string {
  const plain = text ?? (html === undefined ? "" : undefined);
  if (plain !== undefined && html !== undefined) return multipart("alternative", [textPart("plain", plain), textPart("html", html)]);
  if (html !== undefined) return textPart("html", html);
  return textPart("plain", plain ?? "");
}

/** A notice put in the sender's inbox when Email Sending reports that a message was not delivered. */
export function composeFailureNotice(input: {
  to: string;
  domain: string;
  recipient: string;
  subject: string;
  status: string;
  detail: string | null;
  originalMessageId?: string | null;
}): Uint8Array {
  const lines = [
    `Your message could not be delivered to ${input.recipient}.`,
    "",
    `Subject: ${input.subject || "(no subject)"}`,
    `Result: ${input.status}`,
  ];
  if (input.detail) lines.push(`Reason: ${input.detail}`);
  lines.push(
    "",
    "Cloudflare Email Sending reported this result. The message was not delivered to this recipient.",
  );
  return composeMessage({
    from: { name: "Mail Delivery System", address: `mailer-daemon@${input.domain}` },
    to: [{ name: null, address: input.to }],
    subject: `Undelivered: ${input.subject || "(no subject)"}`,
    text: lines.join("\n"),
    messageId: newMessageId(input.domain),
    inReplyTo: input.originalMessageId ?? null,
    headers: { "Auto-Submitted": "auto-replied" },
  });
}
