// Sending mail, saving drafts, and what became of what was sent.

import type { Id, Millis } from "./common";
import type { AppendResult, EmailAddress } from "./messages";

export interface SendAttachment {
  filename: string;
  content_type: string;
  /** Base64. */
  content: string;
  disposition?: "attachment" | "inline";
  content_id?: string;
}

/** `POST …/send` with a JSON body. For raw MIME, send `Content-Type: message/rfc822` instead. */
export interface SendRequest {
  /** Must be an address that points at this mailbox. */
  from: string | EmailAddress;
  to?: (string | EmailAddress)[];
  cc?: (string | EmailAddress)[];
  bcc?: (string | EmailAddress)[];
  subject: string;
  text?: string;
  html?: string;
  reply_to?: string | EmailAddress;
  in_reply_to?: string;
  references?: string[];
  attachments?: SendAttachment[];
  /** A draft in this mailbox to delete once the message is sent. */
  draft_id?: Id;
  /** Mark this message `\Answered` (or `$Forwarded` with `forwarded`) once sent. */
  reply_to_message_id?: Id;
  forwarded?: boolean;
  /** Save a copy in Sent. Defaults to true, except for the proxy, whose mail apps save their own. */
  save_copy?: boolean;
}

export interface SendResult {
  outbound_id: number;
  /** IDs that Email Sending returned, used to match delivery events. */
  cloudflare_message_ids: string[];
  /**
   * Recipients the message did not go to: ones Email Sending dropped because they
   * are suppressed, and ones it refused. Each refused recipient is recorded as
   * failed, and the sender gets a failure notice. A send that reaches no recipient
   * fails instead.
   */
  dropped: string[];
  sent_copy: AppendResult | null;
}

export type SaveDraftRequest = Omit<
  SendRequest,
  "draft_id" | "save_copy" | "from"
> & {
  from?: string | EmailAddress;
  /** A draft to replace. */
  replace_id?: Id;
};

export type DeliveryStatus =
  | "sending"
  | "sent"
  | "delivered"
  | "deferred"
  | "bounced"
  | "failed"
  | "rejected"
  | "complained";

export interface OutboundMessage {
  id: number;
  subject: string;
  created_at: Millis;
  updated_at: Millis;
  cloudflare_message_ids: string[];
  sent_message_id: Id | null;
  recipients: { address: string; status: DeliveryStatus; detail: string | null }[];
}

export const MAX_RECIPIENTS = 50;
