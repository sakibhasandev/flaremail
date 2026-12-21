// Sending: the web inbox, the API and mail apps (through the proxy) all end here.

import { EmailMessage } from "cloudflare:email";
import type { AppendResult, EmailAddress, SendRequest, SendResult } from "@flaremail/api";
import { MAX_MESSAGE_BYTES, MAX_RECIPIENTS } from "@flaremail/api";
import { mailboxStub, type AppEnv } from "../env";
import type { MailboxRow } from "../directory/directory";
import { db } from "../directory/db";
import { mailboxAddresses } from "../directory/directory";
import { accountId, CloudflareApiError, hasApiToken, sendRawRest } from "../cloudflare/api";
import { normalizeAddress, splitAddress } from "../lib/address";
import { base64Decode } from "../lib/crypto";
import { ApiError, badRequest } from "../lib/errors";
import { composeMessage, formatDate, newMessageId, type ComposeAttachment } from "./compose";
import { deleteUnreferenced, indexMessage, putRaw } from "./ingest";
import { decodeWords, findBodyStart, getHeader, getHeaders, parseAddressList, parseHeaderFields, parseMessageIds, type HeaderField } from "./mime";
import { storeFailureNotice } from "./notice";

// ---------------------------------------------------------------- errors

/** Email Sending's error codes, in the order they are looked for, with the API error each becomes. */
const SENDING_ERRORS: { codes: string[]; error: (text: string, code: string) => ApiError }[] = [
  {
    codes: ["E_RATE_LIMIT_EXCEEDED"],
    error: () => new ApiError(429, "rate_limited", "Email Sending's rate limit was reached. Try again shortly."),
  },
  {
    codes: ["E_DAILY_LIMIT_EXCEEDED"],
    error: () => new ApiError(429, "cloudflare_limit_reached", "The account's daily sending quota is used up."),
  },
  {
    codes: ["E_RECIPIENT_SUPPRESSED"],
    error: (text) => new ApiError(422, "recipient_suppressed", "A recipient is on the suppression list.", { detail: text }),
  },
  {
    codes: ["E_SENDER_NOT_VERIFIED", "E_SENDER_DOMAIN_NOT_AVAILABLE", "E_SENDER_DOMAIN_NOT_CONFIGURED", "E_EMAIL_SENDING_NOT_READY"],
    error: (text) => new ApiError(422, "sender_not_allowed", `Email Sending is not ready for this sender: ${text}`),
  },
  {
    codes: ["E_RECIPIENT_NOT_ALLOWED", "E_RECIPIENT_PLAN_RESTRICTED"],
    error: (text) => new ApiError(422, "sender_not_allowed", `Email Sending does not allow this recipient: ${text}`),
  },
  {
    codes: ["E_CONTENT_TOO_LARGE"],
    error: () => new ApiError(413, "payload_too_large", "The message is larger than 25 MiB."),
  },
  {
    codes: ["E_VALIDATION_ERROR", "E_FIELD_MISSING", "E_TOO_MANY"],
    error: refusedError,
  },
];

/** Email Sending refused the message as it was written. */
function refusedError(text: string, code: string): ApiError {
  return badRequest(`Email Sending refused the message: ${text}`, { code });
}

/** Maps an Email Sending error code to an API error. */
export function sendingError(err: unknown): ApiError {
  if (err instanceof ApiError && !(err instanceof CloudflareApiError)) return err;
  const code = (err as { code?: string }).code ?? "";
  const text = err instanceof ApiError ? err.text : err instanceof Error ? err.message : String(err);
  if (err instanceof TypeError && !code) return badRequest(`Email Sending refused the message: ${text}`);
  // The REST API's errors carry the code in their text.
  const restText = err instanceof CloudflareApiError ? text : "";
  const is = (c: string) => code === c || restText.includes(c);
  const known = SENDING_ERRORS.find((e) => e.codes.some(is));
  if (known) return known.error(text, code);
  if (code.startsWith("E_HEADER")) return refusedError(text, code);
  return new ApiError(502, "sending_failed", `Sending failed: ${text}`, code ? { code } : undefined);
}

// ---------------------------------------------------------------- shared steps

