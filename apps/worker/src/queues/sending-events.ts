// The flaremail-email-events queue: Email Sending reports what happened to
// each sent message. Each event is matched to the mailbox that sent it.

import type { WebhookEvent, WebhookEventType } from "@flaremail/api";
import { mailboxStub, type AppEnv } from "../env";
import { domainIdsOfMailbox, resolveRecipient } from "../directory/directory";
import { db } from "../directory/db";
import { deliveryAddress } from "../lib/address";
import { randomId } from "../lib/crypto";
import { composeFailureNotice } from "../mail/compose";
import { indexMessage, putRaw } from "../mail/ingest";
import type { DeliveryEventInput } from "../mailbox/types";
import { retryDelay, type EventsMessage } from "./events";

/** The shape Email Sending publishes (event schema version 1). */
export interface SendingEvent {
  type: string;
  source: { type: string; zoneId?: string; domain?: string };
  payload: {
    eventId: string;
    messageId: string;
    sender: string;
    recipient: string;
    subject?: string;
    terminal?: boolean;
    delivery?: { status?: string; smtpResponse?: string };
    bounce?: { type?: string; reason?: string };
    failure?: { reason?: string };
    rejection?: { reason?: string; detail?: string };
    complaint?: { type?: string };
  };
  metadata?: { eventTimestamp?: string };
}

const WEBHOOK_TYPES: Record<string, WebhookEventType | null> = {
  delivered: "message.delivered",
  deferred: null,
  bounced: "message.bounced",
  failed: "message.failed",
  rejected: "message.failed",
  complained: "message.complained",
};

function detailOf(p: SendingEvent["payload"]): string | null {
  return (
    p.delivery?.smtpResponse ??
    p.bounce?.reason ??
    p.rejection?.detail ??
    p.rejection?.reason ??
    p.failure?.reason ??
    (p.complaint ? `complaint: ${p.complaint.type ?? "abuse"}` : null)
  );
}

export async function processSendingEvent(env: AppEnv, event: SendingEvent): Promise<void> {
  const status = event.type.replace(/^cf\.email\.sending\.message\./, "") as DeliveryEventInput["status"];
  if (!(status in WEBHOOK_TYPES)) return;
  const p = event.payload;
  const sender = deliveryAddress(p.sender);
  if (!sender) return;
  const recipient = await resolveRecipient(db(env), sender.local, sender.domain);
  // A shared address feeds several mailboxes; the one that recorded the message ID sent it.
  for (const mailbox of recipient?.mailboxes ?? []) {
    const stub = mailboxStub(env, mailbox.id);
    const detail = detailOf(p);
    const result = await stub.applyDeliveryEvent({
      cloudflare_message_id: p.messageId,
      recipient: p.recipient,
      status,
      detail,
    });
    if (!result.matched) continue;

    if (result.notify_failure) {
      // A person using a mail app sees that the message did not arrive.
      const raw = composeFailureNotice({
        to: `${sender.local}@${sender.domain}`,
        domain: sender.domain,
        recipient: p.recipient,
        subject: result.subject,
        status,
        detail,
        originalMessageId: result.original_message_id,
      });
      const { index, search } = await indexMessage(raw);
      const key = await putRaw(env, mailbox.id, raw);
      await stub.append({ r2_key: key, size: raw.length, received_at: Date.now(), index, search, folder: "inbox", flags: [] });
    }

    const type = WEBHOOK_TYPES[status];
    if (type) {
      const webhookEvent: WebhookEvent = {
        id: randomId("evt"),
        type,
        created_at: Date.now(),
        mailbox_id: mailbox.id,
        data: {
          outbound_id: result.outbound_id,
          ...(result.sent_message_id ? { message_id: result.sent_message_id } : {}),
          recipient: p.recipient,
          subject: result.subject,
          detail,
        },
      };
      const msg: EventsMessage = {
        kind: "event",
        event: webhookEvent,
        domain_ids: await domainIdsOfMailbox(db(env), mailbox.id),
      };
      await env.EVENTS.send(msg);
    }
    return;
  }
}

export async function handleSendingEventsBatch(batch: MessageBatch<unknown>, env: AppEnv): Promise<void> {
  for (const msg of batch.messages) {
    try {
      const body = msg.body as SendingEvent;
      if (body && typeof body === "object" && typeof body.type === "string" && body.payload) {
        await processSendingEvent(env, body);
      }
      msg.ack();
    } catch (err) {
      console.error("email event failed", err);
      msg.retry({ delaySeconds: retryDelay(msg.attempts) });
    }
  }
}
