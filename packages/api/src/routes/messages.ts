// Endpoints: messages.

import { CURSOR, MESSAGE_ID } from "./shared";
import type { RouteDoc } from "./types";

export const MESSAGE_ROUTES: readonly RouteDoc[] = [
  {
    method: "GET",
    path: "/v1/mailboxes/:mailbox/messages",
    tag: "Messages",
    summary: "List, search or sync messages",
    description: [
      "What it returns depends on the query. The first of these parameters present decides:",
      "",
      "- `since_modseq`: `MessageChanges`, the messages added, changed or removed anywhere in the mailbox since that counter value. `resync: true` means the value is too old (removals are kept 30 days) or one change touched more than 10,000 messages: reload everything. Changes made together (one modseq) always come in the same answer, so it can hold more than `limit`. While `more` is true, ask again with the returned `modseq`.",
      "- `uids`: `Page<MessageIndexEntry>` for a UID set in `folder`, in ascending UID order. Reads only the index, never message bodies.",
      "- `q`: `Page<MessageSummary>` from full-text search, newest first, or with `sort=relevance` the best matches first.",
      "- `thread`: `Page<MessageSummary>` with every message in a conversation, across folders, oldest first. Up to 500, in one page: the oldest, or with `newest=1` the newest.",
      "- None of them: `Page<MessageSummary>` of `folder`, newest first.",
      "",
      "Folder and search pages carry `attachment_preview` (the first five attachments' names and types) on messages with attachments, and `list_unsubscribe` (what `POST …/unsubscribe` would do) on mail with a `List-Unsubscribe` header.",
    ].join("\n"),
    access: "read",
    query: [
      {
        name: "folder",
        type: "string",
        description:
          "A folder's ID or role. For a folder list, default `inbox`; `all` lists every folder but Junk and Trash, as Gmail's All Mail does. With `q`, searches only that folder. Required with `uids`.",
      },
      {
        name: "is",
        type: "string",
        values: ["unread", "read", "starred", "unstarred"],
        description:
          "Folder lists only. With `group=thread` it applies to conversations: `unread` lists those with any unread message, `read` those with none. `folder=all&is=starred` is Gmail's Starred.",
      },
      {
        name: "category",
        type: "string",
        description:
          "Folder lists only. Comma-separated categories to include: `social`, `promotions`, `updates`, `forums`, `purchases`, and `primary` for mail in none.",
      },
      {
        name: "group",
        type: "string",
        values: ["thread"],
        description:
          "Folder lists only. `thread` lists one row per conversation, as Gmail's conversation view does: the conversation's newest message in the list, with `conversation` set (`count`, the `ids` an action on the row should act on, `unread`, `flagged`, `senders`).",
      },
      {
        name: "q",
        type: "string",
        description:
          "Full-text search over sender, recipients, subject and body. Supports `from:`, `to:`, `cc:`, `subject:`, `body:`, `\"exact phrases\"`, and as in Gmail `OR` in capitals between two terms for either one; words match as prefixes, and accents are ignored. Narrow it as in Gmail with `in:` (`inbox`, `sent`, `drafts`, `archive`, `junk` or `spam`, `trash`, `anywhere`), `label:` (a folder's name in lower case, spaces and `/` as `-`), `is:` (`unread`, `read`, `starred`, `unstarred`), `category:` (`primary` or a category), `has:attachment`, `after:` and `before:` a day (`2026/01/31`, or seconds since 1970; `after:` includes the day, `before:` stops at its start; `newer:` and `older:` mean the same), and `newer_than:` and `older_than:` a span (`7d`, `2w`, `6m`, `1y`); these work without words too. Junk and Trash are left out unless the query or `folder` names them.",
      },
      {
        name: "tz",
        type: "string",
        description: "With `q`: the IANA time zone, such as `Europe/Berlin`, that `after:` and `before:` days are in. Default UTC.",
      },
      {
        name: "sort",
        type: "string",
        values: ["newest", "relevance"],
        description:
          "With `q`. `newest` (the default): newest first, every match. `relevance`: the best matches first, by the full-text index's own ranking (the subject counts most, then the sender), up to its best 200; with `semantic_search` on, also messages that are about what the words describe without containing them, ranked together by reciprocal rank fusion. Search by meaning skips queries with an exact phrase or a field such as `from:`, and the operators narrow what it finds as they narrow the rest. It sees mail a few minutes after it arrives.",
      },
      { name: "thread", type: "string", description: "A message's `thread_id`: lists every message in that conversation." },
      {
        name: "newest",
        type: "string",
        values: ["1"],
        description: "With `thread`: of a conversation with more than 500 messages, lists the newest 500 instead of the oldest.",
      },
      { name: "uids", type: "string", description: "An IMAP UID set within `folder`, such as `1:*` or `1:40,42`." },
      {
        name: "fields",
        type: "string",
        description:
          "With `uids`: comma-separated index fields to add to each entry: `header` (the raw header block), `structure` (the MIME tree, with byte offsets) and `envelope`.",
      },
      { name: "changed_since", type: "integer", description: "With `uids`: only messages whose `modseq` is higher (CONDSTORE)." },
      {
        name: "since_modseq",
        type: "integer",
        description: "A counter value, such as the `modseq` of the last answer or `changed` event: returns `MessageChanges` since then.",
      },
      {
        name: "limit",
        type: "integer",
        description:
          "How many messages a page holds. Default 50, at most 500. With `uids`, default 1000, at most 5000. With `since_modseq`, default 500, at most 2000.",
      },
      CURSOR,
    ],
    response: {
      type: "Page<MessageSummary>",
      description: "`Page<MessageSummary>`; with `uids`, `Page<MessageIndexEntry>`; with `since_modseq`, `MessageChanges`.",
    },
  },
  {
    method: "POST",
    path: "/v1/mailboxes/:mailbox/messages",
    tag: "Messages",
    summary: "Store a raw message",
    description:
      "Stores a message in a folder as given, as IMAP APPEND does. Nothing is sent. `413` over 25 MiB, `507` when the mailbox is over its quota.",
    access: "manage",
    query: [
      { name: "folder", type: "string", required: true, description: "The folder to store it in: its ID or role." },
      {
        name: "flags",
        type: "string",
        description: "Comma-separated flags to give it, such as `\\Seen,\\Flagged`.",
      },
      {
        name: "received_at",
        type: "integer",
        description: "When it arrived (IMAP's INTERNALDATE), in milliseconds since the epoch. Default: now.",
      },
    ],
    body: { contentType: "message/rfc822", description: "The raw message (RFC 5322)." },
    response: { type: "AppendResult", status: 201 },
  },
  {
    method: "POST",
    path: "/v1/mailboxes/:mailbox/messages/batch",
    tag: "Messages",
    summary: "Change many messages",
    description: [
      "Actions:",
      "",
      "- `flags`: changes flags by `flags` (`add`, `remove` or `set`).",
      "- `move`, `copy`: to `to_folder_id`. A moved message keeps its `id`; a copy gets a new one. Each item has `new_id` and `new_uid`, and the result `dest_uid_validity`, for UIDPLUS.",
      "- `delete`: deletes permanently.",
      "- `expunge`: deletes the selected messages that have `\\Deleted`, or, with only `folder_id`, every such message in that folder.",
      "- `categorize`: moves messages to another inbox tab: `category` is a category, or `primary` for none. Each item has its `previous_category`, for Undo. IMAP sees no change.",
      "",
      "Select messages by `ids` (at most 5000), or by `folder_id` plus `uids`; an API key without `read` selects by `ids` only. With `unchanged_since` (CONDSTORE), messages changed since that modseq are skipped and listed in `modified`.",
    ].join("\n"),
    access: "manage",
    body: { type: "BatchRequest" },
    response: { type: "BatchResult" },
  },
  {
    method: "GET",
    path: "/v1/mailboxes/:mailbox/messages/:id",
    tag: "Messages",
    summary: "Get a message",
    description:
      "The message with its decoded headers, text, HTML, attachments, Cloudflare's SPF, DKIM and DMARC results, and `unsubscribe`: how to leave the list it came from (from `List-Unsubscribe`, or else a link in the body), or `null`. The HTML is not sanitized: sanitize it before showing it. Reading a message does not mark it `\\Seen`.",
    access: "read",
    params: MESSAGE_ID,
    response: { type: "MessageDetail" },
  },
  {
    method: "POST",
    path: "/v1/mailboxes/:mailbox/messages/:id/unsubscribe",
    tag: "Messages",
    summary: "Unsubscribe from a mailing list",
    description:
      "Asks the sender to stop, as Gmail's Unsubscribe does. With RFC 8058 one-click, flaremail posts the request itself (`one_click`); with a `mailto:` link, it sends the email from the address the message came to (`email`), which counts toward the daily send limit; otherwise the sender only has a page (`website`, with its `url`) for the reader to finish on. After `one_click` or `email`, the message gets the `$Unsubscribed` keyword. `409` when the message gives no way to unsubscribe. An API key needs `read` as well as `send`.",
    access: "send",
    params: MESSAGE_ID,
    response: { type: "UnsubscribeResult" },
  },
  {
    method: "GET",
    path: "/v1/mailboxes/:mailbox/messages/:id/raw",
    tag: "Messages",
    summary: "Get the raw message",
    description:
      "The message as stored, byte for byte. Supports one range, `Range: bytes=a-b`, `bytes=a-` or `bytes=-n`, answered with `206 Partial Content`: with the byte offsets in a `MimePart` (from `fields=structure`), a client can fetch one part. A range that starts past the end gets `416`; any other `Range`, such as several ranges, is ignored and the whole message sent.",
    access: "read",
    params: MESSAGE_ID,
    headers: [{ name: "Range", type: "string", description: "`bytes=a-b` for part of the message, such as one MIME part." }],
    response: { contentType: "message/rfc822", description: "The message." },
    others: [
      { status: 206, contentType: "message/rfc822", description: "The bytes asked for with `Range`." },
      { status: 416, description: "The range starts past the end of the message." },
    ],
  },
  {
    method: "GET",
    path: "/v1/mailboxes/:mailbox/remote",
    tag: "Messages",
    summary: "Load a message's remote image",
    description:
      "For the web inbox only: an image that a message links to, fetched by the Worker, which follows its redirects without the reader's cookies and does not pass on the reader's IP address. Anything but an image, a URL on this install's own hosts, or more than 25 MiB is refused with an empty answer. `404` on other hostnames.",
    access: "read",
    query: [{ name: "url", type: "string", description: "The http or https URL from the message.", required: true }],
    response: { contentType: "image/*", description: "The image, with the type the remote server gave it." },
    internal: true,
  },
  {
    method: "GET",
    path: "/v1/mailboxes/:mailbox/messages/:id/attachments/:n",
    tag: "Messages",
    summary: "Download an attachment",
    description:
      "Attachment `n`, decoded, as `application/octet-stream` with its file name in `Content-Disposition`. Its real content type is in the `X-Flaremail-Content-Type` header.",
    access: "read",
    params: MESSAGE_ID,
    query: [
      {
        name: "inline",
        type: "string",
        values: ["1"],
        description:
          "`1` serves PNG, JPEG, GIF, WebP and AVIF images inline, with their own content type. Other attachments still come as `application/octet-stream`.",
      },
    ],
    response: {
      contentType: "application/octet-stream",
      description: "The attachment's content.",
      headers: {
        "X-Flaremail-Content-Type": "The attachment's own content type, such as `application/pdf`.",
        "Content-Disposition": "`attachment` (or `inline`) with the file name.",
      },
    },
  },
  {
    method: "PATCH",
    path: "/v1/mailboxes/:mailbox/messages/:id",
    tag: "Messages",
    summary: "Update a message",
    description:
      "Changes its flags, moves it to `folder_id`, or both. A moved message keeps its `id` and gets a new `uid`. `details_feedback` says whether its key details were right; `wrong` removes them. Returns the message as it is now; to an API key without `read`, only its `id`, `folder_id`, `uid`, `modseq` and `flags`.",
    access: "manage",
    params: MESSAGE_ID,
    body: { type: "UpdateMessageRequest" },
    response: { type: "MessageSummary" },
  },
  {
    method: "DELETE",
    path: "/v1/mailboxes/:mailbox/messages/:id",
    tag: "Messages",
    summary: "Delete a message",
    description: "Deletes it permanently, from whatever folder it is in. To move it to Trash instead, update its `folder_id`.",
    access: "manage",
    params: MESSAGE_ID,
  },

];
