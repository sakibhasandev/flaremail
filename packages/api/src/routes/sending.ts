// Endpoints: drafts, sending, and live updates of a mailbox.

import { CURSOR, LIMIT } from "./shared";
import type { RouteDoc } from "./types";

export const SENDING_ROUTES: readonly RouteDoc[] = [
  // ---------------------------------------------------------------- drafts and sending
  {
    method: "POST",
    path: "/v1/mailboxes/:mailbox/drafts",
    tag: "Drafts and sending",
    summary: "Save a draft",
    description:
      "Composes a message and stores it in Drafts, flagged `\\Draft` and `\\Seen`. Nothing is sent. `from` defaults to the mailbox's first address and must be one of its addresses (`400` otherwise). `replace_id` deletes the previous version, if it is a draft.",
    access: "manage",
    body: { type: "SaveDraftRequest" },
    response: { type: "AppendResult", status: 201 },
  },
  {
    method: "POST",
    path: "/v1/mailboxes/:mailbox/send",
    tag: "Drafts and sending",
    summary: "Send a message",
    description: [
      "Takes one of two bodies:",
      "",
      "- JSON (`SendRequest`): composes and sends a message. Saves a copy to Sent unless `save_copy: false`. `draft_id` deletes that draft (only a message in Drafts or flagged `\\Draft`). `reply_to_message_id` marks the original `\\Answered`, or `$Forwarded` with `forwarded: true`; sending a reopened draft marks its original the same way, found from its `In-Reply-To` or `References`. `400` for an invalid address in any recipient field or `reply_to`, or an invalid `in_reply_to` or `references`.",
      "- A raw message (`Content-Type: message/rfc822`): sent as written to the `rcpt` envelope recipients. `Bcc` and header fields Email Sending does not take are removed, and `Date` and `Message-ID` are added when missing. `400` when a field that may appear once (From, Sender, Reply-To, To, Cc, Subject, Date, Message-ID) appears twice, when the header has a bare CR, or when From is not exactly one address. No Sent copy by default for proxy tokens, since mail apps keep their own.",
      "",
      "`From` must be one of the mailbox's addresses (`403 sender_not_allowed`). At most 50 recipients and 25 MiB. Each mailbox has a daily limit counted per recipient (`429 send_limit_reached`). Send an `Idempotency-Key` header to make retries safe: a repeated key returns the first result, or `409` while the first attempt is still running. `dropped` lists recipients the message did not go to.",
    ].join("\n"),
    access: "send",
    query: [
      {
        name: "rcpt",
        type: "string",
        repeated: true,
        description: "Raw messages only, and required for them: an envelope recipient.",
      },
      {
        name: "save_copy",
        type: "boolean",
        description:
          "Raw messages only: whether to save a copy to Sent. Default true, except for proxy tokens. JSON bodies use `save_copy` in the body instead.",
      },
    ],
    headers: [
      {
        name: "Idempotency-Key",
        type: "string",
        description: "Any string unique to this message. A retry with the same key returns the first result instead of sending again.",
      },
    ],
    body: {
      type: "SendRequest",
      description: "A `SendRequest`, or a raw message with `Content-Type: message/rfc822`.",
      alternatives: [{ contentType: "message/rfc822", description: "A raw message, sent to the `rcpt` recipients." }],
    },
    response: { type: "SendResult" },
  },
  {
    method: "GET",
    path: "/v1/mailboxes/:mailbox/outbound",
    tag: "Drafts and sending",
    summary: "List sent messages and delivery status",
    description:
      "Each message sent from the mailbox, newest first, with each recipient's delivery status: `sending`, `sent`, `delivered`, `deferred`, `bounced`, `failed`, `rejected` or `complained`.",
    access: "read",
    query: [LIMIT, CURSOR],
    response: { type: "Page<OutboundMessage>" },
  },

  // ---------------------------------------------------------------- live updates
  {
    method: "GET",
    path: "/v1/mailboxes/:mailbox/events",
    tag: "Live updates",
    summary: "Watch a mailbox for changes",
    description: [
      "Upgrades to a WebSocket (`426` without `Upgrade: websocket`). The server sends `LiveEvent` messages as JSON text: `hello` once it connects, then `changed` whenever the mailbox changes.",
      "",
      "```json",
      '{ "type": "hello", "modseq": 18 }',
      '{ "type": "changed", "modseq": 19, "folder_ids": [1], "folders_changed": false }',
      "```",
      "",
      "Send the text `ping` about every 30 seconds to get `pong` back. After a `changed` event, fetch `GET …/messages?since_modseq=` with the last value you processed.",
    ].join("\n"),
    access: "read",
    response: { status: 101, description: "Switching Protocols: the connection is now a WebSocket." },
  },

];
