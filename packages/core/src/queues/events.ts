// The flaremail-events queue: webhook fan-out and delivery, mailbox purges, embedding the
// spam filter's examples, and keeping search by meaning's indexes up to date.

import type { WebhookEvent } from "@flaremail/api";
import type { JobMessage, Platform } from "../platform";
import { embedSpamExamples } from "../ai/examples";
import { dropSearchIndex, indexMailbox } from "../ai/meaning";
import { getMailbox, getWebhook, matchingWebhooks, type WebhookRow } from "../directory/directory";
import { hmacSha256Hex } from "../lib/crypto";
import { deletePictures } from "../pictures";

export type EventsMessage =
  /** An event to send to every matching webhook. */
  | { kind: "event"; event: WebhookEvent; domain_ids: string[] }
  /** One webhook call. Retried with a delay when the receiver fails. */
  | { kind: "deliver"; webhook_id: string; event: WebhookEvent }
  /** Delete a deleted mailbox's raw messages from R2, one page at a time, and its picture. */
  | { kind: "purge_mailbox"; mailbox_id: string }
  /** Embed the spam examples a mailbox is waiting on (docs/ai-features.md, 4.2). */
  | { kind: "spam_examples"; mailbox_id: string }
  /** Embed a mailbox's mail that its search index lacks, and delete deleted mail's vectors (docs/ai-features.md, 4.9). */
  | { kind: "search_index"; mailbox_id: string }
  /** Delete a search index that a mailbox no longer uses: search by meaning was turned off, or the mailbox deleted. */
  | { kind: "drop_search_index"; index: string };

const WEBHOOK_TIMEOUT = 10_000;

export function retryDelay(attempts: number): number {
  return Math.min(30 * 2 ** Math.max(attempts - 1, 0), 3600);
}

export async function signWebhook(secret: string, body: string, timestamp: number): Promise<string> {
  return `t=${timestamp},v1=${await hmacSha256Hex(secret, `${timestamp}.${body}`)}`;
}

async function deliverWebhook(webhook: WebhookRow, event: WebhookEvent, attempt: number): Promise<boolean> {
  const body = JSON.stringify(event);
  const timestamp = Math.floor(Date.now() / 1000);
  try {
    const res = await fetch(webhook.url, {
      method: "POST",
      redirect: "manual",
      signal: AbortSignal.timeout(WEBHOOK_TIMEOUT),
      headers: {
        "Content-Type": "application/json",
        "User-Agent": "flaremail-webhooks",
        "Flaremail-Event": event.type,
        "Flaremail-Delivery": `${event.id}:${attempt}`,
        "Flaremail-Signature": await signWebhook(webhook.signing_secret, body, timestamp),
      },
      body,
    });
    await res.body?.cancel();
    return res.ok;
  } catch {
    return false;
  }
}

/**
 * Deletes a deleted mailbox's object, stored messages and picture, a part at a time; true while
 * there is more. Deleting a mailbox queues this before it starts, so that this finishes the
 * work if that request stops part way, and a mailbox still in the directory is left alone.
 */
async function purgeMailbox(env: Platform, mailboxId: string): Promise<boolean> {
  if (await getMailbox(env.db, mailboxId)) return false;
  await env.mailboxes.get(mailboxId).destroy();
  const list = await env.files.list({ prefix: `mailboxes/${mailboxId}/`, limit: 1000 });
  if (list.files.length) await env.files.delete(list.files.map((f) => f.key));
  if (list.cursor !== undefined) return true;
  await deletePictures(env, mailboxId);
  return false;
}

/** Does what a message asks. False when it should be tried again later. */
async function run(env: Platform, body: EventsMessage, attempts: number): Promise<boolean> {
  switch (body.kind) {
    case "event": {
      const hooks = await matchingWebhooks(env.db, body.event.type, body.event.mailbox_id, body.domain_ids);
      if (hooks.length) {
        await env.jobs.sendBatch(hooks.map((h) => ({ kind: "deliver", webhook_id: h.id, event: body.event })));
      }
      return true;
    }
    case "deliver": {
      // A webhook deleted since is not called.
      const hook = await getWebhook(env.db, body.webhook_id);
      return !hook || (await deliverWebhook(hook, body.event, attempts));
    }
    case "purge_mailbox":
      if (await purgeMailbox(env, body.mailbox_id)) await env.jobs.send({ kind: "purge_mailbox", mailbox_id: body.mailbox_id });
      return true;
    case "spam_examples":
    case "search_index": {
      // Each job embeds part of the mailbox's mail; one with more to do queues the next part.
      const done = await (body.kind === "spam_examples" ? embedSpamExamples : indexMailbox)(env, body.mailbox_id);
      if (done === "more") await env.jobs.send({ kind: body.kind, mailbox_id: body.mailbox_id });
      return done !== "failed";
    }
    case "drop_search_index":
      await dropSearchIndex(env, body.index);
      return true;
    default:
      // A kind this version does not know, such as one queued by a newer version before a
      // rollback. Trying again would not help, so it is dropped, but not silently.
      console.warn(`Dropped an events queue message of an unknown kind: ${String((body as { kind?: unknown }).kind)}`);
      return true;
  }
}

export async function handleEventsBatch(batch: { messages: readonly JobMessage<EventsMessage>[] }, env: Platform): Promise<void> {
  for (const msg of batch.messages) {
    try {
      if (await run(env, msg.body, msg.attempts)) msg.ack();
      else msg.retry({ delaySeconds: retryDelay(msg.attempts) });
    } catch (err) {
      console.error("events queue message failed", err);
      msg.retry({ delaySeconds: retryDelay(msg.attempts) });
    }
  }
}
