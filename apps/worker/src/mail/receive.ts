// The email() handler: Email Routing calls it once for each recipient.

import type { WebhookEvent } from "@flaremail/api";
import { mailboxStub, type AppEnv } from "../env";
import { resolveRecipient } from "../directory/directory";
import { db } from "../directory/db";
import { deliveryAddress } from "../lib/address";
import { randomId, sha256Hex } from "../lib/crypto";
import type { EventsMessage } from "../queues/events";
import { junkFromAuthResults, readCloudflareAuthResults } from "./auth-results";
import { indexMessage, putRaw } from "./ingest";

export async function handleEmail(message: ForwardableEmailMessage, env: AppEnv): Promise<void> {
  const rcpt = deliveryAddress(message.to);
  if (!rcpt) {
    message.setReject("Bad recipient address");
    return;
  }
  const recipient = await resolveRecipient(db(env), rcpt.local, rcpt.domain);
  if (!recipient || recipient.mailboxes.length === 0) {
    message.setReject("No such user here");
    return;
  }
  const targets = recipient.mailboxes.filter((m) => m.status === "active");
  if (targets.length === 0) {
    message.setReject("Mailbox disabled");
    return;
  }

  // The stream can be read only once.
  const raw = new Uint8Array(await new Response(message.raw).arrayBuffer());
  const { parsed, index, search } = await indexMessage(raw);
  const junk = junkFromAuthResults(readCloudflareAuthResults(parsed.fields));
  const dedupeKey = index.message_id ? `mid:${index.message_id}` : `sha:${await sha256Hex(raw)}`;
  const sender = (index.from?.address ?? message.from).toLowerCase();
  const receivedAt = Date.now();

  let full = 0;
  const events: EventsMessage[] = [];
  for (const mailbox of targets) {
    // If anything below throws, the handler throws and Cloudflare answers
    // with a temporary failure, so the sending server retries later. An R2
    // object without an index row is removed by the daily sweep.
    const key = await putRaw(env, mailbox.id, raw);
    const result = await mailboxStub(env, mailbox.id).deliver({
      r2_key: key,
      size: raw.length,
      received_at: receivedAt,
      index,
      search,
      dedupe_key: dedupeKey,
      sender,
      junk,
      quota_bytes: mailbox.quota_bytes,
    });
    if (result.status !== "stored") await env.MESSAGES.delete(key);
    if (result.status === "full") full++;
    if (result.status === "stored") {
      const event: WebhookEvent = {
        id: randomId("evt"),
        type: "message.received",
        created_at: receivedAt,
        mailbox_id: mailbox.id,
        data: {
          message_id: result.id,
          folder_id: result.folder_id,
          from: index.from,
          to: index.to,
          recipient: `${rcpt.local}@${rcpt.domain}`,
          subject: index.subject,
        },
      };
      events.push({ kind: "event", event, domain_ids: [recipient.domain.id] });
    }
  }
  if (full === targets.length) {
    message.setReject("Mailbox full");
    return;
  }
  if (events.length) {
    try {
      await env.EVENTS.sendBatch(events.map((body) => ({ body })));
    } catch (err) {
      // The message is stored; a lost webhook must not make the sender retry.
      console.error("Could not queue message.received events", err);
    }
  }
}