interface Prepared {
  mailbox: MailboxRow;
  from: EmailAddress;
  recipients: string[];
  subject: string;
  idempotencyKey: string | null;
  saveCopy: boolean;
  messageId: string;
}

async function checkFrom(env: AppEnv, mailbox: MailboxRow, from: string): Promise<string> {
  const normalized = normalizeAddress(from);
  if (!normalized) throw badRequest(`Invalid From address ${JSON.stringify(from)}.`);
  const addresses = (await mailboxAddresses(db(env), [mailbox.id])).get(mailbox.id) ?? [];
  if (!addresses.includes(normalized)) {
    throw new ApiError(403, "sender_not_allowed", `${normalized} is not an address of this mailbox.`);
  }
  return normalized;
}

function checkRecipients(list: string[]): string[] {
  const out: string[] = [];
  for (const r of list) {
    const n = normalizeAddress(r);
    if (!n) throw badRequest(`Invalid recipient ${JSON.stringify(r)}.`);
    if (!out.includes(n)) out.push(n);
  }
  if (out.length === 0) throw badRequest("At least one recipient is required.");
  if (out.length > MAX_RECIPIENTS) throw badRequest(`At most ${MAX_RECIPIENTS} recipients per message.`);
  return out;
}

async function begin(env: AppEnv, p: Prepared): Promise<{ outboundId: number } | { replay: SendResult }> {
  const stub = mailboxStub(env, p.mailbox.id);
  const started = await stub.beginSend({
    idempotency_key: p.idempotencyKey,
    subject: p.subject,
    recipients: p.recipients,
    limit: p.mailbox.daily_send_limit,
    original_message_id: p.messageId,
  });
  if (started.status === "replay") return { replay: started.result };
  if (started.status === "in_progress") {
    throw new ApiError(409, "conflict", "A request with this Idempotency-Key is still being processed.");
  }
  if (started.status === "limit") {
    throw new ApiError(
      429,
      "send_limit_reached",
      `This mailbox may send to ${started.limit} recipients a day and has sent to ${started.sends_today} today.`,
    );
  }
  return { outboundId: started.outbound_id };
}

async function saveCopy(env: AppEnv, mailboxId: string, raw: Uint8Array): Promise<AppendResult> {
  const { index, search } = await indexMessage(raw);
  const key = await putRaw(env, mailboxId, raw);
  try {
    return await mailboxStub(env, mailboxId).append({
      r2_key: key,
      size: raw.length,
      received_at: Date.now(),
      index,
      search,
      folder: "sent",
      flags: ["\\Seen"],
    });
  } catch (err) {
    await deleteUnreferenced(env, mailboxId, [key]);
    throw err;
  }
}

/**
 * Deletes the draft the message was written in and marks the message it
 * answers or forwards. Sending needs only the send permission, so the
 * mailbox deletes `draftId` only when it is a draft.
 */
async function afterSend(
  env: AppEnv,
  mailboxId: string,
  opts: { draftId?: string; replyToMessageId?: string; forwarded?: boolean },
): Promise<void> {
  if (opts.draftId === undefined && opts.replyToMessageId === undefined) return;
  await mailboxStub(env, mailboxId)
    .afterSend({ draft_id: opts.draftId, original_id: opts.replyToMessageId, forwarded: opts.forwarded })
    .catch((err) => console.error("Could not tidy up after a send", err));
}

// ---------------------------------------------------------------- JSON sends

/** One address from a JSON body: a string, or `{ name, address }`. */
export function readAddress(a: unknown, field: string): EmailAddress {
  if (typeof a === "string") return { name: null, address: a };
  if (a && typeof a === "object" && typeof (a as EmailAddress).address === "string") {
    const { name, address } = a as EmailAddress;
    return { name: typeof name === "string" ? name : null, address };
  }
  throw badRequest(`${field} must be an address, or an object with name and address.`);
}

/** A list of addresses from a JSON body; a missing list is empty. */
export function readAddressList(list: unknown, field: string): EmailAddress[] {
  if (list === undefined || list === null) return [];
  if (!Array.isArray(list)) throw badRequest(`${field} must be a list of addresses.`);
  return list.map((a) => readAddress(a, field));
}

