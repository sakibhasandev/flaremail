// Endpoints: sender lists and contacts.

import type { RouteDoc } from "./types";

export const CONTACT_ROUTES: readonly RouteDoc[] = [
  // ---------------------------------------------------------------- sender lists
  {
    method: "GET",
    path: "/v1/mailboxes/:mailbox/senders",
    tag: "Sender lists",
    summary: "List sender rules",
    description: "Every rule, by pattern, in one page.",
    access: "read",
    response: { type: "Page<SenderRule>" },
  },
  {
    method: "POST",
    path: "/v1/mailboxes/:mailbox/senders",
    tag: "Sender lists",
    summary: "Block or allow a sender",
    description:
      "`pattern` is an address, or `@example.com` for a whole domain. Mail from blocked senders goes to Junk; mail from allowed senders skips Junk, except mail that fails DMARC. A rule for the same pattern is replaced.",
    access: "manage",
    body: { type: "CreateSenderRuleRequest" },
    response: { type: "SenderRule", status: 201 },
  },
  {
    method: "DELETE",
    path: "/v1/mailboxes/:mailbox/senders/:pattern",
    tag: "Sender lists",
    summary: "Remove a sender rule",
    description: "`404` when there is no rule for the pattern.",
    access: "manage",
  },

  // ---------------------------------------------------------------- contacts
  {
    method: "GET",
    path: "/v1/mailboxes/:mailbox/contacts",
    tag: "Contacts",
    summary: "Suggest recipients",
    description:
      "People the mailbox wrote to or heard from, kept from its own mail, as the web inbox suggests them while you type a recipient: the To, Cc and Bcc of mail in Sent, and the sender of mail in other folders but Drafts, Junk and Trash. Addresses that take no replies, such as `no-reply@` or `mailer-daemon@`, are left out. The best first: those written to often and lately, then those heard from. Without `q`, the best of all of them. One page; `next_cursor` is always null.",
    access: "read",
    query: [
      {
        name: "q",
        type: "string",
        description:
          "What was typed: matches the start of the address (`sakib@n`), or each word starting a word of the name or address (`hasan s` matches \"Sakib Hasan\"), ignoring case and accents.",
      },
      { name: "limit", type: "integer", description: "At most this many; default 20, at most 1000." },
    ],
    response: { type: "Page<Contact>" },
  },

];
