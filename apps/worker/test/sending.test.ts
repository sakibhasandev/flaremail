// Sending through the binding, and the delivery events Email Sending reports back.

import { beforeAll, describe, expect, it } from "vitest";
import { createMessageBatch, getQueueResult, createExecutionContext } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import type { Mailbox, OutboundMessage, Page, MessageSummary, SendResult } from "@flaremail/api";
import worker from "../src/index";
import type { Bindings } from "../src/cloudflare/bindings";
import type { SendingEvent } from "../src/cloudflare/sending-events";
import { aliceMailbox, deliver, json, mime, web } from "./helpers";

let mailbox: Mailbox;

beforeAll(async () => {
  ({ mailbox } = await aliceMailbox());
});

const mb = () => `/v1/mailboxes/${mailbox.id}`;

function event(type: string, messageId: string, recipient: string, extra: Partial<SendingEvent["payload"]> = {}): SendingEvent {
  return {
    type: `cf.email.sending.message.${type}`,
    source: { type: "email.sending", domain: "example.com" },
    payload: { eventId: crypto.randomUUID(), messageId, sender: "alice@example.com", recipient, subject: "Hello", ...extra },
  };
}

async function consume(events: SendingEvent[]) {
  const batch = createMessageBatch(
    "flaremail-email-events",
    events.map((body, i) => ({ id: `m${i}`, timestamp: new Date(), attempts: 1, body })),
  );
  const ctx = createExecutionContext();
  await worker.queue(batch as MessageBatch<unknown>, env as unknown as Bindings);
  return getQueueResult(batch, ctx);
}

describe("sending", () => {
  let sent: SendResult;

  it("sends JSON messages, keeps a Sent copy and replays retries", async () => {
    const body = { from: "alice@example.com", to: ["bob@sender.test", "carol@sender.test"], subject: "Hello", text: "Hi both" };
    const request = () =>
      exports.default.fetch(
        new Request(`http://localhost${mb()}/send`, {
          method: "POST",
          headers: { Origin: "http://localhost", "Content-Type": "application/json", "Idempotency-Key": "k1" },
          body: JSON.stringify(body),
        }),
      );
    sent = await json<SendResult>(request());
    expect(sent.cloudflare_message_ids.length).toBeGreaterThan(0);
    expect(sent.sent_copy).not.toBeNull();
    const again = await json<SendResult>(request());
    expect(again.outbound_id).toBe(sent.outbound_id);

    const sentFolder = await json<Page<MessageSummary>>(web(`${mb()}/messages?folder=sent`));
    expect(sentFolder.items).toHaveLength(1);
    expect(sentFolder.items[0]!.flags).toContain("\\Seen");
  });

  it("saves the Sent copy under the Message-ID it was sent with, so replies join its conversation", async () => {
    const copy = (await json<Page<MessageSummary>>(web(`${mb()}/messages?folder=sent`))).items[0]!;
    const sentAs = sent.cloudflare_message_ids[0]!;
    expect(copy.message_id).toBe(sentAs);
    const reply = mime([
      "From: Bob <bob@sender.test>",
      "To: alice@example.com",
      "Subject: Re: Hello",
      "Message-ID: <bob-reply@sender.test>",
      `In-Reply-To: ${sentAs}`,
      `References: ${sentAs}`,
      "",
      "Hi Alice",
      "",
    ]);
    expect(await deliver(reply, "bob@sender.test", "alice@example.com")).toBeNull();
    const inbox = await json<Page<MessageSummary>>(web(`${mb()}/messages?folder=inbox`));
    expect(inbox.items.find((m) => m.subject === "Re: Hello")!.thread_id).toBe(copy.thread_id);
  });

  it("records deliveries and bounces per recipient, and tells the sender about a bounce once", async () => {
    const id = sent.cloudflare_message_ids[0]!;
    const result = await consume([
      event("delivered", id, "bob@sender.test", { delivery: { status: "250", smtpResponse: "250 OK" } }),
      event("bounced", id, "carol@sender.test", { bounce: { type: "hard", reason: "550 no such user" }, terminal: true }),
      event("bounced", id, "carol@sender.test", { bounce: { type: "hard", reason: "550 no such user" }, terminal: true }),
    ]);
    expect(result.retryMessages).toEqual([]);

    const outbound = await json<Page<OutboundMessage>>(web(`${mb()}/outbound`));
    const statuses = Object.fromEntries(outbound.items[0]!.recipients.map((r) => [r.address, r.status]));
    expect(statuses).toEqual({ "bob@sender.test": "delivered", "carol@sender.test": "bounced" });

    const inbox = await json<Page<MessageSummary>>(web(`${mb()}/messages?folder=inbox`));
    const notices = inbox.items.filter((m) => m.subject.startsWith("Undelivered"));
    expect(notices).toHaveLength(1);
    expect(notices[0]!.snippet).toContain("carol@sender.test");
  });

  it("ignores events for messages it did not send, once the send would have been recorded", async () => {
    // Email Sending can report before the mailbox has recorded the send, so a new event that
    // matches nothing comes back for a few minutes (test/mail-audit.test.ts).
    const old = { ...event("bounced", "unknown-id", "dave@sender.test"), metadata: { eventTimestamp: new Date(Date.now() - 10 * 60 * 1000).toISOString() } };
    const result = await consume([old]);
    expect(result.retryMessages).toEqual([]);
    const fresh = { ...event("bounced", "unknown-id", "dave@sender.test"), metadata: { eventTimestamp: new Date().toISOString() } };
    expect((await consume([fresh])).retryMessages).toHaveLength(1);
  });
});
