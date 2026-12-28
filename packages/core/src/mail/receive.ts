// Mail arriving: called once for each recipient of a message (engine.ts, receiveEmail).

import type { WebhookEvent } from "@flaremail/api";
import type { IncomingEmail, Platform } from "../platform";
import { arrivalAnswers } from "../ai/arrival";
import { resolveRecipient, type MailboxRow, type Recipient } from "../directory/directory";
import { aiSettings } from "../ai/settings";
import { deliveryAddress } from "../lib/address";
import { randomId, sha256Hex } from "../lib/crypto";
import type { EventsMessage } from "../queues/events";
import { junkFromAuthResults, readAuthResults } from "./auth-results";
import { categorize } from "./categories";
import { indexMessage, putRaw } from "./ingest";
import { getHeader, type ParsedMessage } from "./mime";

/**
 * What makes two deliveries the same message: its Message-ID, the From,
 * Date and Subject its sender wrote, and its body. A retry by the sending
 * server, or a message to two of a mailbox's addresses, carries all of
 * them unchanged; only the trace fields that Email Routing adds above
 * them differ, and those are left out. The Message-ID alone would let
 * anyone who guesses one, such as a notification's, send a message of
 * their own first and have the real one dropped as a duplicate.
 *
 * A message without a Message-ID is keyed on all of its bytes, trace fields
 * included. Without one, a device that sends the same alert again sends a
 * new message that differs from the last only in those fields.
 */
async function deliveryKey(raw: Uint8Array, parsed: ParsedMessage): Promise<string> {
  const field = (name: string) => getHeader(parsed.fields, name)?.trim() ?? "";
  if (!field("message-id")) return `sha:${await sha256Hex(raw)}`;
  const body = await sha256Hex(raw.subarray(parsed.bodyStart));
  const id = [field("message-id"), field("from"), field("date"), field("subject"), body].join("\n");
  return `msg:${await sha256Hex(id)}`;
}

/** The active mailboxes that mail to `to` goes to, or why Email Routing should refuse it. */
async function findTargets(
  env: Platform,
  to: string,
): Promise<{ rcpt: { local: string; domain: string }; recipient: Recipient; targets: MailboxRow[] } | { reject: string }> {
  const rcpt = deliveryAddress(to);
  if (!rcpt) return { reject: "Bad recipient address" };
  const recipient = await resolveRecipient(env.db, rcpt.local, rcpt.domain);
  if (!recipient || recipient.mailboxes.length === 0) return { reject: "No such user here" };
  const targets = recipient.mailboxes.filter((m) => m.status === "active");
  if (targets.length === 0) return { reject: "Mailbox disabled" };
  return { rcpt, recipient, targets };
}

export async function handleEmail(message: IncomingEmail, env: Platform): Promise<void> {
  const found = await findTargets(env, message.to);
  if ("reject" in found) {
    message.reject(found.reject);
    return;
  }
  const { rcpt, recipient, targets } = found;

  // The stream can be read only once.
  const raw = new Uint8Array(await new Response(message.raw).arrayBuffer());
  const ai = targets.map((m) => ({ id: m.id, ai: aiSettings(m.ai) }));
  const { parsed, index, search, links } = await indexMessage(raw, { links: ai.some((t) => t.ai.spam_filter || t.ai.smart_tabs) });
  const auth = readAuthResults(parsed.fields, env.inbound.authServId);
  const junk = junkFromAuthResults(auth);
  const dedupeKey = await deliveryKey(raw, parsed);
  const sender = (index.from?.address ?? message.from).toLowerCase();
  const receivedAt = Date.now();
  // Mailboxes with an AI feature on, and only those, have the message read by Workers AI or key details' patterns.
  const answers = await arrivalAnswers(
    env,
    ai,
    {
      dedupe_key: dedupeKey,
      sender,
      junk,
      refs: index.in_reply_to ? [...index.references, index.in_reply_to] : index.references,
      category: categorize({ header: index.header, from: index.from?.address ?? null, subject: index.subject }),
    },
    () => ({ parsed, index, search, links, auth }),
  );

  let full = 0;
  let failure: { error: unknown } | null = null;
  const events: EventsMessage[] = [];
  for (const mailbox of targets) {
    // An address can feed several mailboxes. One that fails must not keep the message from
    // those after it, on this try and on every later one: each is tried, and the first failure
    // is thrown once all were.
    try {
      const key = await putRaw(env, mailbox.id, raw);
      const answer = answers.get(mailbox.id);
      const result = await env.mailboxes.get(mailbox.id).deliver({
        r2_key: key,
        size: raw.length,
        received_at: receivedAt,
        index,
        search,
        dedupe_key: dedupeKey,
        sender,
        junk,
        quota_bytes: mailbox.quota_bytes,
        spam: answer?.spam,
        tab: answer?.tab,
        details: answer?.details,
      });
      if (result.status !== "stored") await env.files.delete(key);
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
            ...(result.ai && { ai: result.ai }),
          },
        };
        events.push({ kind: "event", event, domain_ids: [recipient.domain.id] });
      }
    } catch (error) {
      if (targets.length > 1) console.warn("Could not deliver to one of an address's mailboxes", mailbox.id, error);
      failure ??= { error };
    }
  }
  // Also when a mailbox failed: the mailboxes that have the message by then treat the sending
  // server's next try as a duplicate, which sends no event.
  await queueEvents(env, events);
  // The handler throws and Cloudflare answers with a temporary failure, so the sending server
  // retries later. An R2 object without an index row is removed by the daily sweep.
  if (failure) throw failure.error;
  if (full === targets.length) message.reject("Mailbox full");
}

/** Queues the message.received events for webhooks. */
async function queueEvents(env: Platform, events: EventsMessage[]): Promise<void> {
  if (!events.length) return;
  try {
    await env.jobs.sendBatch(events);
  } catch (err) {
    // The message is stored; a lost webhook must not make the sender retry.
    console.error("Could not queue message.received events", err);
  }
}
