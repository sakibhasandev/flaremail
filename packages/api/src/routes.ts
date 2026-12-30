// Every endpoint of the HTTP API, described for the OpenAPI document that the
// API reference at /docs/ shows. apps/web/docs/openapi.ts builds the document
// from this list and from the types that index.ts exports, which type names here
// refer to. The endpoints are in routes/, one file for each part of the API. A
// Worker test (apps/worker/test/openapi.test.ts) checks that they and the
// Worker's routes match, so a new endpoint must be added there too.

import { ACCOUNT_ROUTES } from "./routes/account";
import { AI_ROUTES } from "./routes/ai";
import { CONTACT_ROUTES } from "./routes/contacts";
import { CREDENTIAL_ROUTES } from "./routes/credentials";
import { DOMAIN_ROUTES } from "./routes/domains";
import { FILTER_ROUTES } from "./routes/filters";
import { FOLDER_ROUTES } from "./routes/folders";
import { IMPORT_ROUTES } from "./routes/imports";
import { MESSAGE_ROUTES } from "./routes/messages";
import { PEOPLE_ROUTES } from "./routes/people";
import { PROXY_ROUTES } from "./routes/proxy";
import { SENDING_ROUTES } from "./routes/sending";
import { SETUP_ROUTES } from "./routes/setup";
import { UPDATE_ROUTES } from "./routes/updates";
import { WEBHOOK_ROUTES } from "./routes/webhooks";
import type { RouteDoc } from "./routes/types";

export type * from "./routes/types";

/** What each path parameter means, unless a route says otherwise. */
export const PATH_PARAMS: Record<string, string> = {
  mailbox: "A mailbox ID (`mbx_…`).",
  folder: "A folder's numeric ID, or its role: `inbox`, `drafts`, `sent`, `archive`, `junk` or `trash`.",
  id: "The ID of the item the path names.",
  domain: "A domain ID (`dom_…`).",
  address: "An address ID.",
  user: "A user ID (`usr_…`).",
  picture: "A picture's ID (`pic_…`), from `Mailbox.picture` or a message's `from_picture`.",
  n: "The attachment's index in the message's `attachments`, from 0.",
  pattern: "The sender pattern, URL-encoded: an address such as `someone@example.com`, or `@example.com` for a whole domain.",
};

/** The sections of the API reference, in order. */
export const ROUTE_TAGS: readonly { name: string; description: string }[] = [
  { name: "Account", description: "Who the credential is, and deployment-wide defaults." },
  { name: "Folders", description: "A mailbox's folders and their counters." },
  { name: "Messages", description: "Listing, searching, syncing, reading, changing and storing a mailbox's messages." },
  { name: "Drafts and sending", description: "Saving drafts, sending mail, and each sent message's delivery status." },
  { name: "Live updates", description: "A WebSocket that tells a client when a mailbox changes." },
  { name: "Filters", description: "What happens to mail that matches, as it arrives: which folder or inbox tab it goes to, and whether it is marked read or starred." },
  { name: "Sender lists", description: "Senders whose mail always goes to Junk, or always skips it." },
  { name: "Contacts", description: "People a mailbox wrote to or heard from, to suggest as recipients." },
  { name: "AI", description: "A mailbox's AI features, which run on Workers AI in the deployment's own Cloudflare account. Each is off until an admin turns it on with Update a mailbox (`ai`)." },
  { name: "Imports", description: "Copying mail from another provider over IMAP, or uploading it from export files." },
  { name: "Domains", description: "The domains flaremail receives and sends mail for, and their Cloudflare setup." },
  { name: "Mailboxes", description: "Mailboxes, their limits and usage, and who can open them." },
  { name: "Addresses", description: "The addresses that deliver mail to mailboxes." },
  { name: "Users", description: "The people who can sign in to the web inbox, and their roles." },
  {
    name: "Mail apps",
    description: "The proxy that lets IMAP, POP3 and SMTP mail apps use flaremail: its DNS name, install command, test and updates.",
  },
  {
    name: "Updates",
    description:
      "Which flaremail release the deployment runs, the latest release, the workflow that keeps the owner's copy up to date, and whether the deployment is counted in flaremail's install count.",
  },
  { name: "Credentials", description: "App passwords for mail apps, and API keys. Managed from the web inbox only." },
  { name: "Webhooks", description: "Calls to your own URL when mail arrives or a sent message's delivery status changes." },
  { name: "Setup", description: "First-run setup of a new deployment, used only by the web inbox's setup pages." },
];

export const API_ROUTES: readonly RouteDoc[] = [
  ...ACCOUNT_ROUTES,
  ...FOLDER_ROUTES,
  ...MESSAGE_ROUTES,
  ...SENDING_ROUTES,
  ...FILTER_ROUTES,
  ...CONTACT_ROUTES,
  ...AI_ROUTES,
  ...IMPORT_ROUTES,
  ...DOMAIN_ROUTES,
  ...PEOPLE_ROUTES,
  ...PROXY_ROUTES,
  ...UPDATE_ROUTES,
  ...CREDENTIAL_ROUTES,
  ...WEBHOOK_ROUTES,
  ...SETUP_ROUTES,
];
