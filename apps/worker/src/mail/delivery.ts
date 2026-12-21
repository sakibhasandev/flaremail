// What happened to each sent message, as the service that sent it reports. Each report is
// matched to the mailbox that sent the message.

import type { WebhookEvent, WebhookEventType } from "@flaremail/api";
import type { DeliveryReport, Platform } from "../platform";
import { resolveRecipient } from "../directory/directory";
import { deliveryAddress } from "../lib/address";
import { randomId } from "../lib/crypto";
import { storeFailureNotice } from "./notice";
import type { EventsMessage } from "../queues/events";

const WEBHOOK_TYPES: Record<DeliveryReport["status"], WebhookEventType | null> = {
  delivered: "message.delivered",
  deferred: null,
  bounced: "message.bounced",
  failed: "message.failed",
  rejected: "message.failed",
  complained: "message.complained",
};

export async function applyDeliveryReport(env: Platform, report: DeliveryReport): Promise<void> {
  const { status, detail } = report;
  const sender = deliveryAddress(report.sender);
  if (!sender) return;
  const recipient = await resolveRecipient(env.db, sender.local, sender.domain);
  if (!recipient) return;
  // A shared address feeds several mailboxes; the one that recorded the message ID sent it.
  for (const mailbox of recipient.mailboxes) {
    const stub = env.mailboxes.get(mailbox.id);
    const result = await stub.applyDeliveryEvent({
      cloudflare_message_id: report.providerId,
      recipient: report.recipient,
      status,
      detail,
    });
    if (!result.matched) continue;

    if (result.notify_failure) {
      // Stored with a key of its own, so that a retry after a failure here still stores it, and only once.
      await storeFailureNotice(env, mailbox.id, {
        outboundId: result.outbound_id,
        sender: `${sender.local}@${sender.domain}`,
        recipient: report.recipient,
        subject: result.subject,
        status,
        detail,
        originalMessageId: result.original_message_id,
      });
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
          recipient: report.recipient,
          subject: result.subject,
          detail,
        },
      };
      const msg: EventsMessage = {
        kind: "event",
        event: webhookEvent,
        // The domain the message was sent from, not every domain of the mailbox: another domain's
        // admin hears nothing of mail sent from this one.
        domain_ids: [recipient.domain.id],
      };
      await env.jobs.send(msg);
    }
    return;
  }
}