function forBinding(a: EmailAddress): string | { email: string; name: string } {
  return a.name ? { email: a.address, name: a.name } : a.address;
}

/** A JSON send's addresses, attachments and threading, checked. */
interface Fields {
  from: EmailAddress;
  to: EmailAddress[];
  cc: EmailAddress[];
  bcc: EmailAddress[];
  replyTo: EmailAddress | null;
  /** Everyone it goes to, once each. */
  recipients: string[];
  attachments: ComposeAttachment[];
  references: string[];
}

/** Checks each address and puts it in normal form, which is what the message and its Sent copy carry. */
function checkedAddresses(list: EmailAddress[], what: string): EmailAddress[] {
  return list.map((a) => {
    const address = typeof a.address === "string" ? normalizeAddress(a.address) : null;
    if (!address) throw badRequest(`Invalid ${what} ${JSON.stringify(a.address)}.`);
    return { name: a.name, address };
  });
}

async function readFields(env: AppEnv, mailbox: MailboxRow, body: SendRequest): Promise<Fields> {
  if (typeof body.subject !== "string") throw badRequest("subject is required.");
  if (!body.from) throw badRequest("from is required.");
  const fromInput = readAddress(body.from, "from");
  const from = { name: fromInput.name, address: await checkFrom(env, mailbox, fromInput.address) };
  const to = checkedAddresses(readAddressList(body.to, "to"), "recipient");
  const cc = checkedAddresses(readAddressList(body.cc, "cc"), "recipient");
  const bcc = checkedAddresses(readAddressList(body.bcc, "bcc"), "recipient");
  const recipients = checkRecipients([...to, ...cc, ...bcc].map((a) => a.address));
  const replyTo = body.reply_to ? checkedAddresses([readAddress(body.reply_to, "reply_to")], "reply_to address")[0]! : null;
  const attachments = readAttachments(body.attachments);
  const total = attachments.reduce((n, a) => n + a.content.length, 0) + (body.text?.length ?? 0) + (body.html?.length ?? 0);
  if (total > MAX_MESSAGE_BYTES) throw new ApiError(413, "payload_too_large", "The message is larger than 25 MiB.");
  return { from, to, cc, bcc, replyTo, recipients, attachments, references: referencesOf(body) };
}

export function readAttachments(list: SendRequest["attachments"]): ComposeAttachment[] {
  if (list === undefined || list === null) return [];
  if (!Array.isArray(list)) throw badRequest("attachments must be a list.");
  return list.map((a) => {
    if (!a || typeof a.filename !== "string" || !a.filename || typeof a.content_type !== "string" || !a.content_type || typeof a.content !== "string") {
      throw badRequest("Each attachment needs filename, content_type and base64 content.");
    }
    let content: Uint8Array;
    try {
      content = base64Decode(a.content);
    } catch {
      throw badRequest(`The content of ${JSON.stringify(a.filename)} is not valid base64.`);
    }
    return {
      filename: a.filename,
      contentType: a.content_type,
      content,
      disposition: a.disposition ?? "attachment",
      contentId: a.content_id,
    };
  });
}

/** The References header: the given list, ending with In-Reply-To when the list leaves it out. */
function referencesOf(body: SendRequest): string[] {
  const given = body.references ?? [];
  if (!Array.isArray(given)) throw badRequest("references must be a list of message IDs.");
  for (const id of [...given, ...(body.in_reply_to === undefined ? [] : [body.in_reply_to])]) {
    // They are written into the header as given.
    if (typeof id !== "string" || /[\x00-\x1f\x7f]/.test(id)) throw badRequest("in_reply_to and references must be message IDs.");
  }
  return body.in_reply_to && !given.includes(body.in_reply_to) ? [...given, body.in_reply_to] : [...given];
}

