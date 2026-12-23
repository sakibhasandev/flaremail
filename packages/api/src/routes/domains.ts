// Endpoints: domains, mailboxes and addresses.

import { ADDRESS_ID_OR_ADDRESS, DOMAIN_ID_OR_NAME } from "./shared";
import type { RouteDoc } from "./types";

export const DOMAIN_ROUTES: readonly RouteDoc[] = [
  // ---------------------------------------------------------------- domains
  {
    method: "GET",
    path: "/v1/domains",
    tag: "Domains",
    summary: "List domains",
    description:
      "The domains the caller administers (every domain for the owner), with their setup steps and warnings, in one page. Callers who administer none get an empty list.",
    access: "admin",
    response: { type: "Page<Domain>" },
  },
  {
    method: "POST",
    path: "/v1/domains",
    tag: "Domains",
    summary: "Add a domain",
    description:
      "`mode: \"api\"`, the default when the Worker has `FLAREMAIL_CF_API_TOKEN`, turns on Email Routing and Email Sending for the domain through the Cloudflare API; each step's outcome is in `setup`, and anything left to do by hand in `warnings`. `manual` only records the domain. `409` when it is already added.",
    access: "owner",
    body: { type: "CreateDomainRequest" },
    response: { type: "Domain", status: 201 },
  },
  {
    method: "GET",
    path: "/v1/domains/:domain",
    tag: "Domains",
    summary: "Get a domain",
    access: "admin",
    params: DOMAIN_ID_OR_NAME,
    response: { type: "Domain" },
  },
  {
    method: "PATCH",
    path: "/v1/domains/:domain",
    tag: "Domains",
    summary: "Set a domain's catch-all mailbox",
    description:
      "Sets the mailbox that gets mail for addresses on the domain that do not exist, or `null` for none. A domain admin can choose only a mailbox they manage.",
    access: "admin",
    params: DOMAIN_ID_OR_NAME,
    body: { type: "UpdateDomainRequest" },
    response: { type: "Domain" },
  },
  {
    method: "POST",
    path: "/v1/domains/:domain/setup",
    tag: "Domains",
    summary: "Run a domain's setup again",
    description: "For example after fixing a problem that setup reported. Returns the domain with the new outcome.",
    access: "owner",
    params: DOMAIN_ID_OR_NAME,
    body: {
      optional: true,
      description:
        "`{}`, or `{ \"mode\": \"api\" }` or `{ \"mode\": \"manual\" }`. Without `mode`, `api` when the Worker has `FLAREMAIL_CF_API_TOKEN`.",
    },
    response: { type: "Domain" },
  },
  {
    method: "DELETE",
    path: "/v1/domains/:domain",
    tag: "Domains",
    summary: "Remove a domain",
    description:
      "Removes the domain and its addresses, and turns off the Email Routing rules flaremail made for them. Mailboxes stay.",
    access: "owner",
    params: DOMAIN_ID_OR_NAME,
  },
  {
    method: "GET",
    path: "/v1/cloudflare/zones",
    tag: "Domains",
    summary: "List Cloudflare zones",
    description:
      "The zones the Worker's `FLAREMAIL_CF_API_TOKEN` can see, in one page, for choosing a domain to add. `added` marks those that are already flaremail domains.",
    access: "owner",
    response: { type: "Page<CloudflareZone>" },
  },

  // ---------------------------------------------------------------- mailboxes
  {
    method: "GET",
    path: "/v1/mailboxes",
    tag: "Mailboxes",
    summary: "List mailboxes",
    description: "The mailboxes the credential can open, or with `scope=admin` those it administers, in one page.",
    access: "any",
    query: [
      {
        name: "scope",
        type: "string",
        values: ["admin"],
        description: "`admin` lists the mailboxes the caller administers instead: every mailbox for the owner, otherwise those whose addresses are all on domains they administer.",
      },
    ],
    response: { type: "Page<Mailbox>" },
  },
  {
    method: "POST",
    path: "/v1/mailboxes",
    tag: "Mailboxes",
    summary: "Create a mailbox",
    description:
      "Creates a mailbox with its first `address`, on a domain the caller administers. `409` when the address exists; `+` is not allowed in local parts. `quota_bytes` and `daily_send_limit` (0 to 100,000; 0 receives only) default to the deployment's defaults; only the owner can give a quota above the default, or unlimited storage (`null`) when the default has a quota. `user_ids` are the people who can open it. `ai` turns AI features on or off, such as `{\"spam_filter\": true, \"smart_tabs\": true}`; those left out come from the defaults' `mailbox_ai`.",
    access: "admin",
    body: { type: "CreateMailboxRequest" },
    response: { type: "Mailbox", status: 201 },
  },
  {
    method: "GET",
    path: "/v1/mailboxes/:mailbox",
    tag: "Mailboxes",
    summary: "Get a mailbox",
    description:
      "The mailbox with its usage (storage, messages, sends today) and the IDs of the people who can open it. For callers who can open the mailbox or administer it; others get `404`.",
    access: "any",
    response: { type: "MailboxDetail" },
  },
  {
    method: "PATCH",
    path: "/v1/mailboxes/:mailbox",
    tag: "Mailboxes",
    summary: "Update a mailbox",
    description:
      "Changes its name, status, quota, daily send limit (0 to 100,000; 0 receives only), the people who can open it (`user_ids` replaces the list), or its AI features (`ai`, such as `{\"spam_filter\": true}`; features left out keep their setting; see Get AI settings for what each does). A `disabled` mailbox refuses new mail, sending and mail apps' sign-ins. Only the owner can raise a quota above both its current value and the deployment's default, or lift it. A domain admin manages a mailbox only when all its addresses are on domains they administer; others get `404`.",
    access: "admin",
    body: { type: "UpdateMailboxRequest" },
    response: { type: "Mailbox" },
  },
  {
    method: "DELETE",
    path: "/v1/mailboxes/:mailbox",
    tag: "Mailboxes",
    summary: "Delete a mailbox",
    description:
      "Deletes the mailbox, all its mail and the addresses that delivered only to it, and stops its imports. This cannot be undone. A domain admin can delete a mailbox only when all its addresses are on domains they administer; others get `404`.",
    access: "admin",
  },
  {
    method: "PUT",
    path: "/v1/mailboxes/:mailbox/picture",
    tag: "Mailboxes",
    summary: "Set a mailbox's picture",
    description:
      "The body is the image itself: PNG, JPEG or WebP, up to 1 MiB (`413` above that). It is stored and served as it is, so send a square one, without details in its metadata that should stay private. It replaces any earlier picture, and `Mailbox.picture` gets a new ID. For callers with `manage` on the mailbox, which everyone who can open it in the web inbox has, and for its admins; others get `404`.",
    access: "manage",
    body: {
      contentType: "image/png",
      description: "The image's bytes.",
      alternatives: [{ contentType: "image/jpeg" }, { contentType: "image/webp" }],
    },
    response: { type: "Mailbox" },
  },
  {
    method: "DELETE",
    path: "/v1/mailboxes/:mailbox/picture",
    tag: "Mailboxes",
    summary: "Remove a mailbox's picture",
    description: "The web inbox shows the colored initial again. Callers are the same as for setting it.",
    access: "manage",
  },
  {
    method: "GET",
    path: "/v1/pictures/:picture",
    tag: "Mailboxes",
    summary: "Get a picture",
    description:
      "The image that `Mailbox.picture` or a message's `from_picture` names. `404` once it has been replaced or removed.",
    access: "any",
    response: { contentType: "image/*", description: "The image, as `image/png`, `image/jpeg` or `image/webp`." },
  },

  // ---------------------------------------------------------------- addresses
  {
    method: "GET",
    path: "/v1/addresses",
    tag: "Addresses",
    summary: "List addresses",
    description: "Addresses on the domains the caller administers (every address for the owner), in one page.",
    access: "admin",
    query: [
      { name: "domain", type: "string", description: "Only this domain's addresses: a domain ID or name." },
      { name: "mailbox", type: "string", description: "Only the addresses that deliver to this mailbox ID." },
    ],
    response: { type: "Page<Address>" },
  },
  {
    method: "POST",
    path: "/v1/addresses",
    tag: "Addresses",
    summary: "Add an address",
    description:
      "An address on a domain the caller administers, delivering to one or more mailboxes; a domain admin can point it only at mailboxes they manage. `+` is not allowed in local parts: `name+tag@` always delivers to `name@`. `409` when the address exists.",
    access: "admin",
    body: { type: "CreateAddressRequest" },
    response: { type: "Address", status: 201 },
  },
  {
    method: "PATCH",
    path: "/v1/addresses/:address",
    tag: "Addresses",
    summary: "Change where an address delivers",
    description: "`mailbox_ids` replaces the list, and must name at least one mailbox. A domain admin can choose only mailboxes they manage.",
    access: "admin",
    params: ADDRESS_ID_OR_ADDRESS,
    body: { type: "UpdateAddressRequest" },
    response: { type: "Address" },
  },
  {
    method: "DELETE",
    path: "/v1/addresses/:address",
    tag: "Addresses",
    summary: "Remove an address",
    description: "Removes the address, and its Email Routing rule if it had one. The mailboxes stay.",
    access: "admin",
    params: ADDRESS_ID_OR_ADDRESS,
  },

];
