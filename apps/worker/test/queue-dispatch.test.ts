// Which consumer a queue's batch goes to (src/cloudflare/queues.ts): by the queue's name, and
// for a queue with another name, message by message, so that Email Sending's events are never
// acknowledged as jobs of a kind flaremail does not know.

import { afterEach, describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:workers";
import worker from "../src/index";
import type { Bindings } from "../src/cloudflare/bindings";
import { EMAIL_EVENTS_QUEUE, JOBS_QUEUE, sortBatch } from "../src/cloudflare/queues";

afterEach(() => {
  vi.restoreAllMocks();
});

const message = (body: unknown) => ({ id: "m", timestamp: new Date(), body, attempts: 1, ack: vi.fn(), retry: vi.fn() });

/** A bounce as Email Sending publishes it, for a message no mailbox sent. */
const bounce = () =>
  message({
    type: "cf.email.sending.message.bounced",
    source: { type: "email.sending", domain: "example.com" },
    payload: { eventId: "evt_1", messageId: "<unknown@example.com>", sender: "nobody@unknown.test", recipient: "bob@elsewhere.test" },
    metadata: { eventTimestamp: "2026-01-01T00:00:00Z" },
  });
/** A job of a kind this version does not know, which the jobs' consumer acknowledges. */
const job = () => message({ kind: "from_a_newer_version" });

describe("a queue's batch", () => {
  it("goes whole to the consumer its queue's name stands for", () => {
    const messages = [bounce(), job()];
    expect(sortBatch(EMAIL_EVENTS_QUEUE, messages)).toEqual({ jobs: [], sendingEvents: messages, unknownQueue: false });
    expect(sortBatch(JOBS_QUEUE, messages)).toEqual({ jobs: messages, sendingEvents: [], unknownQueue: false });
  });

  it("from a queue with another name is told apart by its messages' shape", () => {
    const [event, own, odd] = [bounce(), job(), message("neither")];
    expect(sortBatch("renamed", [event, own, odd])).toEqual({ jobs: [own, odd], sendingEvents: [event], unknownQueue: true });
    // A job stays a job whatever else it carries.
    const both = message({ kind: "deliver", type: "x", payload: {} });
    expect(sortBatch("renamed", [both]).jobs).toEqual([both]);
  });

  it("from a renamed queue reaches both consumers, and the Worker says which queue it was", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const messages = [bounce(), job()];
    const batch = { queue: "my-email-events", messages } as unknown as MessageBatch<unknown>;
    await worker.queue(batch, env as unknown as Bindings);
    for (const m of messages) {
      expect(m.ack).toHaveBeenCalledTimes(1);
      expect(m.retry).not.toHaveBeenCalled();
    }
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('the queue "my-email-events"'));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("1 from Email Sending, 1 of flaremail's own"));
  });

  it("from a queue flaremail knows is handled without a word", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const messages = [bounce()];
    await worker.queue({ queue: EMAIL_EVENTS_QUEUE, messages } as unknown as MessageBatch<unknown>, env as unknown as Bindings);
    expect(messages[0]!.ack).toHaveBeenCalledTimes(1);
    expect(warn).not.toHaveBeenCalledWith(expect.stringContaining("neither"));
  });
});
