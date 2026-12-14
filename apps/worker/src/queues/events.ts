// The flaremail-events queue: webhook fan-out and delivery, mailbox purges, embedding the
// spam filter's examples, and keeping search by meaning's indexes up to date.

import type { WebhookEvent } from "@flaremail/api";
import type { AppEnv } from "../env";
import { embedSpamExamples } from "../ai/examples";
import { dropSearchIndex, indexMailbox } from "../ai/meaning";
import { db } from "../directory/db";
import { getWebhook, matchingWebhooks, type WebhookRow } from "../directory/directory";
import { hmacSha256Hex } from "../lib/crypto";

export type EventsMessage =
  /** An event to send to every matching webhook. */
  | { kind: "event"; event: WebhookEvent; domain_ids: string[] }
  /** One webhook call. Retried with a delay when the receiver fails. */
  | { kind: "deliver"; webhook_id: string; event: WebhookEvent }
  /** Delete a deleted mailbox's raw messages from R2, one page at a time. */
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

async function purgeMailbox(env: AppEnv, mailboxId: string): Promise<boolean> {
  const list = await env.MESSAGES.list({ prefix: `mailboxes/${mailboxId}/`, limit: 1000 });
  if (list.objects.length) await env.MESSAGES.delete(list.objects.map((o) => o.key));
  return list.truncated;
}

export async function handleEventsBatch(batch: MessageBatch<EventsMessage>, env: AppEnv): Promise<void> {
  for (const msg of batch.messages) {
    const body = msg.body;
    try {
      if (body.kind === "event") {
        const hooks = await matchingWebhooks(db(env), body.event.type, body.event.mailbox_id, body.domain_ids);
        if (hooks.length) {
          await env.EVENTS.sendBatch(
            hooks.map((h) => ({ body: { kind: "deliver", webhook_id: h.id, event: body.event } as EventsMessage })),
          );
        }
        msg.ack();
      } else if (body.kind === "deliver") {
        const hook = await getWebhook(db(env), body.webhook_id);
        if (!hook) {
          msg.ack();
          continue;
        }
        if (await deliverWebhook(hook, body.event, msg.attempts)) msg.ack();
        else msg.retry({ delaySeconds: retryDelay(msg.attempts) });
      } else if (body.kind === "purge_mailbox") {
        if (await purgeMailbox(env, body.mailbox_id)) {
          await env.EVENTS.send({ kind: "purge_mailbox", mailbox_id: body.mailbox_id });
        }
        msg.ack();
      } else if (body.kind === "spam_examples") {
        const done = await embedSpamExamples(env, body.mailbox_id);
        if (done === "failed") {
          msg.retry({ delaySeconds: retryDelay(msg.attempts) });
          continue;
        }
        if (done === "more") await env.EVENTS.send({ kind: "spam_examples", mailbox_id: body.mailbox_id });
        msg.ack();
      } else if (body.kind === "search_index") {
        const done = await indexMailbox(env, body.mailbox_id);
        if (done === "failed") {
          msg.retry({ delaySeconds: retryDelay(msg.attempts) });
          continue;
        }
        if (done === "more") await env.EVENTS.send({ kind: "search_index", mailbox_id: body.mailbox_id });
        msg.ack();
      } else if (body.kind === "drop_search_index") {
        await dropSearchIndex(env, body.index);
        msg.ack();
      } else {
        msg.ack();
      }
    } catch (err) {
      console.error("events queue message failed", err);
      msg.retry({ delaySeconds: retryDelay(msg.attempts) });
    }
  }
}
