import type { MailImport } from "./import/job";
import type { Mailbox } from "./mailbox/mailbox";
import type { EventsMessage } from "./queues/events";

/** The Worker's bindings, with the types that `wrangler types` cannot know. */
export interface AppEnv extends Omit<Env, "MAILBOX" | "IMPORTS" | "EVENTS"> {
  MAILBOX: DurableObjectNamespace<Mailbox>;
  IMPORTS: DurableObjectNamespace<MailImport>;
  EVENTS: Queue<EventsMessage>;
  /** Secret. The Cloudflare API token that flaremail sets itself up with, and sends raw MIME with. */
  FLAREMAIL_CF_API_TOKEN?: string;
  /**
   * Local development only: another address for the Cloudflare API, such as the stand-in that
   * `pnpm dev:setup` runs (scripts/dev-cloudflare.mjs). Unset, it is https://api.cloudflare.com/client/v4.
   */
  FLAREMAIL_CF_API_URL?: string;
  /**
   * Local development only: treats requests to the web hostname as signed in with this address,
   * when the web hostname is `localhost` or a name under it, such as webmail.flaremail.localhost.
   */
  DEV_AUTH_EMAIL?: string;
  /** The Worker's name, for routing rules. Defaults to "flaremail". */
  WORKER_NAME?: string;
}

export function mailboxStub(env: AppEnv, mailboxId: string): DurableObjectStub<Mailbox> {
  return env.MAILBOX.getByName(mailboxId);
}
