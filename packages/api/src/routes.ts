// Every endpoint of the HTTP API, described for the OpenAPI document that the
// API reference at /docs/ shows. apps/web/docs/openapi.ts builds the document
// from this list and from the types in index.ts, which type names here refer
// to. A Worker test (apps/worker/test/openapi.test.ts) checks that this list
// and the Worker's routes match, so a new endpoint must be added here too.

export type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

/**
 * Who may call an endpoint.
 *
 * - `none`: no credential (the API hostname only).
 * - `any`: any credential.
 * - `read`, `send`, `manage`: that permission on the mailbox in the path.
 * - `admin`: the owner, a domain admin, or an API key with `manage`, within its scope.
 * - `owner`: the owner, or a deployment-wide API key with `manage`.
 * - `user`: a person signed in to the web inbox; API keys and proxy tokens are refused.
 * - `setup`: the setup session, during first-run setup.
 */
export type RouteAccess = "none" | "any" | "read" | "send" | "manage" | "admin" | "owner" | "user" | "setup";

export interface RouteQueryParam {
  name: string;
  type: "string" | "integer" | "boolean";
  description: string;
  required?: boolean;
  /** Can be given more than once, as in `?rcpt=a@example.com&rcpt=b@example.com`. */
  repeated?: boolean;
  /** The values it takes. */
  values?: readonly string[];
}

/** A request header an endpoint reads, such as `Idempotency-Key`. */
export type RouteHeaderParam = Omit<RouteQueryParam, "repeated">;

export interface RouteContent {
  /**
   * A type exported by index.ts, such as `SendRequest`, or `Page<MessageSummary>`,
   * or `Folder[]`. Omit it for content that is not JSON, such as a raw message.
   */
  type?: string;
  /** `application/json` unless given. */
  contentType?: string;
  description?: string;
}

export interface RouteBody extends RouteContent {
  /** The body may be left out. */
  optional?: boolean;
  /** Other kinds of body the endpoint takes, each with its own content type. */
  alternatives?: readonly RouteContent[];
}

export interface RouteResponse extends RouteContent {
  /** `200` unless given. `101` (a WebSocket) has no content. */
  status?: number;
  /** Response headers worth knowing, by name. */
  headers?: Record<string, string>;
}

export interface RouteDoc {
  method: HttpMethod;
  /** As the Worker routes it, with `:name` parameters, such as `/v1/mailboxes/:mailbox/messages/:id`. */
  path: string;
  /** The section it is listed under. */
  tag: string;
  /** A few words, such as "List messages". */
  summary: string;
  /** Markdown. What it does, its rules, and errors particular to it. */
  description?: string;
  access: RouteAccess;
  /** Path parameters that differ from the usual meaning of their name (see PATH_PARAMS). */
  params?: Record<string, string>;
  query?: readonly RouteQueryParam[];
  headers?: readonly RouteHeaderParam[];
  body?: RouteBody;
  /** What a successful call returns. Omit for `204 No Content`. */
  response?: RouteResponse;
  /** Other successful answers, such as `206 Partial Content`. */
  others?: readonly (RouteResponse & { status: number })[];
  /** Used only by the web inbox's own setup pages, and left out of the API reference. */
  internal?: boolean;
}

