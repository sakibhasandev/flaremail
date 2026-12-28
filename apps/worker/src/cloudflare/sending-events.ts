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

/**
 * How long after an event an unmatched one is brought back. The mailbox records a message's ID
 * only after Email Sending has answered and the Sent copy is stored, and Email Sending can
 * report a rejection or a failure before that. An event still unmatched after this long is for
 * mail something else sent from the address, and is dropped.
 */
const UNMATCHED_WINDOW_MS = 5 * 60 * 1000;
/** For an event without a readable time: how many tries stand in for the window (30, 60 and 120 seconds apart). */
const UNMATCHED_ATTEMPTS = 4;

/** Whether an event no mailbox matched is new enough that the send may not be recorded yet. */
function mayStillMatch(event: SendingEvent, attempts: number): boolean {
  const at = Date.parse(event.metadata?.eventTimestamp ?? "");
  if (Number.isNaN(at)) return attempts < UNMATCHED_ATTEMPTS;
  return Date.now() - at < UNMATCHED_WINDOW_MS;
}

/** Applies an event. Returns false for one that no mailbox has a record of sending; the caller decides whether to bring it back. */
export async function processSendingEvent(env: Platform, event: SendingEvent): Promise<boolean> {
  const status = event.type.replace(/^cf\.email\.sending\.message\./, "");
  if (!STATUSES.includes(status)) return true;
  const p = event.payload;
  const outcome = await handleDeliveryReport(
    { providerId: p.messageId, sender: p.sender, recipient: p.recipient, status: status as DeliveryReport["status"], detail: detailOf(p) },
    env,
  );
  return outcome !== "unmatched";
}

export async function handleSendingEventsBatch(batch: { messages: readonly JobMessage<unknown>[] }, env: Platform): Promise<void> {
  for (const msg of batch.messages) {
    try {
      const body = msg.body as SendingEvent;
      if (body && typeof body === "object" && typeof body.type === "string" && body.payload) {
        if (!(await processSendingEvent(env, body)) && mayStillMatch(body, msg.attempts)) {
          msg.retry({ delaySeconds: retryDelay(msg.attempts) });
          continue;
        }
      }
      msg.ack();
    } catch (err) {
      console.error("email event failed", err);
      msg.retry({ delaySeconds: retryDelay(msg.attempts) });
    }
  }
}
