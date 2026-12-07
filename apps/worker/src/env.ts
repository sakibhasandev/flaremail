import type { MailImport } from "./import/job";
import type { Mailbox } from "./mailbox/mailbox";
import type { EventsMessage } from "./queues/events";

/** The Worker's bindings, with the types that `wrangler types` cannot know. */
export interface AppEnv extends Omit<Env, "MAILBOX" | "IMPORTS" | "EVENTS"> {
  MAILBOX: DurableObjectNamespace<Mailbox>;
  IMPORTS: DurableObjectNamespace<MailImport>;
  EVENTS: Queue<EventsMessage>;
  /** Secret. A Cloudflare API token for domain setup and raw sending. Optional. */
  CF_API_TOKEN?: string;
  /** Local development only: treats requests to http://localhost as signed in with this address. */
  DEV_AUTH_EMAIL?: string;
  /** The Worker's name, for routing rules. Defaults to "flaremail". */
  WORKER_NAME?: string;
}

export function mailboxStub(env: AppEnv, mailboxId: string): DurableObjectStub<Mailbox> {
  return env.MAILBOX.getByName(mailboxId);
}