/** The message as the Email Sending binding takes it. */
function bindingMessage(f: Fields, body: SendRequest): EmailMessageBuilder {
  const headers: Record<string, string> = {};
  if (body.in_reply_to) headers["In-Reply-To"] = body.in_reply_to;
  if (f.references.length) headers["References"] = f.references.join(" ");
  const text = body.text ?? (body.html === undefined ? " " : undefined);
  // At least one of to, cc and bcc is set (checkRecipients), which the builder type requires.
  return {
    from: forBinding(f.from),
    ...(f.to.length ? { to: f.to.map(forBinding) } : {}),
    ...(f.cc.length ? { cc: f.cc.map(forBinding) } : {}),
    ...(f.bcc.length ? { bcc: f.bcc.map(forBinding) } : {}),
    ...(f.replyTo ? { replyTo: forBinding(f.replyTo) } : {}),
    subject: body.subject,
    ...(text !== undefined ? { text } : {}),
    ...(body.html !== undefined ? { html: body.html } : {}),
    ...(Object.keys(headers).length ? { headers } : {}),
    ...(f.attachments.length ? { attachments: f.attachments.map(bindingAttachment) } : {}),
  } as EmailMessageBuilder;
}

function bindingAttachment(a: ComposeAttachment) {
  return a.disposition === "inline" && a.contentId
    ? { content: a.content, filename: a.filename, type: a.contentType, disposition: "inline" as const, contentId: a.contentId }
    : { content: a.content, filename: a.filename, type: a.contentType, disposition: "attachment" as const };
}

/** Keeps a copy in Sent. The message has already gone, so a failure is logged rather than thrown. */
async function keepSentCopy(
  env: AppEnv,
  mailboxId: string,
  f: Fields,
  body: SendRequest,
  messageId: string,
): Promise<AppendResult | null> {
  try {
    const raw = composeMessage({
      from: f.from,
      to: f.to,
      cc: f.cc,
      bcc: f.bcc,
      replyTo: f.replyTo,
      subject: body.subject,
      text: body.text,
      html: body.html,
      inReplyTo: body.in_reply_to ?? null,
      references: f.references,
      attachments: f.attachments,
      messageId,
    });
    return await saveCopy(env, mailboxId, raw);
  } catch (err) {
    console.error("Could not save the Sent copy", err);
    return null;
  }
}

export async function sendFields(
  env: AppEnv,
  mailbox: MailboxRow,
  body: SendRequest,
  opts: { idempotencyKey: string | null; defaultSaveCopy: boolean },
): Promise<SendResult> {
  const fields = await readFields(env, mailbox, body);
  const messageId = newMessageId(splitAddress(fields.from.address)!.domain);
  const prepared: Prepared = {
    mailbox,
    from: fields.from,
    recipients: fields.recipients,
    subject: body.subject,
    idempotencyKey: opts.idempotencyKey,
    saveCopy: body.save_copy ?? opts.defaultSaveCopy,
    messageId,
  };
  const started = await begin(env, prepared);
  if ("replay" in started) return started.replay;

  let cloudflareIds: string[];
  let sentId: string;
  try {
    const result = await env.EMAIL.send(bindingMessage(fields, body));
    cloudflareIds = [result.messageId];
    // Email Sending writes its own Message-ID. The Sent copy carries the same one, so replies thread with it.
    sentId = parseMessageIds(result.messageId)[0] ?? messageId;
  } catch (err) {
    await mailboxStub(env, mailbox.id).failSend(started.outboundId, fields.recipients.length);
    throw sendingError(err);
  }

  // The message is sent. Failures below must not turn into an error that makes the client send again.
  const sentCopy = prepared.saveCopy ? await keepSentCopy(env, mailbox.id, fields, body, sentId) : null;
  await afterSend(env, mailbox.id, {
    draftId: body.draft_id,
    replyToMessageId: body.reply_to_message_id,
    forwarded: body.forwarded,
  });
  const result: SendResult = {
    outbound_id: started.outboundId,
    cloudflare_message_ids: cloudflareIds,
    dropped: [],
    sent_copy: sentCopy,
  };
  await mailboxStub(env, mailbox.id).completeSend(started.outboundId, result);
  return result;
}

// ---------------------------------------------------------------- raw sends

