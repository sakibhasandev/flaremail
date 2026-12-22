// Webhooks, and the live updates of a mailbox.

import type { MessageAi } from "./ai";
import type { Id, Millis } from "./common";
import type { EmailAddress } from "./messages";
import type { ScopeType } from "./people";

export type WebhookEventType =
  | "message.received"
  | "message.delivered"
  | "message.bounced"
  | "message.failed"
  | "message.complained";

export const WEBHOOK_EVENT_TYPES: readonly WebhookEventType[] = [
  "message.received",
  "message.delivered",
  "message.bounced",
  "message.failed",
  "message.complained",
];

export interface Webhook {
  id: Id;
  scope_type: ScopeType;
  scope_id: Id | null;
  url: string;
  events: WebhookEventType[];
  created_at: Millis;
}

export interface CreateWebhookRequest {
  url: string;
  scope_type: ScopeType;
  scope_id?: Id | null;
  events: WebhookEventType[];
}

export interface CreateWebhookResponse {
  webhook: Webhook;
  /** Shown once. Verify calls with HMAC-SHA256 over `<timestamp>.<body>`. */
  signing_secret: string;
}

/**
 * The body of a webhook call. Delivered with the headers
 * `Flaremail-Event`, `Flaremail-Delivery` and
 * `Flaremail-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<body>">`.
 */
export interface WebhookEvent {
  id: string;
  type: WebhookEventType;
  created_at: Millis;
  mailbox_id: Id;
  data: {
    message_id?: Id;
    folder_id?: number;
    outbound_id?: number;
    from?: EmailAddress | null;
    to?: EmailAddress[];
    recipient?: string;
    subject?: string;
    detail?: string | null;
    /** `message.received`: what the mailbox's AI features worked out, when any ran on the message. */
    ai?: MessageAi;
  };
}

/** Messages on the live-updates WebSocket. */
export type LiveEvent =
  | { type: "hello"; modseq: number }
  | { type: "changed"; modseq: number; folder_ids: number[]; folders_changed: boolean };
