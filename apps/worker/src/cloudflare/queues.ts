// The Worker consumes two queues (wrangler.jsonc): flaremail's own jobs, and the events Email
// Sending publishes. A batch says only which queue it came from, by name.

import type { JobMessage } from "@flaremail/core/platform";
import type { EventsMessage } from "@flaremail/core/queues/events";

/** flaremail's jobs: webhooks, mailbox purges, embedding (packages/core/src/queues/events.ts). */
export const JOBS_QUEUE = "flaremail-events";
/** What became of sent mail, from the event subscriptions that domain setup creates (sending-events.ts). */
export const EMAIL_EVENTS_QUEUE = "flaremail-email-events";

/** A batch's messages, by the consumer they are for. */
interface SortedBatch {
  jobs: JobMessage<EventsMessage>[];
  sendingEvents: JobMessage<unknown>[];
  /** The queue has neither of the names above, so its messages were told apart by their shape. */
  unknownQueue: boolean;
}

/** One of flaremail's jobs always has a `kind`. An Email Sending event has a `type` and a `payload`, and none. */
function isSendingEvent(body: unknown): boolean {
  if (!body || typeof body !== "object") return false;
  const b = body as { kind?: unknown; type?: unknown; payload?: unknown };
  return typeof b.kind !== "string" && typeof b.type === "string" && typeof b.payload === "object" && b.payload !== null;
}

/**
 * Decides which consumer each message of a batch is for. A queue with one of the two names is
 * taken at its word. One with another name, such as a queue an owner renamed, has its messages
 * told apart one by one: handing a whole batch of delivery events to the jobs' consumer would
 * acknowledge them all as jobs of a kind it does not know, and the bounces would be lost
 * without a word.
 */
export function sortBatch(queue: string, messages: readonly JobMessage<unknown>[]): SortedBatch {
  if (queue === EMAIL_EVENTS_QUEUE) return { jobs: [], sendingEvents: [...messages], unknownQueue: false };
  if (queue === JOBS_QUEUE) return { jobs: messages as JobMessage<EventsMessage>[], sendingEvents: [], unknownQueue: false };
  const sendingEvents = messages.filter((m) => isSendingEvent(m.body));
  const jobs = messages.filter((m) => !isSendingEvent(m.body)) as JobMessage<EventsMessage>[];
  return { jobs, sendingEvents, unknownQueue: true };
}