/** Headers kept when a composed message is sent as is: structural headers, Email Sending's allowlist and X- headers. */
const KEEP_HEADERS = new Set([
  "from",
  "to",
  "cc",
  "subject",
  "date",
  "message-id",
  "mime-version",
  "reply-to",
  "in-reply-to",
  "references",
  "thread-index",
  "thread-topic",
  "list-unsubscribe",
  "list-unsubscribe-post",
  "list-id",
  "list-archive",
  "list-help",
  "list-owner",
  "list-post",
  "list-subscribe",
  "precedence",
  "auto-submitted",
  "content-language",
  "keywords",
  "comments",
  "importance",
  "priority",
  "sensitivity",
  "organization",
  "require-recipient-valid-since",
  "expires",
  "reply-by",
  "archived-at",
]);

function keepHeader(name: string): boolean {
  const lower = name.toLowerCase();
  if (lower.startsWith("content-")) return true;
  if (/^x-[a-z0-9_-]+$/i.test(name)) return true;
  return KEEP_HEADERS.has(lower);
}

/** Fields that RFC 5322 allows once. A second From in particular would go out unchecked. */
const SINGLE_FIELDS = ["From", "Sender", "Reply-To", "To", "Cc", "Subject", "Date", "Message-ID"];

const encoder = new TextEncoder();
const decoder = new TextDecoder();
/** Keeps a byte order mark and refuses bytes that are not UTF-8. */
const strictUtf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function utf8Text(bytes: Uint8Array): string | null {
  try {
    return strictUtf8.decode(bytes);
  } catch {
    return null;
  }
}

interface PreparedRaw {
  /** What is sent: Bcc and refused headers removed, Date and Message-ID added if missing. */
  outgoing: Uint8Array;
  from: string;
  messageId: string;
  subject: string;
}

/** Prepares a composed message for Email Sending. */
export function prepareRaw(raw: Uint8Array): PreparedRaw {
  const bodyStart = findBodyStart(raw, 0, raw.length);
  const headerText = decoder.decode(raw.subarray(0, bodyStart));
  // Some readers end a line at a lone CR, which could hide a second field inside one line.
  if (/\r(?!\n)/.test(headerText)) throw badRequest("The message's header has a carriage return that does not end a line.");
  const fields = parseHeaderFields(headerText);
  const from = checkedFrom(fields);
  const kept = keptHeaderLines(headerText);
  let messageId = parseMessageIds(getHeader(fields, "message-id"))[0] ?? null;
  if (!messageId) {
    messageId = newMessageId(splitAddress(from)?.domain ?? "localhost");
    kept.push(`Message-ID: ${messageId}`);
  }
  if (!getHeader(fields, "date")) kept.push(`Date: ${formatDate(new Date())}`);
  const head = encoder.encode(`${kept.join("\r\n")}\r\n\r\n`);
  const body = raw.subarray(bodyStart);
  const outgoing = new Uint8Array(head.length + body.length);
  outgoing.set(head, 0);
  outgoing.set(body, head.length);
  return { outgoing, from, messageId, subject: getHeader(fields, "subject") ?? "" };
}

/** The message's From address. Refuses a header with two of a field that RFC 5322 allows once, or without exactly one From address. */
function checkedFrom(fields: HeaderField[]): string {
  for (const name of SINGLE_FIELDS) {
    if (getHeaders(fields, name).length > 1) throw badRequest(`The message has more than one ${name} field.`);
  }
  const fromList = parseAddressList(getHeader(fields, "from"));
  if (fromList.length !== 1 || fromList[0]!.group || !fromList[0]!.address) {
    throw badRequest("The message needs exactly one From address.");
  }
  return fromList[0]!.address;
}

/** The header's lines without the blank line that ends it, and without the fields keepHeader leaves out, folded lines included. */
function keptHeaderLines(headerText: string): string[] {
  const lines = headerText.replace(/\r?\n\r?\n$/, "").split(/\r?\n/);
  const kept: string[] = [];
  let keeping = false;
  for (const line of lines) {
    if (line === "") continue;
    if (line[0] === " " || line[0] === "\t") {
      if (keeping) kept.push(line);
      continue;
    }
    const name = line.slice(0, Math.max(line.indexOf(":"), 0)).trim();
    keeping = name !== "" && keepHeader(name);
    if (keeping) kept.push(line);
  }
  return kept;
}

