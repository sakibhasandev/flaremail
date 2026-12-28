// Sending mail through Cloudflare Email Sending: its binding, and its REST API for a message
// written in full that goes to several recipients.

import { EmailMessage } from "cloudflare:email";
import type { EmailAddress } from "@flaremail/api";
import { ApiError, badRequest } from "@flaremail/core/lib/errors";
import { parseMessageIds } from "@flaremail/core/mail/mime";
import type { MailSender, OutgoingAttachment, OutgoingMessage, SentMime } from "@flaremail/core/platform";
import { accountId, CloudflareApiError, hasApiToken, sendRawRest } from "./api";
import type { CloudflarePlatform } from "./platform";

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

// ---------------------------------------------------------------- a message from fields

function forBinding(a: EmailAddress): string | { email: string; name: string } {
  return a.name ? { email: a.address, name: a.name } : a.address;
}

function bindingAttachment(a: OutgoingAttachment) {
  return a.disposition === "inline" && a.contentId
    ? { content: a.content, filename: a.filename, type: a.contentType, disposition: "inline" as const, contentId: a.contentId }
    : { content: a.content, filename: a.filename, type: a.contentType, disposition: "attachment" as const };
}

/** The message as the Email Sending binding takes it. */
function bindingMessage(m: OutgoingMessage): EmailMessageBuilder {
  // The binding wants a text or an HTML body.
  const text = m.text ?? (m.html === undefined ? " " : undefined);
  // At least one of to, cc and bcc is set (mail/send.ts, checkRecipients), which the builder type requires.
  return {
    from: forBinding(m.from),
    ...(m.to.length ? { to: m.to.map(forBinding) } : {}),
    ...(m.cc.length ? { cc: m.cc.map(forBinding) } : {}),
    ...(m.bcc.length ? { bcc: m.bcc.map(forBinding) } : {}),
    ...(m.replyTo ? { replyTo: forBinding(m.replyTo) } : {}),
    subject: m.subject,
    ...(text !== undefined ? { text } : {}),
    ...(m.html !== undefined ? { html: m.html } : {}),
    ...(Object.keys(m.headers).length ? { headers: m.headers } : {}),
    ...(m.attachments.length ? { attachments: m.attachments.map(bindingAttachment) } : {}),
  } as EmailMessageBuilder;
}

// ---------------------------------------------------------------- a message written in full

/** Keeps a byte order mark and refuses bytes that are not UTF-8. */
const strictUtf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function utf8Text(bytes: Uint8Array): string | null {
  try {
    return strictUtf8.decode(bytes);
  } catch {
    return null;
  }
}

/**
 * Whether the REST API turned the API token away, as against Email Sending refusing the
 * message: the token expired, was rolled, or lacks Email Sending: Edit. Nothing was sent.
 */
function tokenRefused(err: unknown): boolean {
  return err instanceof CloudflareApiError && (err.httpStatus === 401 || err.httpStatus === 403) && !/\bE_[A-Z_]+\b/.test(err.text);
}

/**
 * Sends raw MIME: in one REST call when there is an API token, otherwise
 * through the binding. The REST endpoint takes the message as JSON text,
 * which cannot carry bytes that are not UTF-8, such as an 8-bit body in
 * ISO-8859-1; such a message also goes through the binding, which takes
 * the bytes as they are. So does every message while the API refuses the
 * token: the binding needs none, and mail apps should not stop sending
 * because of a token that only setup needs. Throws only when no recipient
 * got the message.
 */
async function sendRawMime(env: CloudflarePlatform, from: string, recipients: string[], outgoing: Uint8Array): Promise<SentMime> {
  const account = (await hasApiToken(env)) ? await accountId(env) : null;
  const mime = account ? utf8Text(outgoing) : null;
  if (account && mime !== null) {
    try {
      const result = await sendRawRest(env, account, { from, recipients, mime });
      return { ids: [result.message_id], dropped: result.suppressed_recipients ?? [], failed: [] };
    } catch (err) {
      if (!tokenRefused(err)) throw err;
      console.warn("The Cloudflare API refused FLAREMAIL_CF_API_TOKEN for sending; sending through the binding, one recipient at a time", err);
    }
  }
  // The binding takes one recipient per call. Each is tried, so one that is refused does not keep the message from the rest.
  const sent: SentMime = { ids: [], dropped: [], failed: [] };
  let firstError: unknown = null;
  for (const rcpt of recipients) {
    try {
      const result = await env.bindings.EMAIL.send(new EmailMessage(from, rcpt, new Response(outgoing).body!));
      sent.ids.push(result.messageId);
    } catch (err) {
      firstError ??= err;
      sent.failed.push({ address: rcpt, detail: sendingError(err).text });
    }
  }
  if (sent.ids.length === 0) throw firstError;
  return sent;
}

export function emailSending(env: CloudflarePlatform): MailSender {
  return {
    async send(message) {
      try {
        const { messageId } = await env.bindings.EMAIL.send(bindingMessage(message));
        // Email Sending writes its own Message-ID, and calls the message by it.
        return { providerId: messageId, messageId: parseMessageIds(messageId)[0] ?? null };
      } catch (err) {
        throw sendingError(err);
      }
    },
    async sendMime({ from, recipients, mime }) {
      try {
        return await sendRawMime(env, from, recipients, mime);
      } catch (err) {
        throw sendingError(err);
      }
    },
  };
}
