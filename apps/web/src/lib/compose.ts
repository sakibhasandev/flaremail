// Builds the starting state of the compose form for a new message, a reply,
// a forward or an existing draft.

import type { AttachmentInfo, EmailAddress, Mailbox, MessageDetail } from "@flaremail/api";
import { request } from "./api";
import { formatAddressList } from "./format";
import { forwardQuote, replyQuote, splitDraft, textToHtml } from "./richtext";

export interface ComposeAttachment {
  key: string;
  filename: string;
  content_type: string;
  size: number;
  /** Base64, without line breaks. */
  content: string;
  content_id?: string;
  disposition?: "attachment" | "inline";
}

export interface ComposeState {
  from: string;
  to: string;
  cc: string;
  bcc: string;
  subject: string;
  /** What the user writes, as the editor's HTML. */
  html: string;
  /** The original message in a reply or forward, sent after `html`. */
  quote: string | null;
  attachments: ComposeAttachment[];
  inReplyTo?: string;
  references?: string[];
  replyToMessageId?: string;
  forwarded?: boolean;
}

export function emptyState(mailbox: Mailbox): ComposeState {
  return { from: mailbox.addresses[0] ?? "", to: "", cc: "", bcc: "", subject: "", html: "", quote: null, attachments: [] };
}

/** One empty line to type on, above a reply's or forward's quote. */
const EMPTY_LINE = "<div><br></div>";

function prefixed(subject: string, prefix: "Re" | "Fwd"): string {
  const re = prefix === "Re" ? /^\s*re\s*:/i : /^\s*(fwd?|fw)\s*:/i;
  return re.test(subject) ? subject : `${prefix}: ${subject}`;
}

/** Which of the mailbox's addresses the original was sent to, to reply from it. */
function receivingAddress(m: MessageDetail, mailbox: Mailbox): string {
  const mine = new Set(mailbox.addresses.map((a) => a.toLowerCase()));
  for (const a of [...m.to, ...m.cc, ...m.bcc]) if (mine.has(a.address.toLowerCase())) return a.address.toLowerCase();
  if (m.from && mine.has(m.from.address.toLowerCase())) return m.from.address.toLowerCase();
  return mailbox.addresses[0] ?? "";
}

/** A reply to `m`, starting with `text` when given, such as a suggested reply. */
export function replyState(m: MessageDetail, mailbox: Mailbox, all: boolean, text?: string): ComposeState {
  const mine = new Set(mailbox.addresses.map((a) => a.toLowerCase()));
  const isMine = (a: EmailAddress) => mine.has(a.address.toLowerCase());
  // Replying to a message you sent continues to its recipients.
  const sentByMe = m.from ? isMine(m.from) : false;
  let to: EmailAddress[] = sentByMe ? m.to : m.reply_to.length ? m.reply_to : m.from ? [m.from] : [];
  let cc: EmailAddress[] = [];
  if (all) {
    const seen = new Set(to.map((a) => a.address.toLowerCase()));
    const rest = sentByMe ? m.cc : [...m.to, ...m.cc];
    cc = rest.filter((a) => {
      const k = a.address.toLowerCase();
      if (mine.has(k) || seen.has(k)) return false;
      seen.add(k);
      return true;
    });
  }
  to = to.filter((a) => sentByMe || !isMine(a) || to.length === 1);
  return {
    from: receivingAddress(m, mailbox),
    to: formatAddressList(to),
    cc: formatAddressList(cc),
    bcc: "",
    subject: prefixed(m.subject, "Re"),
    html: text ? `<div>${textToHtml(text)}</div>${EMPTY_LINE}` : EMPTY_LINE,
    quote: replyQuote(m),
    attachments: [],
    inReplyTo: m.message_id ?? undefined,
    references: [...m.references, ...(m.message_id ? [m.message_id] : [])].slice(-20),
    replyToMessageId: m.id,
  };
}

export function forwardState(m: MessageDetail, mailbox: Mailbox, attachments: ComposeAttachment[]): ComposeState {
  return {
    from: receivingAddress(m, mailbox),
    to: "",
    cc: "",
    bcc: "",
    subject: prefixed(m.subject, "Fwd"),
    html: EMPTY_LINE,
    quote: forwardQuote(m),
    attachments,
    // Forwards name the original in References, as Gmail's do. A forward saved as a draft keeps it there,
    // which is how the server finds the original to mark when the draft is reopened and sent.
    references: m.message_id ? [...m.references, m.message_id].slice(-20) : undefined,
    replyToMessageId: m.id,
    forwarded: true,
  };
}

export function draftState(m: MessageDetail, mailbox: Mailbox, attachments: ComposeAttachment[]): ComposeState {
  const { html, quote } = splitDraft(m);
  return {
    from: m.from?.address && mailbox.addresses.includes(m.from.address.toLowerCase()) ? m.from.address.toLowerCase() : (mailbox.addresses[0] ?? ""),
    to: formatAddressList(m.to),
    cc: formatAddressList(m.cc),
    bcc: formatAddressList(m.bcc),
    subject: m.subject,
    html,
    quote,
    attachments,
    inReplyTo: m.in_reply_to ?? undefined,
    references: m.references.length ? m.references : undefined,
  };
}

export function bytesToBase64(bytes: Uint8Array): string {
  let s = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) s += String.fromCharCode(...bytes.subarray(i, i + chunk));
  return btoa(s);
}

let keySeq = 0;
export const attachmentKey = () => `att-${++keySeq}`;

/** Downloads a message's attachments so a forward or a reopened draft can send them again. */
export async function fetchAttachments(base: string, list: AttachmentInfo[]): Promise<ComposeAttachment[]> {
  return Promise.all(
    list.map(async (a) => {
      const res = await request(`${base}/attachments/${a.index}`);
      const bytes = new Uint8Array(await res.arrayBuffer());
      return {
        key: attachmentKey(),
        filename: a.filename ?? `attachment-${a.index}`,
        content_type: a.content_type,
        size: bytes.length,
        content: bytesToBase64(bytes),
        content_id: a.content_id ?? undefined,
        disposition: a.disposition === "inline" && a.content_id ? "inline" : "attachment",
      };
    }),
  );
}

export async function fileToAttachment(file: File): Promise<ComposeAttachment> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  return {
    key: attachmentKey(),
    filename: file.name,
    content_type: file.type || "application/octet-stream",
    size: bytes.length,
    content: bytesToBase64(bytes),
    disposition: "attachment",
  };
}