/** What each path parameter means, unless a route says otherwise. */
export const PATH_PARAMS: Record<string, string> = {
  mailbox: "A mailbox ID (`mbx_…`).",
  folder: "A folder's numeric ID, or its role: `inbox`, `drafts`, `sent`, `archive`, `junk` or `trash`.",
  id: "The ID of the item the path names.",
  domain: "A domain ID (`dom_…`).",
  address: "An address ID.",
  user: "A user ID (`usr_…`).",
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

// Path parameters that name something more specific than PATH_PARAMS says.
const MESSAGE_ID = { id: "A message ID (`msg_…`)." };
const IMPORT_ID = { id: "An import ID (`imp_…`)." };
const DOMAIN_ID_OR_NAME = { domain: "A domain ID (`dom_…`), or the domain's name, such as `example.com`." };
const ADDRESS_ID_OR_ADDRESS = { address: "An address ID (`adr_…`), or the address itself, such as `sales@example.com`." };

const LIMIT: RouteQueryParam = { name: "limit", type: "integer", description: "How many items a page holds. Default 50, at most 500." };
const CURSOR: RouteQueryParam = { name: "cursor", type: "string", description: "The previous page's `next_cursor`, to get the next page." };

/** Said on each endpoint that API keys and proxy tokens cannot call. */
const WEB_ONLY = "Web inbox only: API keys and proxy tokens get `403`.";

export const API_ROUTES: readonly RouteDoc[] = [
  // ---------------------------------------------------------------- account
  {
    method: "GET",
    path: "/v1/me",
    tag: "Account",
    summary: "Who am I",
    description: "The credential's kind, its user, the mailboxes it can open, and whether it can administer anything.",
    access: "any",
    response: { type: "Me" },
  },
  {
    method: "POST",
    path: "/v1/sessions",
    tag: "Account",
    summary: "Exchange an app password for a proxy token",
    description:
      "API hostname only. Exchanges an address and an app password for a proxy token (`fmp_…`) that opens that one mailbox for 10 minutes. This is how the mail proxy signs mail apps in. Failed attempts are throttled: `429` after 10 failures for one address from one client, 30 from one client, or 100 for one address, in 15 minutes.",
    access: "none",
    body: { type: "SessionRequest" },
    response: { type: "SessionResponse" },
  },
  {
    method: "GET",
    path: "/v1/setup",
    tag: "Account",
    summary: "Configuration status",
    description:
      "Which configuration is in place: the web inbox's hostname, Cloudflare Access, the owner, the Cloudflare API token, the proxy's hostname, and how many domains, mailboxes and users there are.",
    access: "owner",
    response: { type: "SetupStatus" },
  },
  {
    method: "GET",
    path: "/v1/defaults",
    tag: "Account",
    summary: "Get the deployment's defaults",
    description:
      "How the web inbox starts out for people who have not chosen for themselves (theme, background, density, reading pane, inbox type and tabs, images), and what new mailboxes get (quota, daily send limit, AI features). Also in `Me.defaults`.",
    access: "any",
    response: { type: "DeploymentDefaults" },
  },
  {
    method: "PUT",
    path: "/v1/defaults",
    tag: "Account",
    summary: "Change the deployment's defaults",
    description:
      "Send only the fields to change; the others keep their values. Returns the whole set. The mailbox quota, daily send limit (1 to 100,000) and AI features (`mailbox_ai`, where features left out keep their value) apply to mailboxes created afterwards.",
    access: "owner",
    body: { type: "DeploymentDefaults", description: "Any of the fields." },
    response: { type: "DeploymentDefaults" },
  },

  // ---------------------------------------------------------------- folders
  {
    method: "GET",
    path: "/v1/mailboxes/:mailbox/folders",
    tag: "Folders",
    summary: "List folders",
    description:
      "Every folder, Inbox first, with its message counters (`total`, `unseen`) and its conversations (`threads`) as a list with `group=thread` counts them. The inbox also carries `categories`: message and unread counts for each category that has mail. All in one page.",
    access: "read",
    response: { type: "Page<Folder>" },
  },
  {
    method: "POST",
    path: "/v1/mailboxes/:mailbox/folders",
    tag: "Folders",
    summary: "Create a folder",
    description:
      "`name` is the full path, with `/` between levels, such as `Projects/2026`; missing parents are created. Names are 1 to 255 characters, without control characters, `*` or `%`, and `INBOX` is reserved. `409` when the folder exists.",
    access: "manage",
    body: { type: "CreateFolderRequest" },
    response: { type: "Folder", status: 201 },
  },
  {
    method: "GET",
    path: "/v1/mailboxes/:mailbox/folders/:folder",
    tag: "Folders",
    summary: "Get a folder",
    description: "One folder with its counters.",
    access: "read",
    response: { type: "Folder" },
  },
  {
    method: "PATCH",
    path: "/v1/mailboxes/:mailbox/folders/:folder",
    tag: "Folders",
    summary: "Rename or subscribe to a folder",
    description:
      "Renaming moves the folders inside it too. The inbox cannot be renamed, and a folder cannot move inside itself. `409` when the new name is taken. `subscribed` is the folder's IMAP subscription.",
    access: "manage",
    body: { type: "UpdateFolderRequest" },
    response: { type: "Folder" },
  },
  {
    method: "DELETE",
    path: "/v1/mailboxes/:mailbox/folders/:folder",
    tag: "Folders",
    summary: "Delete a folder",
    description:
      "Deletes the folder and every message in it, permanently. `400` for role folders (Inbox, Drafts, Sent, Archive, Junk, Trash), and `409` while there are folders inside it.",
    access: "manage",
  },
  {
    method: "POST",
    path: "/v1/mailboxes/:mailbox/folders/:folder/empty",
    tag: "Folders",
    summary: "Empty Trash or Junk",
    description:
      "Deletes every message in the folder permanently, as Gmail's Empty Trash now does. Only for Trash and Junk: `400` for any other folder. A large folder is emptied in steps, each its own change, so live updates and IMAP see it shrink as it goes.",
    access: "manage",
    response: { type: "EmptyFolderResult" },
  },
  {
    method: "GET",
    path: "/v1/mailboxes/:mailbox/folders/:folder/uids",
    tag: "Folders",
    summary: "List a folder's UIDs",
    description:
      "What IMAP SELECT needs: UIDVALIDITY, UIDNEXT, HIGHESTMODSEQ, counts, the first unseen UID, and every UID as an IMAP sequence set such as `1:40,42`.",
    access: "read",
    query: [
      {
        name: "removed_since",
        type: "integer",
        description:
          "A modseq: also return `removed`, the UIDs that left the folder after it (QRESYNC). `removed` is null when the modseq is older than the 30 days of removal records kept.",
      },
    ],
    response: { type: "FolderUids" },
  },

  // ---------------------------------------------------------------- messages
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
      "- `thread`: `Page<MessageSummary>` with every message in a conversation, across folders, oldest first. Up to 500, in one page.",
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
      "Select messages by `ids` (at most 5000), or by `folder_id` plus `uids`. With `unchanged_since` (CONDSTORE), messages changed since that modseq are skipped and listed in `modified`.",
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
      "Changes its flags, moves it to `folder_id`, or both. A moved message keeps its `id` and gets a new `uid`. `details_feedback` says whether its key details were right; `wrong` removes them. Returns the message as it is now.",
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

  // ---------------------------------------------------------------- AI
  {
    method: "GET",
    path: "/v1/mailboxes/:mailbox/ai",
    tag: "AI",
    summary: "Get AI settings",
    description: [
      "Which AI features are on for the mailbox, also in `Mailbox.ai`. New mailboxes start with the deployment's defaults (`mailbox_ai`, every feature off unless the owner changed it), and admins turn features on or off with Update a mailbox (`ai`), because the deployment's Cloudflare account pays for them.",
      "",
      "`spam_filter` checks arriving mail with Workers AI for spam, phishing and scams. It skips mail that already goes to Junk, mail from allowed senders, from addresses the mailbox has sent to, and replies to the mailbox's own mail, and it never checks imports, drafts or Sent copies. For each message it checks, it sends the model the sender, Reply-To, subject, Cloudflare's authentication results, whether there is a `List-Unsubscribe` header, the hosts of up to 20 links, up to 5 attachment names, and up to 3,000 characters of text. Clear junk goes to Junk; doubtful mail stays in the Inbox with a warning. The message's `spam_filter` and the `message.received` webhook's `ai.spam` say what it decided. When Workers AI fails or takes over 8 seconds, the message is delivered as if the filter were off. While it is on, mail moved into or out of Junk, or marked `$Junk` or `$NotJunk`, is kept as examples for it to learn from (the newest 500 of each, deleted when the filter is turned off).",
      "",
      "`smart_tabs` sorts arriving mail that the header rules leave in Primary into Promotions, Social, Updates, Forums or Purchases, when Workers AI gives that tab 0.8 or more. It skips mail from addresses the mailbox has sent to, replies to the mailbox's own mail, and mail that goes to Junk because of a block rule or failed authentication. It sends the model what the spam filter does, in the same request when both are on. The message's `smart_tabs` and the `message.received` webhook's `ai.tab` say what it chose.",
      "",
      "`key_details` finds a one-time code, a parcel's tracking number and the amount paid, owed or refunded in arriving mail, kept as the message's `details` (in folder and search pages, the message's detail, and the `message.received` webhook's `ai.details`). Codes and tracking numbers come from patterns first. Workers AI is asked only about mail from senders the mailbox has not written to that looks like it has one the patterns missed, or an amount, and is shown the sender, subject and up to 6,000 characters of text without links; what it answers is kept only when it is written in the message. Mail that goes to Junk, or that the spam filter warns about, gets none.",
      "",
      "`summaries` and `writing_help` run only when asked: Summarize a conversation, Suggest replies, and Draft or rewrite text.",
      "",
      "`semantic_search` finds mail by what it is about, in searches with `sort=relevance`. Every message but drafts gets a vector: Workers AI (`embeddinggemma-2`) turns its sender, recipients, subject and first 2,000 characters of text into 512 numbers, kept in a Vectorize index of the mailbox's own in the deployment's account, and a vector is deleted with its message. A search sends Workers AI its words. Turning it on needs Vectorize: Edit on flaremail's API token (`400` otherwise), makes the index and embeds the mailbox's existing mail in the background, which Get the search index's progress shows; turning it off deletes the index.",
      "",
      "`assistant` is Ask your inbox, a chat in the web inbox that answers questions about the mailbox's mail. It runs only when someone asks: Workers AI (`gemma-4-26b-a4b-it`) is sent the question, the conversation's earlier questions and answers, and what its tools return (search results, and the text of the messages it reads).",
    ].join("\n"),
    access: "read",
    response: { type: "MailboxAiSettings" },
  },
  {
    method: "GET",
    path: "/v1/mailboxes/:mailbox/ai/search-index",
    tag: "AI",
    summary: "Get the search index's progress",
    description:
      "How far search by meaning (`semantic_search`) has got through the mailbox's mail: `indexed` of `total` messages, drafts left out. `state` is `off` while the feature is off, `indexing` while some mail still waits, and `ready` once all of it is in; Vectorize makes new vectors searchable a few minutes after that.",
    access: "read",
    response: { type: "SearchIndexStatus" },
  },
  {
    method: "GET",
    path: "/v1/mailboxes/:mailbox/agents",
    tag: "AI",
    summary: "List connected AI agents",
    description:
      "The AI agents, such as Claude, that an admin connected to the mailbox with an agent key (`kind: \"mcp\"`), newest first, in one page: what each may do, who connected it and when it was last used. Everyone who can read the mailbox sees them, since its mail goes to them. Agents connect at `/mcp` on the API hostname, the mailbox's MCP server; agent keys work nowhere else.",
    access: "read",
    response: { type: "Page<ConnectedAgent>" },
  },
  {
    method: "POST",
    path: "/v1/mailboxes/:mailbox/threads/:thread/summary",
    tag: "AI",
    summary: "Summarize a conversation",
    description: [
      "Two to four bullets on what the conversation is about, what was decided, and what the reader still has to do and by when, written by Workers AI. Needs `summaries` on for the mailbox (`403` otherwise).",
      "",
      "It reads the conversation's newest 30 messages outside Junk, Trash and Drafts, without the earlier mail each one quotes, up to about 24,000 characters, newest first. The summary is kept until the conversation changes, so asking again returns the same one without calling the model; it is deleted when one of its messages is deleted, after 30 days, or when `summaries` is turned off. `404` when the conversation has no messages outside Junk, Trash and Drafts; `503` `ai_unavailable` when Workers AI fails or takes over 25 seconds.",
    ].join("\n"),
    access: "read",
    params: { thread: "A message's `thread_id`." },
    query: [{ name: "tz", type: "string", description: "The IANA time zone, such as `Europe/Berlin`, that dates are shown to the model in. Default UTC." }],
    response: { type: "ThreadSummary" },
  },
  {
    method: "GET",
    path: "/v1/mailboxes/:mailbox/threads/:thread/summary",
    tag: "AI",
    summary: "Get a conversation's summary",
    description: "The summary Summarize a conversation made, if the conversation has not changed since. `404` when there is none; this never calls the model. Needs `summaries` on for the mailbox.",
    access: "read",
    params: { thread: "A message's `thread_id`." },
    response: { type: "ThreadSummary" },
  },
  {
    method: "POST",
    path: "/v1/mailboxes/:mailbox/messages/:id/replies",
    tag: "AI",
    summary: "Suggest replies",
    description:
      "Up to three short replies to the message, each a sentence or two, written by Workers AI from the message and the two before it in its conversation. Empty for mail that does not call for a reply, such as a newsletter or a notification. Kept with the message, so asking again does not call the model. Needs `writing_help` on for the mailbox (`403` otherwise); `503` `ai_unavailable` when Workers AI fails or takes over 20 seconds. Nothing is sent.",
    access: "read",
    params: MESSAGE_ID,
    query: [{ name: "tz", type: "string", description: "The IANA time zone that dates are shown to the model in. Default UTC." }],
    response: { type: "SuggestedReplies" },
  },
  {
    method: "POST",
    path: "/v1/mailboxes/:mailbox/assist",
    tag: "AI",
    summary: "Draft or rewrite text",
    description:
      "Workers AI drafts a message from notes (`draft`), or rewrites one `shorter`, more `formal` or more `friendly`, or fixes its spelling and grammar (`proofread`). `text` is plain text, up to 20,000 characters; with `reply_to`, the model also reads the message being answered. The answer is plain text, and nothing is sent or saved. Needs `writing_help` on for the mailbox (`403` otherwise); `503` `ai_unavailable` when Workers AI fails or takes over 40 seconds.",
    access: "read",
    query: [{ name: "tz", type: "string", description: "The IANA time zone that dates are shown to the model in. Default UTC." }],
    body: { type: "AssistRequest" },
    response: { type: "AssistResult" },
  },
  {
    method: "POST",
    path: "/v1/mailboxes/:mailbox/assistant",
    tag: "AI",
    summary: "Ask your inbox",
    description: [
      `Answers a question about the mailbox's mail, such as "when is the plumber coming?". Workers AI searches and reads the mail it needs with the MCP server's read-only tools (\`search_messages\`, \`list_messages\`, \`get_message\`, \`get_thread\`, \`list_folders\`), as the person asking, up to five rounds of them, then answers in plain text that cites the messages it used by ID, such as \`[msg_…]\`. It cannot change or send mail. Needs \`assistant\` on for the mailbox (\`403\` otherwise). ${WEB_ONLY}`,
      "",
      "The answer streams as the AI SDK's UI message stream (`text/event-stream`, one JSON part per `data:` line, ending with `data: [DONE]`), which `useChat` from `@ai-sdk/react` reads. A tool's output in the stream is `{ \"sources\": AssistantSource[] }`, the messages it found or read, without their text. When Workers AI fails, the stream carries an `error` part.",
      "",
      "The question goes into the conversation `conversation_id` names, which is the person's own: a new ID starts one. The model is shown the conversation's 10 earlier questions and answers. The answer is kept once it is complete, without citations of messages no step returned; an answer cut short is not. A person keeps their newest 50 conversations, each up to 100 questions and answers (`409` after that), for 30 days after they were last added to. They are deleted when the person deletes them, loses access to the mailbox, or an admin turns `assistant` off.",
    ].join("\n"),
    access: "user",
    query: [{ name: "tz", type: "string", description: "The IANA time zone that dates are shown to the model in. Default UTC." }],
    body: { type: "AssistantRequest" },
    response: { contentType: "text/event-stream", description: "The answer, as the AI SDK's UI message stream." },
  },
  {
    method: "GET",
    path: "/v1/mailboxes/:mailbox/assistant/conversations",
    tag: "AI",
    summary: "List conversations with Ask your inbox",
    description: `The signed-in person's conversations in the mailbox, the most recently added to first, in one page. Needs \`assistant\` on. ${WEB_ONLY}`,
    access: "user",
    response: { type: "Page<AssistantConversation>" },
  },
  {
    method: "GET",
    path: "/v1/mailboxes/:mailbox/assistant/conversations/:id",
    tag: "AI",
    summary: "Get a conversation with Ask your inbox",
    description: `One of the signed-in person's conversations, with its questions and answers, oldest first, and what each answer did. \`404\` for another person's. ${WEB_ONLY}`,
    access: "user",
    params: { id: "The conversation's ID." },
    response: { type: "AssistantConversationDetail" },
  },
  {
    method: "DELETE",
    path: "/v1/mailboxes/:mailbox/assistant/conversations/:id",
    tag: "AI",
    summary: "Delete a conversation with Ask your inbox",
    description: `Deletes one of the signed-in person's conversations. ${WEB_ONLY}`,
    access: "user",
    params: { id: "The conversation's ID." },
  },
  {
    method: "DELETE",
    path: "/v1/mailboxes/:mailbox/assistant/conversations",
    tag: "AI",
    summary: "Delete all conversations with Ask your inbox",
    description: `Deletes all of the signed-in person's conversations in the mailbox. ${WEB_ONLY}`,
    access: "user",
  },

  // ---------------------------------------------------------------- imports
  {
    method: "GET",
    path: "/v1/mailboxes/:mailbox/imports",
    tag: "Imports",
    summary: "List imports",
    description: "The mailbox's import jobs, newest first, at most 50, in one page.",
    access: "manage",
    response: { type: "Page<ImportJob>" },
  },
  {
    method: "POST",
    path: "/v1/mailboxes/:mailbox/imports",
    tag: "Imports",
    summary: "Start an import",
    description:
      "Signs in to another provider over IMAP and copies its mail in the background, in steps of about a minute, until it has copied everything. `provider` fills in the IMAP server (`other` needs `host`); `port` defaults to 993 and `security` to `tls`. Spam and Trash are skipped unless `include_trash_and_junk` is true. Imported mail keeps its date and state, goes to the folder it was in (Gmail's by its labels), and is stored quietly: no webhooks, no Junk check, no sender rules. Mail already in the mailbox is not stored twice, so running the same import again copies only what is new. It signs in first, so a wrong password fails here: `400` when the server refuses the sign-in, `429` when it is limiting the account, `502 connection_failed` when it cannot be reached. `409` when the same account is already being imported into this mailbox, or three imports are running in it. Outlook.com and Microsoft 365 are not supported.",
    access: "manage",
    body: { type: "CreateImportRequest" },
    response: { type: "ImportJob", status: 201 },
  },
  {
    method: "GET",
    path: "/v1/mailboxes/:mailbox/imports/:id",
    tag: "Imports",
    summary: "Get an import",
    description:
      "`status` is `running`, `waiting` (after a temporary failure or a provider's download limit: `retry_at` says when it tries again, and `error` why), `done` or `failed` (`error.code` says why). `folders` shows each source folder, where its mail goes, and how much of it is done.",
    access: "manage",
    params: IMPORT_ID,
    response: { type: "ImportJob" },
  },
  {
    method: "DELETE",
    path: "/v1/mailboxes/:mailbox/imports/:id",
    tag: "Imports",
    summary: "Stop and remove an import",
    description: "Stops the import if it is running, deletes the password it kept, and removes it from the list. Mail it already copied stays.",
    access: "manage",
    params: IMPORT_ID,
  },
  {
    method: "POST",
    path: "/v1/mailboxes/:mailbox/imports/messages",
    tag: "Imports",
    summary: "Import a message from an export file",
    description:
      "Stores one message from an mbox file (Google Takeout, Apple Mail, Thunderbird) or an `.eml` file; send each message in its own request. Like an IMAP import, it keeps the message's date, stores it quietly, and recognizes a message the mailbox already has. Messages with Google Takeout's `X-Gmail-Labels` header go to the folder their labels name, wherever `folder` points. Read and starred state come from `X-Gmail-Labels`, `X-Mozilla-Status` or `Status`/`X-Status`; without them, messages are marked read. Line ends are converted to CRLF. `413` over 25 MiB, `507` when the mailbox is full.",
    access: "manage",
    query: [
      { name: "folder", type: "string", description: "The folder to store it in: its ID or role. Default `inbox`." },
      {
        name: "folder_name",
        type: "string",
        description:
          "A folder by name, used instead of `folder`, and created when missing. A name such as `Sent` or `Junk Mail` means that role folder.",
      },
      {
        name: "received_at",
        type: "integer",
        description: "When it arrived, in milliseconds since the epoch. Default: the message's `Date` header.",
      },
    ],
    body: { contentType: "message/rfc822", description: "One raw message." },
    response: { type: "ImportMessageResult", status: 201, description: "Stored: `status: \"stored\"`." },
    others: [
      { type: "ImportMessageResult", status: 200, description: "The mailbox already has the message: `status: \"duplicate\"`." },
    ],
  },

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

  // ---------------------------------------------------------------- users
  {
    method: "GET",
    path: "/v1/users",
    tag: "Users",
    summary: "List people",
    description: "The people who can sign in to the web inbox, with their role, mailboxes and domains, in one page.",
    access: "owner",
    response: { type: "Page<User>" },
  },
  {
    method: "POST",
    path: "/v1/users",
    tag: "Users",
    summary: "Add a person",
    description:
      "They sign in to the web inbox with `email`. `role` is `owner`, `domain_admin` or `member`; `mailbox_ids` are the mailboxes they can open, and `domain_ids` the domains a `domain_admin` administers. `409` when they are already a user. When setup created the Access application, its policy is updated too.",
    access: "owner",
    body: { type: "CreateUserRequest" },
    response: { type: "User", status: 201 },
  },
  {
    method: "PATCH",
    path: "/v1/users/:user",
    tag: "Users",
    summary: "Update a person",
    description:
      "Changes their role, mailboxes or domains; each list given replaces the old one. `409` when it would leave the deployment without an owner.",
    access: "owner",
    body: { type: "UpdateUserRequest" },
    response: { type: "User" },
  },
  {
    method: "DELETE",
    path: "/v1/users/:user",
    tag: "Users",
    summary: "Remove a person",
    description:
      "Their app passwords, and the API keys and webhooks they made, stop working. `409` for yourself, or for the last owner. When setup created the Access application, its policy is updated too.",
    access: "owner",
  },

  // ---------------------------------------------------------------- mail apps (the proxy)
  {
    method: "GET",
    path: "/v1/proxy",
    tag: "Mail apps",
    summary: "Get the proxy's settings",
    description:
      "The proxy's hostname and server addresses, the API address it uses, and the command that installs it. Asked on an API hostname, `api_url` is that hostname, and flaremail remembers it for the install command.",
    access: "owner",
    response: { type: "ProxySettings" },
  },
  {
    method: "GET",
    path: "/v1/proxy/hostname-check",
    tag: "Mail apps",
    summary: "Check a name for the proxy",
    description:
      "Whether the name can point at the server, and which DNS records that would replace. Changes nothing. The name must be under one of your zones, such as `mail.example.com`.",
    access: "owner",
    query: [
      { name: "hostname", type: "string", required: true, description: "The proxy's name, such as `mail.example.com`." },
      { name: "ipv4", type: "string", description: "The server's public IPv4 address." },
      { name: "ipv6", type: "string", description: "The server's public IPv6 address, if it has one." },
    ],
    response: { type: "ProxyHostnameCheck" },
  },
  {
    method: "PUT",
    path: "/v1/proxy",
    tag: "Mail apps",
    summary: "Point the proxy's name at a server",
    description:
      "Points `hostname` at the server with DNS-only A (and AAAA) records through `FLAREMAIL_CF_API_TOKEN`, replacing other records of those types on that name, and removes the records it made for a previous name. `400` with the problems the hostname check finds.",
    access: "owner",
    body: { type: "ProxyServerRequest" },
    response: { type: "ProxySettings" },
  },
  {
    method: "POST",
    path: "/v1/proxy/test",
    tag: "Mail apps",
    summary: "Test the proxy",
    description:
      "The Worker connects to the proxy on ports 993, 995, 465 and 587 (STARTTLS) with certificate checks, looks the name up in public DNS, and tries a login meant to fail, which the proxy can only refuse after reaching this API. Takes up to about 40 seconds the first time, while the proxy gets its certificate. `400` until a name is set.",
    access: "owner",
    response: { type: "ProxyTestResult" },
  },
  {
    method: "GET",
    path: "/v1/proxy/update",
    tag: "Mail apps",
    summary: "Get the proxy's version and update status",
    description:
      "The version the proxy says it runs (read from `http://<proxy hostname>/flaremail-proxy/version`), this deployment's version, and where an update the owner asked for stands. `400` until a name is set.",
    access: "owner",
    response: { type: "ProxyUpdateStatus" },
  },
  {
    method: "POST",
    path: "/v1/proxy/update",
    tag: "Mail apps",
    summary: "Update the proxy",
    description:
      "Asks the updater on the proxy's server to update the proxy to this deployment's version. The updater asks once a minute, so the update starts within about a minute and takes a minute or two. `400` until a name is set, or when this deployment was built without the proxy's source.",
    access: "owner",
    response: { type: "ProxyUpdateStatus" },
  },

  // ---------------------------------------------------------------- updates
  {
    method: "GET",
    path: "/v1/updates",
    tag: "Updates",
    summary: "Get the version and the latest release",
    description:
      "The release this deployment runs, and the latest flaremail release, from the releases feed of flaremail's GitHub repository. The deployment reads it once a day and sends nothing about itself; when the last check is more than a day old (an hour, after a failed one), this reads it again first, waiting up to 5 seconds.",
    access: "owner",
    response: { type: "UpdateStatus" },
  },
  {
    method: "PUT",
    path: "/v1/updates",
    tag: "Updates",
    summary: "Set the copy on GitHub",
    description:
      "Sets which copy of flaremail on GitHub this deployment is built from, for when the build could not tell, then checks again whether it has the Update flaremail workflow. `400` for an address that is not a GitHub repository.",
    access: "owner",
    body: { type: "UpdateSettings" },
    response: { type: "UpdateStatus" },
  },
  {
    method: "POST",
    path: "/v1/updates/check",
    tag: "Updates",
    summary: "Check again",
    description:
      "Reads the latest release and looks for the Update flaremail workflow in the copy now, rather than waiting for the daily check. For after the owner adds the workflow.",
    access: "owner",
    response: { type: "UpdateStatus" },
  },

  // ---------------------------------------------------------------- install count
  {
    method: "GET",
    path: "/v1/install-count",
    tag: "Updates",
    summary: "Get the install count setting",
    description:
      "Whether this deployment tells flaremail's install counter that it exists, and what it sends. Once a day, after setup, it sends a random ID made for the purpose and the version it runs, nothing else. On unless the owner turned it off.",
    access: "owner",
    response: { type: "InstallCountStatus" },
  },
  {
    method: "PUT",
    path: "/v1/install-count",
    tag: "Updates",
    summary: "Turn the install count on or off",
    description:
      "`false` stops sending and asks the counter to delete this install. `true` sends at once, under a new ID, when setup is finished.",
    access: "owner",
    body: { type: "InstallCountSettings" },
    response: { type: "InstallCountStatus" },
  },

  // ---------------------------------------------------------------- credentials
  {
    method: "GET",
    path: "/v1/app-passwords",
    tag: "Credentials",
    summary: "List app passwords",
    description: `The signed-in person's own app passwords, newest first, in one page. ${WEB_ONLY}`,
    access: "user",
    response: { type: "Page<AppPassword>" },
  },
  {
    method: "POST",
    path: "/v1/app-passwords",
    tag: "Credentials",
    summary: "Create an app password",
    description: `For a mailbox the signed-in person can open (\`403\` otherwise). A mail app signs in through the proxy with one of the mailbox's addresses and this password. The password is shown once, in this response. ${WEB_ONLY}`,
    access: "user",
    body: { type: "CreateAppPasswordRequest" },
    response: { type: "CreateAppPasswordResponse", status: 201 },
  },
  {
    method: "DELETE",
    path: "/v1/app-passwords/:id",
    tag: "Credentials",
    summary: "Revoke an app password",
    description: `Deletes one of the signed-in person's app passwords; the owner can delete anyone's. Proxy tokens issued with it stop working at once. ${WEB_ONLY}`,
    access: "user",
    params: { id: "An app password ID (`apw_…`)." },
  },
  {
    method: "GET",
    path: "/v1/api-keys",
    tag: "Credentials",
    summary: "List API keys",
    description: `The API keys and AI agent keys the signed-in person made, newest first, in one page; the owner sees every key. ${WEB_ONLY}`,
    access: "user",
    response: { type: "Page<ApiKey>" },
  },
  {
    method: "POST",
    path: "/v1/api-keys",
    tag: "Credentials",
    summary: "Create an API key",
    description: `A person can create keys only for mailboxes they can open or manage, domains they administer, or the whole deployment if they are the owner. \`scope_id\` is a mailbox ID, or a domain ID or name; a \`deployment\` key has none. A key acts for the person who made it, and stops working when they lose the access it gives. The key is shown once, in this response.\n\nWith \`kind: "mcp"\` it is an AI agent's key, for the MCP server at \`/mcp\` on the API hostname, and works nowhere else. It opens one mailbox (\`scope_type: "mailbox"\`) and needs \`read\`; \`manage\` adds marking, moving and drafting, and \`send\` adds sending. Only the owner, or an administrator of every domain the mailbox has an address on, can make one (\`403\` otherwise), and it stops working when its maker no longer administers the mailbox. ${WEB_ONLY}`,
    access: "user",
    body: { type: "CreateApiKeyRequest" },
    response: { type: "CreateApiKeyResponse", status: 201 },
  },
  {
    method: "DELETE",
    path: "/v1/api-keys/:id",
    tag: "Credentials",
    summary: "Revoke an API key",
    description: `Deletes a key the signed-in person made; the owner can delete any. ${WEB_ONLY}`,
    access: "user",
    params: { id: "An API key ID (`key_…`)." },
  },

  // ---------------------------------------------------------------- webhooks
  {
    method: "GET",
    path: "/v1/webhooks",
    tag: "Webhooks",
    summary: "List webhooks",
    description:
      "For people signed in to the web inbox, who see the webhooks they registered, and API keys with `manage`, which see those with exactly their own scope; the owner and deployment-wide keys see all. Proxy tokens get `403`. In one page.",
    access: "manage",
    response: { type: "Page<Webhook>" },
  },
  {
    method: "POST",
    path: "/v1/webhooks",
    tag: "Webhooks",
    summary: "Register a webhook",
    description: [
      "For people signed in to the web inbox and API keys with `manage`, with the scope rules of API keys. An API key registers webhooks only within its own scope, and needs `read` too for the `message.*` events, which carry senders, recipients and subjects. URLs must use `https` (`http` only for `localhost`). The signing secret is shown once, in this response.",
      "",
      "flaremail `POST`s a `WebhookEvent` with the headers `Flaremail-Event`, `Flaremail-Delivery` (the same on retries) and `Flaremail-Signature: t=<unix seconds>,v1=<hex>`, where `v1` is the HMAC-SHA256 of `<t>.<raw body>` with the signing secret. Answer with a `2xx` within 10 seconds; anything else is retried with backoff (30 seconds, doubling, at most an hour apart), up to 8 times. A webhook stops firing when the person who registered it, or made the API key that did, loses the access its scope stands for.",
    ].join("\n"),
    access: "manage",
    body: { type: "CreateWebhookRequest" },
    response: { type: "CreateWebhookResponse", status: 201 },
  },
  {
    method: "DELETE",
    path: "/v1/webhooks/:id",
    tag: "Webhooks",
    summary: "Delete a webhook",
    description: "For the same callers as listing webhooks. `404` for a webhook the caller cannot see.",
    access: "manage",
    params: { id: "A webhook ID (`whk_…`)." },
  },

  // ---------------------------------------------------------------- setup (the web inbox's first-run pages)
  {
    method: "GET",
    path: "/v1/onboarding",
    tag: "Setup",
    summary: "Setup status",
    description:
      "Whether setup is done, whether the `FLAREMAIL_CF_API_TOKEN` secret is set, and, for a browser with a setup session, `setup`: the account, the Zero Trust team, and what the token can reach. After setup, `web_url` is the web inbox's address.",
    access: "none",
    response: { type: "OnboardingStatus" },
    internal: true,
  },
  {
    method: "POST",
    path: "/v1/onboarding/session",
    tag: "Setup",
    summary: "Start a setup session",
    description:
      "`token` is the API token the Worker was deployed with, compared with `FLAREMAIL_CF_API_TOKEN` and never stored. Sets an `HttpOnly`, `SameSite=Strict` cookie for 24 hours that acts as the owner on this hostname until setup finishes, and cannot open mail. `403` for another token, `409` after setup, `503` when the secret is not set, `429` after 10 wrong tokens from one client IP or 100 in all, in 15 minutes.",
    access: "none",
    body: { type: "OnboardingSessionRequest" },
    response: { type: "OnboardingStatus" },
    internal: true,
  },
  {
    method: "PUT",
    path: "/v1/onboarding/owner",
    tag: "Setup",
    summary: "Set the owner",
    description:
      "The owner signs in to the web inbox with this address. Someone already added as a person becomes the owner instead of a new one.",
    access: "setup",
    body: { description: "`{ \"email\": \"you@example.com\" }`" },
    response: { type: "User" },
    internal: true,
  },
  {
    method: "GET",
    path: "/v1/onboarding/domain-check",
    tag: "Setup",
    summary: "Check a domain",
    description: "Whether a domain can receive mail here, before anything changes: problems that stop setup, and changes the owner should know about.",
    access: "setup",
    query: [{ name: "name", type: "string", required: true, description: "The domain, such as `example.com`." }],
    response: { type: "DomainCheck" },
    internal: true,
  },
  {
    method: "GET",
    path: "/v1/onboarding/hostname-check",
    tag: "Setup",
    summary: "Check a hostname for the web inbox",
    description: "Whether the web inbox can be served at a hostname in one of the account's zones, before anything changes.",
    access: "setup",
    query: [{ name: "hostname", type: "string", required: true, description: "The hostname, such as `webmail.example.com`." }],
    response: { type: "HostnameCheck" },
    internal: true,
  },
  {
    method: "POST",
    path: "/v1/onboarding/team",
    tag: "Setup",
    summary: "Create the Zero Trust team",
    description: "Creates the account's Zero Trust organization, `<name>.cloudflareaccess.com`, when it has none.",
    access: "setup",
    body: { type: "CreateTeamRequest" },
    response: { description: "`{ \"team_domain\", \"name\" }`: the organization." },
    internal: true,
  },
  {
    method: "POST",
    path: "/v1/onboarding/web-address",
    tag: "Setup",
    summary: "Set the web inbox's address",
    description:
      "Makes the hostname a Custom Domain of the Worker, and the web inbox's hostname. `400` with the problems the hostname check finds; `409` when the `WEB_HOSTNAME` variable is set on the Worker.",
    access: "setup",
    body: { type: "WebAddressRequest" },
    response: { type: "OnboardingStepResult" },
    internal: true,
  },
  {
    method: "POST",
    path: "/v1/onboarding/access",
    tag: "Setup",
    summary: "Set up Cloudflare Access",
    description:
      "With an empty body, creates the Access application on the web hostname, with a reusable policy listing flaremail's people, and turns on one-time PIN. With `team_domain` and `aud`, uses an application made by hand. `409` when `WEB_HOSTNAME` is set as a Worker variable.",
    access: "setup",
    body: { type: "AccessSetupRequest" },
    response: { type: "OnboardingStepResult" },
    internal: true,
  },
  {
    method: "POST",
    path: "/v1/onboarding/finish",
    tag: "Setup",
    summary: "Finish setup",
    description:
      "Needs an owner, a web hostname and Access (`400` otherwise). Ends setup: the cookie is cleared, and `workers.dev` serves only the API again.",
    access: "setup",
    response: { type: "OnboardingFinishResponse" },
    internal: true,
  },
];
