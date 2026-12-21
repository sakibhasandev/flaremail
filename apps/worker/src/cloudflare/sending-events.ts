// The flaremail-email-events queue: Email Sending reports what happened to each sent message.

import type { DeliveryReport, JobMessage, Platform } from "@flaremail/core/platform";
import { handleDeliveryReport } from "@flaremail/core/engine";
import { retryDelay } from "@flaremail/core/queues/events";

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

const STATUSES: readonly string[] = [
  "delivered",
  "deferred",
  "bounced",
  "failed",
  "rejected",
  "complained",
] satisfies DeliveryReport["status"][];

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

export async function processSendingEvent(env: Platform, event: SendingEvent): Promise<void> {
  const status = event.type.replace(/^cf\.email\.sending\.message\./, "");
  if (!STATUSES.includes(status)) return;
  const p = event.payload;
  await handleDeliveryReport(
    { providerId: p.messageId, sender: p.sender, recipient: p.recipient, status: status as DeliveryReport["status"], detail: detailOf(p) },
    env,
  );
}

export async function handleSendingEventsBatch(batch: { messages: readonly JobMessage<unknown>[] }, env: Platform): Promise<void> {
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