export async function sendRaw(
  env: AppEnv,
  mailbox: MailboxRow,
  raw: Uint8Array,
  opts: {
    recipients: string[];
    idempotencyKey: string | null;
    saveCopy: boolean;
    draftId?: string;
    replyToMessageId?: string;
    forwarded?: boolean;
  },
): Promise<SendResult> {
  if (raw.length > MAX_MESSAGE_BYTES) throw new ApiError(413, "payload_too_large", "The message is larger than 25 MiB.");
  const prepared = prepareRaw(raw);
  const from = await checkFrom(env, mailbox, prepared.from);
  const recipients = checkRecipients(opts.recipients);
  const started = await begin(env, {
    mailbox,
    from: { name: null, address: from },
    recipients,
    subject: prepared.subject,
    idempotencyKey: opts.idempotencyKey,
    saveCopy: opts.saveCopy,
    messageId: prepared.messageId,
  });
  if ("replay" in started) return started.replay;

  let sent: RawSent;
  try {
    sent = await sendRawMime(env, from, recipients, prepared.outgoing);
  } catch (err) {
    await mailboxStub(env, mailbox.id).failSend(started.outboundId, recipients.length);
    throw sendingError(err);
  }

  let sentCopy: AppendResult | null = null;
  if (opts.saveCopy) {
    try {
      sentCopy = await saveCopy(env, mailbox.id, raw);
    } catch (err) {
      console.error("Could not save the Sent copy", err);
    }
  }
  await afterSend(env, mailbox.id, opts);
  const result: SendResult = {
    outbound_id: started.outboundId,
    cloudflare_message_ids: sent.ids,
    // SendResult has no list of its own for recipients Email Sending refused; they were not sent to either.
    dropped: [...sent.dropped, ...sent.failed.map((f) => f.address)],
    sent_copy: sentCopy,
  };
  await mailboxStub(env, mailbox.id).completeSend(started.outboundId, result, sent.failed);
  // The client was told the message went, as a mail app is with SMTP's OK; a notice, as for a bounce, says who did not get it.
  for (const f of sent.failed) {
    await storeFailureNotice(env, mailbox.id, {
      outboundId: started.outboundId,
      sender: from,
      recipient: f.address,
      subject: decodeWords(prepared.subject),
      status: "failed",
      detail: f.detail,
      originalMessageId: prepared.messageId,
    }).catch((err) => console.error("Could not store a failure notice", err));
  }
  return result;
}

interface RawSent {
  ids: string[];
  /** Suppressed recipients that Email Sending left out. */
  dropped: string[];
  /** Recipients Email Sending refused. */
  failed: { address: string; detail: string }[];
}

/**
 * Sends raw MIME: in one REST call when there is an API token, otherwise
 * through the binding. The REST endpoint takes the message as JSON text,
 * which cannot carry bytes that are not UTF-8, such as an 8-bit body in
 * ISO-8859-1; such a message also goes through the binding, which takes
 * the bytes as they are. Throws only when no recipient got the message.
 */
async function sendRawMime(env: AppEnv, from: string, recipients: string[], outgoing: Uint8Array): Promise<RawSent> {
  const account = (await hasApiToken(env)) ? await accountId(env) : null;
  const mime = account ? utf8Text(outgoing) : null;
  if (account && mime !== null) {
    const result = await sendRawRest(env, account, { from, recipients, mime });
    return { ids: [result.message_id], dropped: result.suppressed_recipients ?? [], failed: [] };
  }
  // The binding takes one recipient per call. Each is tried, so one that is refused does not keep the message from the rest.
  const sent: RawSent = { ids: [], dropped: [], failed: [] };
  let firstError: unknown = null;
  for (const rcpt of recipients) {
    try {
      const result = await env.EMAIL.send(new EmailMessage(from, rcpt, new Response(outgoing).body!));
      sent.ids.push(result.messageId);
    } catch (err) {
      firstError ??= err;
      sent.failed.push({ address: rcpt, detail: sendingError(err).text });
    }
  }
  if (sent.ids.length === 0) throw firstError;
  return sent;
}
