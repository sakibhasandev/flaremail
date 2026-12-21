// Request and response types for the flaremail HTTP API (`/v1`).
//
// The Worker, the web inbox and any TypeScript client share these types.
// docs/api.md describes the endpoints that use them.

/** Mailbox, domain, user, credential and message IDs are strings with a type prefix, such as `mbx_…` or `msg_…`. */
export type Id = string;

/** Times are milliseconds since the Unix epoch, in UTC. */
export type Millis = number;

// ---------------------------------------------------------------- errors

export type ErrorCode =
  | "bad_request"
  | "unauthorized"
  | "forbidden"
  | "not_found"
  | "conflict"
  | "rate_limited"
  | "payload_too_large"
  | "mailbox_full"
  | "send_limit_reached"
  | "sender_not_allowed"
  | "recipient_suppressed"
  | "sending_failed"
  | "cloudflare_limit_reached"
  | "cloudflare_api_error"
  | "connection_failed"
  | "not_configured"
  | "ai_unavailable"
  | "internal";

export interface ApiErrorBody {
  error: { code: ErrorCode; message: string; details?: unknown };
}

/** A page of a list. Pass `next_cursor` back as `?cursor=` to get the next page. */
export interface Page<T> {
  items: T[];
  next_cursor: string | null;
}

// ---------------------------------------------------------------- people and credentials

export type Role = "owner" | "domain_admin" | "member";
export type Permission = "read" | "send" | "manage";
export type ScopeType = "deployment" | "domain" | "mailbox";
/**
 * `setup` is the browser that is setting up a new deployment: it proved that it is the owner by
 * giving the Cloudflare API token set as the Worker's FLAREMAIL_CF_API_TOKEN secret, and acts as the owner
 * until setup is finished.
 */
export type CredentialType = "access" | "api_key" | "proxy" | "setup";

export interface User {
  id: Id;
  email: string;
  role: Role;
  mailbox_ids: Id[];
  /** Domains this user administers. Only meaningful for `domain_admin`. */
  domain_ids: Id[];
  created_at: Millis;
  last_sign_in_at: Millis | null;
  /** True when the sign-in address is on one of this deployment's domains (see design section 9). */
  sign_in_address_on_own_domain: boolean;
}

export interface CreateUserRequest {
  email: string;
  role: Role;
  mailbox_ids?: Id[];
  domain_ids?: Id[];
}

export interface UpdateUserRequest {
  role?: Role;
  mailbox_ids?: Id[];
  domain_ids?: Id[];
}

/** `GET /v1/me`: who the credential belongs to and what it can open. */
export interface Me {
  credential: CredentialType;
  user: User | null;
  /** Mailboxes this credential can open. */
  mailboxes: Mailbox[];
  /** Whether admin screens apply: owner, domain admin, or an API key with `manage`. */
  can_admin: boolean;
  is_owner: boolean;
  /** Domains this credential administers. All domains for the owner. */
  admin_domain_ids: Id[];
  permissions: Permission[];
  /** How the web inbox looks and behaves for people who have not chosen for themselves. */
  defaults: DeploymentDefaults;
  /** The proxy's hostname, which mail apps use as their server, once the owner has set it up. */
  mail_server: string | null;
  /**
   * Where programs reach the API with an API key, such as the Worker's workers.dev address.
   * Its API reference is at `{api_url}/docs/`. Null when it is not known yet.
   */
  api_url: string | null;
}

export interface AppPassword {
  id: Id;
  user_id: Id;
  mailbox_id: Id;
  label: string;
  created_at: Millis;
  last_used_at: Millis | null;
}

export interface CreateAppPasswordRequest {
  mailbox_id: Id;
  label: string;
}

export interface CreateAppPasswordResponse {
  app_password: AppPassword;
  /** Shown once. Formatted as four groups of four characters. */
  password: string;
}

/**
 * What a key is for. `api`: the HTTP API under `/v1`. `mcp`: an AI agent, such as Claude, at the
 * MCP server (`{api_url}/mcp`), and nowhere else. An `mcp` key opens one mailbox, always with
 * `read`; only the owner, or an administrator of every domain the mailbox has an address on,
 * can make one, and it stops working when its maker no longer administers the mailbox.
 */
export type ApiKeyKind = "api" | "mcp";
export const API_KEY_KINDS: readonly ApiKeyKind[] = ["api", "mcp"];

/** Where AI agents connect, on the API hostname: `{api_url}/mcp`. */
export const MCP_PATH = "/mcp";

export interface ApiKey {
  id: Id;
  label: string;
  kind: ApiKeyKind;
  scope_type: ScopeType;
  /** Null for `deployment` scope. */
  scope_id: Id | null;
  permissions: Permission[];
  created_by: Id | null;
  created_at: Millis;
  last_used_at: Millis | null;
}

export interface CreateApiKeyRequest {
  label: string;
  /** `api` unless given. An `mcp` key needs `scope_type` `mailbox` and the `read` permission. */
  kind?: ApiKeyKind;
  scope_type: ScopeType;
  scope_id?: Id | null;
  permissions: Permission[];
}

/**
 * `GET …/agents`: an AI agent an admin connected to the mailbox, with an `mcp` key. Every
 * person who can open the mailbox sees them, since their mail goes to the agent.
 */
export interface ConnectedAgent {
  /** The key's ID (`key_…`). */
  id: Id;
  label: string;
  /** `read` lets it search and read mail; `manage`, mark, move and draft; `send`, send. */
  permissions: Permission[];
  /** The email address of the admin who connected it, or null when they are gone. */
  connected_by: string | null;
  created_at: Millis;
  last_used_at: Millis | null;
}

export interface CreateApiKeyResponse {
  api_key: ApiKey;
  /** Shown once. Send it as `Authorization: Bearer <key>` on the API hostname. */
  key: string;
}

/** `POST /v1/sessions`: the proxy exchanges an app password for a short-lived token. */
export interface SessionRequest {
  /** The full email address the mail app logs in with. */
  address: string;
  password: string;
  /** The mail app's IP address, used for login throttling. */
  client_ip?: string;
  protocol?: "imap" | "pop3" | "smtp";
}

export interface SessionResponse {
  token: string;
  expires_at: Millis;
  mailbox: Mailbox;
  /** The login address, normalized. */
  address: string;
}

// ---------------------------------------------------------------- domains, mailboxes, addresses

export type DomainStatus = "pending" | "active" | "error";

export interface DomainSetupStep {
  step:
    | "check_zone"
    | "enable_routing"
    | "routing_rule"
    | "remove_old_rules"
    | "enable_sending"
    | "sending_settings"
    | "event_subscription";
  status: "done" | "failed" | "skipped" | "manual";
  detail?: string;
}

export interface Domain {
  id: Id;
  name: string;
  zone_id: string | null;
  /** The zone's apex name. Equals `name` unless this is a subdomain. */
  zone_name: string | null;
  is_subdomain: boolean;
  status: DomainStatus;
  catch_all_mailbox_id: Id | null;
  setup: DomainSetupStep[];
  /** Things the owner must do by hand, such as merging an SPF record. */
  warnings: string[];
  address_count: number;
  created_at: Millis;
}

export interface CreateDomainRequest {
  name: string;
  /** `api` runs setup with the Worker's Cloudflare API token. `manual` only records the domain. */
  mode?: "api" | "manual";
  catch_all_mailbox_id?: Id | null;
}

export interface UpdateDomainRequest {
  catch_all_mailbox_id?: Id | null;
}

/** A zone that the Worker's Cloudflare API token can see, for the add-domain picker. */
export interface CloudflareZone {
  id: string;
  name: string;
  status: string;
  /** Already a flaremail domain. */
  added: boolean;
}

export type MailboxStatus = "active" | "disabled";

export interface Mailbox {
  id: Id;
  display_name: string;
  status: MailboxStatus;
  /** Null means no quota. */
  quota_bytes: number | null;
  daily_send_limit: number;
  /** Every address that points at this mailbox, as `name@domain`. */
  addresses: string[];
  /** Which AI features are on. Admins turn them on, with `PATCH /v1/mailboxes/{mailbox}`. */
  ai: MailboxAiSettings;
  created_at: Millis;
}

export interface MailboxUsage {
  storage_bytes: number;
  message_count: number;
  sends_today: number;
  modseq: number;
}

export interface MailboxDetail extends Mailbox {
  usage: MailboxUsage;
  user_ids: Id[];
}

export interface CreateMailboxRequest {
  display_name: string;
  /** The mailbox's first address. Its domain must already be added. */
  address: string;
  quota_bytes?: number | null;
  daily_send_limit?: number;
  /** Users who may open the mailbox. */
  user_ids?: Id[];
  /** AI features to turn on or off. Those left out come from the deployment's defaults (`mailbox_ai`). */
  ai?: UpdateMailboxAiRequest;
}

export interface UpdateMailboxRequest {
  display_name?: string;
  status?: MailboxStatus;
  quota_bytes?: number | null;
  daily_send_limit?: number;
  user_ids?: Id[];
  /** AI features to turn on or off. Those left out keep their setting. */
  ai?: UpdateMailboxAiRequest;
}

export interface Address {
  id: Id;
  /** `name@domain` */
  address: string;
  local_part: string;
  domain_id: Id;
  domain: string;
  mailbox_ids: Id[];
  /** Set for addresses on a subdomain, which need their own routing rule. */
  routing_rule_id: string | null;
  created_at: Millis;
}

export interface CreateAddressRequest {
  address: string;
  mailbox_ids: Id[];
}

export interface UpdateAddressRequest {
  mailbox_ids: Id[];
}

// ---------------------------------------------------------------- folders

export type FolderRole = "inbox" | "sent" | "drafts" | "trash" | "junk" | "archive";

export interface Folder {
  id: number;
  /** Full path, with `/` between levels, such as `Projects/2026`. */
  name: string;
  role: FolderRole | null;
  uid_validity: number;
  uid_next: number;
  total: number;
  unseen: number;
  /** Total size in bytes of the messages in the folder. */
  size: number;
  highest_modseq: number;
  subscribed: boolean;
  /** Conversations in the folder, and those with unread mail, as a list grouped by thread counts them. */
  threads?: ConversationCounts;
  /** Inbox only: message and unread counts for each category that has mail. */
  categories?: Partial<Record<Category, { total: number; unseen: number; threads?: ConversationCounts }>>;
}

export interface ConversationCounts {
  total: number;
  unseen: number;
}

/**
 * A kind of mail, chosen from its header when it is stored, as in Gmail's inbox
 * tabs, or by the mailbox's smart tabs when the header says nothing. Mail that
 * fits none, such as personal mail, has no category: clients show it as Primary.
 */
export type Category = "social" | "promotions" | "updates" | "forums" | "purchases";
export const CATEGORIES: readonly Category[] = ["social", "promotions", "updates", "forums", "purchases"];

/**
 * How search names a folder in `label:`, as Gmail does: lower case, with spaces and "/"
 * as "-". "City Bank" is `label:city-bank`, "Projects/2026" is `label:projects-2026`.
 */
export function labelSearchName(name: string): string {
  return name.toLowerCase().replace(/[\s/]+/g, "-");
}

export interface CreateFolderRequest {
  name: string;
}

export interface UpdateFolderRequest {
  name?: string;
  subscribed?: boolean;
}

/** `GET …/folders/{folder}/uids`: what IMAP SELECT needs. */
export interface FolderUids {
  folder_id: number;
  uid_validity: number;
  uid_next: number;
  highest_modseq: number;
  total: number;
  unseen: number;
  /** UID of the first message without `\Seen`, or null. */
  first_unseen_uid: number | null;
  /** Every UID in the folder in ascending order, as an IMAP sequence set such as `1:40,42,50:51`. Empty string when the folder is empty. */
  uids: string;
  /**
   * Only with `?removed_since=MODSEQ`: the UIDs that left the folder (expunged, deleted or moved
   * away) after that modseq, as an IMAP sequence set, for IMAP QRESYNC. Null when that modseq is
   * older than the removal records kept (30 days): then every UID missing from `uids` may be gone.
   */
  removed?: string | null;
}

// ---------------------------------------------------------------- messages

export interface EmailAddress {
  name: string | null;
  address: string;
}

/** An address list entry as IMAP's ENVELOPE needs it: a mailbox, or a named group of mailboxes. */
export interface EnvelopeAddress {
  name: string | null;
  address: string;
  /** Set for RFC 5322 group syntax (`Undisclosed recipients:;`). `address` is then empty. */
  group?: EnvelopeAddress[];
}

/** The fields of IMAP's ENVELOPE, decoded. */
export interface Envelope {
  /** The Date header as written. */
  date: string | null;
  subject: string | null;
  from: EnvelopeAddress[];
  sender: EnvelopeAddress[];
  reply_to: EnvelopeAddress[];
  to: EnvelopeAddress[];
  cc: EnvelopeAddress[];
  bcc: EnvelopeAddress[];
  in_reply_to: string | null;
  message_id: string | null;
}

/**
 * One node of a message's MIME tree, with the byte offsets of its header and
 * body in the raw message. Offsets let a client fetch one part with an HTTP
 * Range request on `/raw`.
 */
export interface MimePart {
  /** IMAP part number, such as `1.2`. Empty string for the whole message. */
  part: string;
  /** Lowercase, such as `text`. */
  type: string;
  /** Lowercase, such as `plain`. */
  subtype: string;
  /** Content-Type parameters, names lowercased, values decoded (RFC 2231). */
  params: Record<string, string>;
  id: string | null;
  description: string | null;
  /** Content-Transfer-Encoding, lowercase. Defaults to `7bit`. */
  encoding: string;
  /** Body size in bytes, as encoded. */
  size: number;
  /** Line count, for `text/*` and `message/rfc822` parts. */
  lines: number | null;
  md5: string | null;
  disposition: { value: string; params: Record<string, string> } | null;
  language: string[] | null;
  location: string | null;
  /** Byte offset where this part's header starts. */
  header_start: number;
  /** Byte offset where this part's body starts. */
  body_start: number;
  /** Byte offset just after this part's body. */
  body_end: number;
  /** Children of a `multipart/*` part. */
  parts?: MimePart[];
  /** For `message/rfc822`: the enclosed message's envelope and structure. */
  message?: { envelope: Envelope; structure: MimePart };
}

export interface MessageSummary {
  /** Stays the same when the message moves to another folder; its `uid` does not. */
  id: Id;
  folder_id: number;
  uid: number;
  modseq: number;
  /** IMAP flags (`\Seen`, `\Answered`, `\Flagged`, `\Deleted`, `\Draft`) and keywords such as `$Junk`. */
  flags: string[];
  /** When the message arrived or was stored. IMAP's INTERNALDATE. */
  received_at: Millis;
  /** The Date header, parsed. */
  date: Millis | null;
  size: number;
  /** The ID shared by the messages of one conversation. */
  thread_id: Id;
  message_id: string | null;
  in_reply_to: string | null;
  from: EmailAddress | null;
  to: EmailAddress[];
  cc: EmailAddress[];
  subject: string;
  snippet: string;
  has_attachments: boolean;
  /** Null for mail in no category, such as personal mail. */
  category: Category | null;
  /**
   * The first few attachments' names and types, for showing in a message list.
   * Only in folder and search pages, and only when `has_attachments` is true.
   */
  attachment_preview?: AttachmentPreview[];
  /**
   * How Unsubscribe would work, from the `List-Unsubscribe` header, for the button on a
   * list row. Only in folder and search pages. `url` comes with `website`. The message's
   * detail may also find a link in the body.
   */
  list_unsubscribe?: UnsubscribeOption;
  /** With `group=thread`: the conversation this row stands for. */
  conversation?: ConversationSummary;
  /**
   * A code, tracking number or amount the mailbox's key details found when the message
   * arrived. Only in folder and search pages and a message's detail, and only when one was found.
   */
  details?: KeyDetails;
}

/**
 * A conversation in a folder list grouped by thread. The row's own message is
 * the conversation's newest in the list.
 */
export interface ConversationSummary {
  /** Messages in the conversation, wherever they are, other than drafts, Junk and Trash, plus the listed ones. */
  count: number;
  /** The conversation's messages in the list, newest first: what an action on the row acts on. */
  ids: Id[];
  /** Any of `ids` is unread. */
  unread: boolean;
  /** Any of `ids` is starred. */
  flagged: boolean;
  /** Who wrote the messages counted, oldest first. */
  senders: (EmailAddress & { unread: boolean })[];
}

export interface UnsubscribeOption {
  method: UnsubscribeResult["method"];
  url?: string;
}

export interface AttachmentPreview {
  filename: string;
  /** Lowercase, such as `application/pdf`. */
  content_type: string;
}

/** A summary with the index fields IMAP reads: requested with `fields=header,structure,envelope`. */
export interface MessageIndexEntry extends MessageSummary {
  /** The raw header block, including the blank line that ends it. */
  header?: string;
  structure?: MimePart;
  envelope?: Envelope;
}

export interface AttachmentInfo {
  /** Position in the attachment list. Use it in `/attachments/{index}`. */
  index: number;
  filename: string | null;
  content_type: string;
  size: number;
  disposition: "attachment" | "inline" | null;
  content_id: string | null;
}

export interface MessageDetail extends MessageSummary {
  headers: { name: string; value: string }[];
  reply_to: EmailAddress[];
  bcc: EmailAddress[];
  references: string[];
  text: string | null;
  /** Unsanitized. The web inbox sanitizes it before showing it. */
  html: string | null;
  attachments: AttachmentInfo[];
  /** Results of Cloudflare's checks, from the first `Authentication-Results` header, when it is Cloudflare's. */
  authentication: {
    spf: string | null;
    dkim: string | null;
    dmarc: string | null;
    /** The envelope sender's domain, when SPF passed for it. */
    mailed_by: string | null;
    /** The domain of the DKIM signature that passed. */
    signed_by: string | null;
  } | null;
  /** How to leave the mailing list the message came from, as Gmail's Unsubscribe link offers. `null` when it names no way. */
  unsubscribe: UnsubscribeInfo | null;
  /** What the mailbox's spam filter made of the message when it arrived. `null` when the filter did not check it. */
  spam_filter: SpamFilterResult | null;
  /** Which inbox tab the mailbox's smart tabs chose when the message arrived. `null` when they did not sort it. */
  smart_tabs: SmartTabsResult | null;
  /** What the reader said of its key details, when they said. */
  details_feedback?: DetailsFeedback;
}

/**
 * A way to unsubscribe, from the `List-Unsubscribe` header (RFC 2369), or else from an
 * unsubscribe link in the body. After `POST …/messages/{id}/unsubscribe` succeeds, the
 * message carries the `$Unsubscribed` keyword.
 */
export interface UnsubscribeInfo {
  /** Where it was found. */
  source: "header" | "body";
  /** An https or http page, or with `one_click` the address to post to. */
  url: string | null;
  /** An address to write to, from a `mailto:` link. */
  mailto: string | null;
  /** RFC 8058 one-click: flaremail can unsubscribe with one request, without a page to visit. */
  one_click: boolean;
}

/** What `POST …/messages/{id}/unsubscribe` would do, in the order it tries: one-click, then email, then the page. */
export function unsubscribeOption(info: UnsubscribeInfo | null): UnsubscribeOption | undefined {
  if (!info) return undefined;
  if (info.one_click) return { method: "one_click" };
  if (info.mailto) return { method: "email" };
  return info.url ? { method: "website", url: info.url } : undefined;
}

/** The keyword a message gets once its sender has been asked to stop. */
export const UNSUBSCRIBED_KEYWORD = "$Unsubscribed";

export interface UnsubscribeResult {
  /**
   * `one_click`: flaremail posted the RFC 8058 request. `email`: flaremail sent the
   * unsubscribe email from the address the message came to. `website`: the sender only
   * offers a page; open `url` to finish there.
   */
  method: "one_click" | "email" | "website";
  url?: string;
}

export interface MessageListQuery {
  folder?: number | FolderRole;
  /**
   * Full-text search across sender, recipients, subject and body, narrowed by Gmail's
   * `in:`, `label:`, `is:` and `category:`. Junk and Trash only when the query names them.
   */
  q?: string;
  /** IMAP UID set within `folder`, such as `1:*`. Results are then in ascending UID order. */
  uids?: string;
  /** Comma-separated: `header`, `structure`, `envelope`. */
  fields?: string;
  /** Only messages with a higher `modseq`. */
  changed_since?: number;
  /** Returns `MessageChanges` instead of a page: what changed in the whole mailbox since this counter value. */
  since_modseq?: number;
  thread?: Id;
  /**
   * With `folder`: `thread` lists one row per conversation, its newest message
   * in the list, with `conversation` set. `is` then applies to conversations:
   * `unread` is one with any unread message, `read` one with none.
   */
  group?: "thread";
  /** With `folder`: only unread, read, starred or unstarred messages. */
  is?: "unread" | "read" | "starred" | "unstarred";
  /** With `folder`: only these categories, comma-separated. `primary` means mail in no category. */
  category?: string;
  limit?: number;
  cursor?: string;
}

/** `GET …/messages?since_modseq=N`: what changed since a counter value. */
export interface MessageChanges {
  modseq: number;
  /** True when `since_modseq` is too old: the client must reload everything. */
  resync: boolean;
  /** Messages added or changed. */
  messages: MessageSummary[];
  /** Messages removed from a folder, by expunge, move or delete. */
  removed: { id: Id; folder_id: number; uid: number; modseq: number }[];
  /** True when folders were created, renamed or deleted. */
  folders_changed: boolean;
  /** True when there are more changes than were returned; ask again with the returned `modseq`. */
  more: boolean;
}

export interface FlagChange {
  add?: string[];
  remove?: string[];
  /** Replaces all flags. */
  set?: string[];
}

export interface UpdateMessageRequest {
  flags?: FlagChange;
  /** Move to this folder. The message gets a new UID there. */
  folder_id?: number;
  /** Whether its key details were right. `wrong` removes them, so they are not shown again. */
  details_feedback?: DetailsFeedback;
}

export type BatchAction = "flags" | "move" | "copy" | "delete" | "expunge" | "categorize";

/**
 * `POST …/messages/batch`. Select messages either by `ids`, or by `folder_id`
 * plus `uids`. `expunge` permanently deletes the selected messages that have
 * `\Deleted`, or every such message in `folder_id` when nothing is selected.
 */
export interface BatchRequest {
  action: BatchAction;
  ids?: Id[];
  folder_id?: number;
  uids?: string;
  flags?: FlagChange;
  to_folder_id?: number;
  /** For `categorize`: the inbox tab the messages belong in; `primary` takes them out of every category. */
  category?: Category | "primary";
  /** CONDSTORE: skip messages whose modseq is above this value. */
  unchanged_since?: number;
}

export interface BatchItem {
  id: Id;
  folder_id: number;
  uid: number;
  modseq: number;
  flags: string[];
  /** For copy and move: where the message now is. */
  new_id?: Id;
  new_uid?: number;
  /** For categorize: the category before, for Undo; null for Primary. */
  previous_category?: Category | null;
}

export interface BatchResult {
  items: BatchItem[];
  /** IDs skipped because of `unchanged_since`. */
  modified: Id[];
  /** For copy and move: the destination folder's UIDVALIDITY. */
  dest_uid_validity?: number;
  modseq: number;
}

/** What emptying Trash or Junk deleted. */
export interface EmptyFolderResult {
  /** How many messages were deleted for good. */
  deleted: number;
}

export interface AppendResult {
  id: Id;
  folder_id: number;
  uid: number;
  uid_validity: number;
  modseq: number;
}

// ---------------------------------------------------------------- sending

export interface SendAttachment {
  filename: string;
  content_type: string;
  /** Base64. */
  content: string;
  disposition?: "attachment" | "inline";
  content_id?: string;
}

/** `POST …/send` with a JSON body. For raw MIME, send `Content-Type: message/rfc822` instead. */
export interface SendRequest {
  /** Must be an address that points at this mailbox. */
  from: string | EmailAddress;
  to?: (string | EmailAddress)[];
  cc?: (string | EmailAddress)[];
  bcc?: (string | EmailAddress)[];
  subject: string;
  text?: string;
  html?: string;
  reply_to?: string | EmailAddress;
  in_reply_to?: string;
  references?: string[];
  attachments?: SendAttachment[];
  /** A draft in this mailbox to delete once the message is sent. */
  draft_id?: Id;
  /** Mark this message `\Answered` (or `$Forwarded` with `forwarded`) once sent. */
  reply_to_message_id?: Id;
  forwarded?: boolean;
  /** Save a copy in Sent. Defaults to true, except for the proxy, whose mail apps save their own. */
  save_copy?: boolean;
}

export interface SendResult {
  outbound_id: number;
  /** IDs that Email Sending returned, used to match delivery events. */
  cloudflare_message_ids: string[];
  /**
   * Recipients the message did not go to: ones Email Sending dropped because they
   * are suppressed, and ones it refused. Each refused recipient is recorded as
   * failed, and the sender gets a failure notice. A send that reaches no recipient
   * fails instead.
   */
  dropped: string[];
  sent_copy: AppendResult | null;
}

export type SaveDraftRequest = Omit<
  SendRequest,
  "draft_id" | "save_copy" | "from"
> & {
  from?: string | EmailAddress;
  /** A draft to replace. */
  replace_id?: Id;
};

export type DeliveryStatus =
  | "sending"
  | "sent"
  | "delivered"
  | "deferred"
  | "bounced"
  | "failed"
  | "rejected"
  | "complained";

export interface OutboundMessage {
  id: number;
  subject: string;
  created_at: Millis;
  updated_at: Millis;
  cloudflare_message_ids: string[];
  sent_message_id: Id | null;
  recipients: { address: string; status: DeliveryStatus; detail: string | null }[];
}

// ---------------------------------------------------------------- junk filtering

export type SenderAction = "block" | "allow";

export interface SenderRule {
  /** A full address (`someone@example.com`) or a whole domain (`@example.com`). */
  pattern: string;
  action: SenderAction;
  created_at: Millis;
}

export interface CreateSenderRuleRequest {
  pattern: string;
  action: SenderAction;
}

// ---------------------------------------------------------------- contacts

/**
 * Someone the mailbox wrote to or heard from, suggested when writing a message. The
 * mailbox keeps them from its own mail: the To, Cc and Bcc of mail in Sent, and the
 * sender of mail in any other folder but Drafts, Junk and Trash. Addresses that take no
 * replies, such as `no-reply@` or `mailer-daemon@`, are left out.
 */
export interface Contact {
  /** In lower case. */
  address: string;
  /** The name the newest message gave them, if any. */
  name: string | null;
  /** Messages in Sent to them. */
  sent_count: number;
  /** Messages from them. */
  received_count: number;
  /** When the newest of those messages arrived or was sent. */
  last_at: Millis;
}

/** The most contacts one request returns. */
export const MAX_CONTACTS = 1000;

/** Lower case without accents, so "Zoë" matches "zoe". */
const foldCase = (s: string) => s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();

/** The words of a name, address or query: runs of letters and digits, folded. */
export function contactWords(s: string): string[] {
  return foldCase(s).split(/[^\p{L}\p{N}]+/u).filter(Boolean);
}

/**
 * Whether a contact matches what someone typed, as Gmail's suggestions do: the start of
 * the address (`sakib@n`), or each word typed starting a word of the name or address
 * (`sa` matches "Ariful Hasan Sakib" and sakib@example.com; `hasan s` matches "Sakib Hasan").
 */
export function contactMatches(contact: Pick<Contact, "address" | "name">, query: string): boolean {
  const q = foldCase(query.trim());
  if (!q) return false;
  if (foldCase(contact.address).startsWith(q)) return true;
  const typed = contactWords(q);
  if (typed.length === 0) return false;
  const words = [...contactWords(contact.name ?? ""), ...contactWords(contact.address)];
  return typed.every((t) => words.some((w) => w.startsWith(t)));
}

// ---------------------------------------------------------------- AI features

/**
 * A mailbox's AI features, each off until an admin turns it on. They run on
 * Workers AI in the deployment's own Cloudflare account, which pays for them;
 * a mailbox with none on is never sent to a model.
 */
export interface MailboxAiSettings {
  /**
   * Checks arriving mail from senders the mailbox does not know for spam,
   * phishing and scams, and moves what is clearly junk to Junk. While it is on, mail
   * that people move into or out of Junk is kept as examples for it to learn from.
   */
  spam_filter: boolean;
  /**
   * Sorts arriving mail that the header rules leave in Primary, from senders the
   * mailbox does not know, into an inbox tab when the model is sure of one.
   */
  smart_tabs: boolean;
  /**
   * Finds one-time codes, parcel tracking numbers and the amount paid or owed in arriving
   * mail, for a copy button and a card above the message. Codes and tracking numbers come
   * from patterns first; Workers AI reads only mail from senders the mailbox does not know
   * that looks like it has one the patterns missed, or an amount.
   */
  key_details: boolean;
  /**
   * Summarizes a conversation in a few bullets when someone asks, with
   * `POST /v1/mailboxes/{mailbox}/threads/{thread}/summary`. Nothing is sent to a
   * model until then.
   */
  summaries: boolean;
  /**
   * Suggests short replies to a message, and drafts or rewrites what someone is
   * writing, when they ask. Nothing it writes is sent or saved without them.
   */
  writing_help: boolean;
  /**
   * Finds mail by what it is about as well as by its words, when a search asks for the most
   * relevant results (`sort=relevance`). Workers AI turns each message's sender, subject and
   * start of its text into numbers that stand for its meaning, kept in a Vectorize index of the
   * mailbox's own in the deployment's account. Turning it on needs Vectorize: Edit on
   * flaremail's API token; turning it off deletes the index.
   */
  semantic_search: boolean;
  /**
   * Ask your inbox: a chat in the web inbox that answers questions about the mailbox's mail,
   * such as "when is the plumber coming?", and links to the messages it used. Workers AI searches
   * and reads the mail it needs (with search by meaning too, when that is on), and can neither
   * change nor send mail. Each person's conversations are kept with the mailbox for 30 days.
   */
  assistant: boolean;
}

/** `GET …/ai/search-index`: how far search by meaning has got through the mailbox's mail. */
export interface SearchIndexStatus {
  /** `off`: search by meaning is off. `indexing`: some mail is not in the index yet. `ready`: all of it is. */
  state: "off" | "indexing" | "ready";
  /** Messages in the index, Drafts left out. */
  indexed: number;
  /** Messages that search by meaning covers: all but drafts. */
  total: number;
}

/** How search results are ordered: newest first, or the best matches first. */
export type SearchSort = "newest" | "relevance";
export const SEARCH_SORTS: readonly SearchSort[] = ["newest", "relevance"];

/** One term of a search: a word or `"a phrase"`, on its own or after an operator, as in `from:ana`. */
export interface SearchTerm {
  /** What is before the colon, lower case, if anything, whether or not search has such an operator. */
  op?: string;
  /** The word, or the phrase without its quotes. */
  value: string;
  /** Whether the value is in quotes. */
  phrase: boolean;
  /** As written. */
  raw: string;
}

/** Splits a search into its terms, the same way for the server that runs it and the web inbox that edits and highlights it. */
export function searchTerms(q: string): SearchTerm[] {
  return [...q.matchAll(/(?:(\w+):)?(?:"([^"]*)"|(\S+))/g)].map((m) => ({
    op: m[1]?.toLowerCase(),
    value: m[2] ?? m[3] ?? "",
    phrase: m[2] !== undefined,
    raw: m[0],
  }));
}

/** Turns features on or off; those left out keep their setting. */
export type UpdateMailboxAiRequest = Partial<MailboxAiSettings>;

/** The spam filter's answers. `legitimate` covers marketing the person signed up for. */
export type SpamVerdict = "legitimate" | "spam" | "phishing" | "scam";
export const SPAM_VERDICTS: readonly SpamVerdict[] = ["legitimate", "spam", "phishing", "scam"];

export interface SpamFilterResult {
  /** The most likely answer. */
  verdict: SpamVerdict;
  /** The probability of each answer; together they make 1. */
  probabilities: Record<SpamVerdict, number>;
  /**
   * What the filter did. `junk`: `legitimate` was below 0.2, and the message went to Junk with
   * `$Junk` (and `$Phishing` when phishing was the most likely answer). `warning`: `legitimate`
   * was from 0.2 to 0.5, and the message stayed in the Inbox with a warning. `none`: left alone.
   */
  action: "junk" | "warning" | "none";
}

/** The tabs smart tabs choose from: Primary, or a category. */
export type TabVerdict = "primary" | Category;
export const TAB_VERDICTS: readonly TabVerdict[] = ["primary", ...CATEGORIES];

export interface SmartTabsResult {
  /** The most likely tab. */
  verdict: TabVerdict;
  /** The probability of each tab; together they make 1. */
  probabilities: Record<TabVerdict, number>;
  /**
   * Whether the message was put in `verdict`'s tab: only when it is a category with a
   * probability of 0.8 or more. Otherwise the message stayed in Primary.
   */
  applied: boolean;
}

/**
 * `POST …/threads/{thread}/summary`: a conversation in a few bullets, made by Workers AI from the
 * text of its messages outside Junk, Trash and Drafts. Kept until the conversation changes, so
 * asking again returns the same summary without calling the model.
 */
export interface ThreadSummary {
  thread_id: string;
  /** Two to four sentences: what the conversation is about, what was decided, and what is left to do and by when. Plain text. */
  bullets: string[];
  /** The messages it covers, oldest first. */
  message_ids: Id[];
  created_at: Millis;
}

/** `POST …/messages/{id}/replies`: short replies to a message, for someone to start a reply with. */
export interface SuggestedReplies {
  /** Up to three, each a sentence or two of plain text. Empty when the message does not call for a reply. */
  replies: string[];
}

/** What `POST /v1/mailboxes/{mailbox}/assist` does with the text. */
export type AssistAction = "draft" | "shorter" | "formal" | "friendly" | "proofread";
export const ASSIST_ACTIONS: readonly AssistAction[] = ["draft", "shorter", "formal", "friendly", "proofread"];

export interface AssistRequest {
  /**
   * `draft` turns notes into a whole message; `shorter`, `formal` and `friendly` rewrite it;
   * `proofread` fixes spelling, grammar and punctuation and changes nothing else.
   */
  action: AssistAction;
  /** What the person wrote, as plain text. Up to 20,000 characters. */
  text: string;
  /** The message being answered, which the model reads for context. */
  reply_to?: Id;
}

export interface AssistResult {
  /** The new text, plain. Nothing is sent or saved. */
  text: string;
}

// ---------------------------------------------------------------- Ask your inbox

/** The longest question Ask your inbox takes, in characters. */
export const MAX_ASSISTANT_QUESTION = 2000;

/** What Ask your inbox did to answer, by the name of the tool the model called. */
export type AssistantTool = "search_messages" | "list_messages" | "get_message" | "get_thread" | "list_folders";

/** A message that one of Ask your inbox's steps found or read, which its answer can cite. */
export interface AssistantSource {
  id: Id;
  thread_id: Id;
  folder_id: number;
  /** The sender, as `Name <address>` or the address alone. */
  from: string | null;
  subject: string;
  /** When it was written, or else when it arrived. */
  date: Millis;
}

/** One step of an answer: a search, a folder listed, or a message or conversation read. */
export interface AssistantStep {
  tool: AssistantTool;
  /** What the model asked the tool for, such as `{"query": "plumber quote", "sort": "relevance"}`. */
  input: Record<string, unknown>;
  /** The messages the step found or read, at most 50. */
  sources: AssistantSource[];
  /** Why the step failed, when it did. */
  error?: string;
}

/** A question, or Ask your inbox's answer. */
export interface AssistantMessage {
  id: string;
  role: "user" | "assistant";
  /**
   * Plain text. An answer cites the messages it used by their IDs in square brackets, such as
   * `[msg_…]`, only ever IDs that one of its steps, or an earlier answer's in the
   * conversation, returned.
   */
  text: string;
  /** What the answer did, in order. Empty for a question. */
  steps: AssistantStep[];
  created_at: Millis;
}

/** A conversation with Ask your inbox. Each belongs to the person who started it. */
export interface AssistantConversation {
  id: string;
  /** The start of its first question. */
  title: string;
  created_at: Millis;
  updated_at: Millis;
}

export interface AssistantConversationDetail extends AssistantConversation {
  /** Oldest first. */
  messages: AssistantMessage[];
}

/** `POST …/assistant`: a question, in a new conversation or one the person already has. */
export interface AssistantRequest {
  /**
   * The conversation: an ID the client makes for a new one (8 to 64 letters, digits, `-` or
   * `_`), or one of the person's own. Its earlier questions and answers are the model's context.
   */
  conversation_id: string;
  /** The question, up to 2,000 characters. */
  text: string;
  /** An ID for the question, made by the client; one is made when it is left out. */
  message_id?: string;
}

/** How a key detail was found: by known patterns in the text, or by Workers AI, which can be wrong. */
export type DetailSource = "pattern" | "model";

/** A one-time code for signing in, or for confirming an address or an action. */
export interface CodeDetail {
  /** As written in the message. */
  value: string;
  source: DetailSource;
}

/** A carrier whose tracking page `trackingUrl` links to. */
export type Carrier = "ups" | "usps" | "fedex" | "dhl" | "royal_mail";
export const CARRIERS: readonly Carrier[] = ["ups", "usps", "fedex", "dhl", "royal_mail"];

export interface TrackingDetail {
  /** As written in the message, without spaces. */
  number: string;
  /** `null` when the carrier is one flaremail does not know, or the message does not say. */
  carrier: Carrier | null;
  source: DetailSource;
}

export interface AmountDetail {
  /** As written in the message, such as `$49.64` or `1.234,49 €`. */
  text: string;
  /** The number in `text`, or `null` when it cannot be read unambiguously. */
  value: number | null;
  /** The ISO 4217 code of its currency, when known. */
  currency: string | null;
  /** `paid`: paid or charged. `due`: still owed. `refund`: being paid back. */
  kind: "paid" | "due" | "refund" | null;
  /** Amounts are only ever found by Workers AI. */
  source: "model";
}

/** Whether the reader said a message's key details were right. */
export type DetailsFeedback = "right" | "wrong";

/** What key details found in a message when it arrived. Only what was found is present. */
export interface KeyDetails {
  code?: CodeDetail;
  tracking?: TrackingDetail;
  /** The total of a receipt or order, the amount due on a bill, or a refund. */
  amount?: AmountDetail;
}

/** The carrier's own page for a tracking number. */
export function trackingUrl(carrier: Carrier, number: string): string {
  const n = encodeURIComponent(number);
  switch (carrier) {
    case "ups":
      return `https://www.ups.com/track?tracknum=${n}`;
    case "usps":
      return `https://tools.usps.com/go/TrackConfirmAction?tLabels=${n}`;
    case "fedex":
      return `https://www.fedex.com/fedextrack/?trknbr=${n}`;
    case "dhl":
      return `https://www.dhl.com/global-en/home/tracking.html?tracking-id=${n}&submit=1`;
    case "royal_mail":
      return `https://www.royalmail.com/track-your-item#/tracking-results/${n}`;
  }
}

/** What a mailbox's AI features worked out about a message when it arrived. Only the features that ran are present. */
export interface MessageAi {
  spam?: SpamFilterResult;
  tab?: SmartTabsResult;
  /** Present only when key details found something, and not after the reader said it was wrong. */
  details?: KeyDetails;
  details_feedback?: DetailsFeedback;
}

// ---------------------------------------------------------------- webhooks and events

export type WebhookEventType =
  | "message.received"
  | "message.delivered"
  | "message.bounced"
  | "message.failed"
  | "message.complained";

export const WEBHOOK_EVENT_TYPES: readonly WebhookEventType[] = [
  "message.received",
  "message.delivered",
  "message.bounced",
  "message.failed",
  "message.complained",
];

export interface Webhook {
  id: Id;
  scope_type: ScopeType;
  scope_id: Id | null;
  url: string;
  events: WebhookEventType[];
  created_at: Millis;
}

export interface CreateWebhookRequest {
  url: string;
  scope_type: ScopeType;
  scope_id?: Id | null;
  events: WebhookEventType[];
}

export interface CreateWebhookResponse {
  webhook: Webhook;
  /** Shown once. Verify calls with HMAC-SHA256 over `<timestamp>.<body>`. */
  signing_secret: string;
}

/**
 * The body of a webhook call. Delivered with the headers
 * `Flaremail-Event`, `Flaremail-Delivery` and
 * `Flaremail-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<body>">`.
 */
export interface WebhookEvent {
  id: string;
  type: WebhookEventType;
  created_at: Millis;
  mailbox_id: Id;
  data: {
    message_id?: Id;
    folder_id?: number;
    outbound_id?: number;
    from?: EmailAddress | null;
    to?: EmailAddress[];
    recipient?: string;
    subject?: string;
    detail?: string | null;
    /** `message.received`: what the mailbox's AI features worked out, when any ran on the message. */
    ai?: MessageAi;
  };
}

/** Messages on the live-updates WebSocket. */
export type LiveEvent =
  | { type: "hello"; modseq: number }
  | { type: "changed"; modseq: number; folder_ids: number[]; folders_changed: boolean };

// ---------------------------------------------------------------- imports

export type ImportProviderId = "gmail" | "yahoo" | "aol" | "icloud" | "fastmail" | "zoho" | "other";

/** A mail provider that flaremail can import from over IMAP, with its server settings. */
export interface ImportProvider {
  id: ImportProviderId;
  name: string;
  /** Empty for `other`. */
  host: string;
  port: number;
  security: ImportSecurity;
  /** What the provider calls the password a mail app signs in with. */
  password_label: string;
  /** The provider's page on making that password. */
  help_url: string | null;
}

/** `tls`: TLS from the start, usually port 993. `starttls`: plain, then STARTTLS, usually port 143. */
export type ImportSecurity = "tls" | "starttls";

export const IMPORT_PROVIDERS: readonly ImportProvider[] = [
  {
    id: "gmail",
    name: "Gmail or Google Workspace",
    host: "imap.gmail.com",
    port: 993,
    security: "tls",
    password_label: "App password",
    help_url: "https://support.google.com/accounts/answer/185833",
  },
  {
    id: "yahoo",
    name: "Yahoo Mail",
    host: "imap.mail.yahoo.com",
    port: 993,
    security: "tls",
    password_label: "App password",
    help_url: "https://help.yahoo.com/kb/SLN15241.html",
  },
  {
    id: "aol",
    name: "AOL Mail",
    host: "imap.aol.com",
    port: 993,
    security: "tls",
    password_label: "App password",
    help_url: "https://help.aol.com/articles/Create-and-manage-app-password",
  },
  {
    id: "icloud",
    name: "iCloud Mail",
    host: "imap.mail.me.com",
    port: 993,
    security: "tls",
    password_label: "App-specific password",
    help_url: "https://support.apple.com/en-us/102654",
  },
  {
    id: "fastmail",
    name: "Fastmail",
    host: "imap.fastmail.com",
    port: 993,
    security: "tls",
    password_label: "App password",
    help_url: "https://www.fastmail.help/hc/en-us/articles/360058752854-App-passwords",
  },
  {
    id: "zoho",
    name: "Zoho Mail",
    host: "imap.zoho.com",
    port: 993,
    security: "tls",
    password_label: "App-specific password",
    help_url: "https://www.zoho.com/mail/help/imap-access.html",
  },
  {
    id: "other",
    name: "Another IMAP server",
    host: "",
    port: 993,
    security: "tls",
    password_label: "Password",
    help_url: null,
  },
];

/** `POST /v1/mailboxes/{mailbox}/imports`. */
export interface CreateImportRequest {
  provider: ImportProviderId;
  /** The IMAP server. Defaults to the provider's; required for `other`. */
  host?: string;
  port?: number;
  security?: ImportSecurity;
  /** Usually the full email address. */
  username: string;
  /** An app password where the provider has them. Kept only until the import ends. */
  password: string;
  /** Also import the Trash and Junk (Spam) folders. Default false. */
  include_trash_and_junk?: boolean;
}

/**
 * `running`: working now. `waiting`: paused after a temporary problem or the
 * provider's download limit, and continues at `retry_at`. The rest are final.
 */
export type ImportStatus = "running" | "waiting" | "done" | "failed";

export type ImportErrorCode =
  | "auth_failed"
  | "connection_failed"
  | "provider_limit"
  | "mailbox_full"
  | "protocol"
  | "internal";

export interface ImportFolderProgress {
  /** The folder's name at the provider. */
  source: string;
  /** Where its mail goes: a flaremail folder name, or `By Gmail label` for Gmail's All Mail. */
  target: string;
  /** Messages in the folder when the import last looked. */
  total: number;
  /** Messages handled so far: imported, already there or skipped. */
  done: number;
}

export interface ImportJob {
  id: Id;
  mailbox_id: Id;
  provider: ImportProviderId;
  /** The account mail comes from, such as you@gmail.com. */
  account: string;
  host: string;
  status: ImportStatus;
  /** For `waiting`: when the import tries again. */
  retry_at: Millis | null;
  /** Messages stored by this import. */
  imported: number;
  /** Messages the mailbox already had, from an earlier import or delivery. */
  duplicates: number;
  /** Messages over 25 MiB, or that could not be read. */
  skipped: number;
  /** Messages in all the folders being imported. */
  total: number;
  folders: ImportFolderProgress[];
  /** Why it failed or is waiting. */
  error: { code: ImportErrorCode; message: string } | null;
  created_at: Millis;
  updated_at: Millis;
  finished_at: Millis | null;
}

/** `POST /v1/mailboxes/{mailbox}/imports/messages`: one message from a file. */
export interface ImportMessageResult {
  /** `duplicate`: the mailbox already has this message in that folder, so it was not stored again. */
  status: "stored" | "duplicate";
  /** The message's ID, when stored. */
  id: Id | null;
  folder_id: number | null;
}

// ---------------------------------------------------------------- setup

/** `GET /v1/setup`: configuration checks for the admin screen. Owner only. */
export interface SetupStatus {
  web_hostname: string | null;
  access: {
    team_domain: string | null;
    audience_set: boolean;
    /** flaremail keeps the Access policy's list of people in step with its own. */
    managed_policy: boolean;
  };
  owner_email: string | null;
  cloudflare_api: {
    token_set: boolean;
    account_id: string | null;
  };
  /** How raw MIME is sent: one REST call for all recipients, or one binding call per recipient. */
  raw_send_mode: "rest" | "binding";
  /** The proxy's hostname, once set up. */
  mail_server: string | null;
  domain_count: number;
  mailbox_count: number;
  user_count: number;
}

// ---------------------------------------------------------------- deployment defaults

/**
 * `GET`, `PUT /v1/defaults`: how the web inbox looks and behaves for everyone who has not chosen
 * for themselves in their browser, and what new mailboxes get. Only the owner can change them.
 */
export interface DeploymentDefaults {
  theme: "light" | "dark";
  /** A background from the web inbox's list, by ID, or null for none. With one, `theme` is its text background. */
  background: string | null;
  density: "default" | "comfortable" | "compact";
  reading_pane: "none" | "vertical" | "horizontal";
  inbox_type: "default" | "unread" | "starred";
  /** Categories with their own inbox tab. */
  inbox_tabs: Category[];
  /** Whether opening a message loads its remote images, or waits to be asked. */
  show_images: boolean;
  /** For new mailboxes. Null means no quota. */
  mailbox_quota_bytes: number | null;
  mailbox_daily_send_limit: number;
  /** The AI features new mailboxes start with. Changing it leaves existing mailboxes as they are. */
  mailbox_ai: MailboxAiSettings;
}

export const DEFAULT_DEPLOYMENT_DEFAULTS: DeploymentDefaults = {
  theme: "dark",
  background: null,
  density: "default",
  reading_pane: "none",
  inbox_type: "default",
  inbox_tabs: ["promotions", "social", "updates"],
  show_images: true,
  mailbox_quota_bytes: null,
  mailbox_daily_send_limit: 500,
  mailbox_ai: {
    spam_filter: false,
    smart_tabs: false,
    key_details: false,
    summaries: false,
    writing_help: false,
    semantic_search: false,
    assistant: false,
  },
};

// ---------------------------------------------------------------- onboarding

/**
 * `GET /v1/onboarding`: where setting up a new deployment stands. Open to anyone on any
 * hostname but the web inbox's; `setup` is filled in only for the browser that connected.
 */
export interface OnboardingStatus {
  complete: boolean;
  /** The FLAREMAIL_CF_API_TOKEN secret is set. Onboarding needs it. */
  token_set: boolean;
  /** This browser has a setup session. */
  connected: boolean;
  setup: OnboardingSetup | null;
  /** After setup, the web inbox's address. */
  web_url: string | null;
}

export interface OnboardingSetup {
  account: { id: string; name: string };
  worker_name: string;
  /** The hostname this page was opened on. It keeps serving the API after setup, for mail apps and other applications. */
  api_hostname: string;
  /** OWNER_EMAIL, when it is set on the Worker. */
  owner_email_hint: string | null;
  owner: User | null;
  /** The account's Zero Trust organization, which signs people in to the web inbox. Null until it has one. */
  zero_trust: { team_domain: string; name: string } | null;
  /** What the token was able to reach. A failed check names the permission to add. */
  token_checks: TokenCheck[];
  sign_in: {
    web_hostname: string | null;
    team_domain: string | null;
    audience_set: boolean;
    /** Set by Worker variables, which onboarding cannot change. */
    from_vars: boolean;
  };
}

export interface TokenCheck {
  area: "zones" | "workers" | "access" | "queues";
  ok: boolean;
  /** What failed, and the permission that fixes it. */
  detail: string | null;
}

/**
 * `POST /v1/onboarding/session`: prove that this browser belongs to the person who deployed, by
 * giving the API token they set as the FLAREMAIL_CF_API_TOKEN secret. It is compared, not stored.
 */
export interface OnboardingSessionRequest {
  token: string;
}

/** `GET /v1/onboarding/domain-check?name=`: whether a domain can be set up, before anything changes. */
export interface DomainCheck {
  name: string;
  zone_name: string | null;
  /** Problems that stop setup until they are fixed. */
  problems: string[];
  /** Things setup will change that the owner should know about. */
  warnings: string[];
  /** Already a flaremail domain. */
  added: boolean;
}

/** `GET /v1/onboarding/hostname-check?hostname=`: whether the web inbox can be served at a hostname, before anything changes. */
export interface HostnameCheck {
  hostname: string;
  /** The zone in this account that the hostname is in, once found. */
  zone_name: string | null;
  zone_id: string | null;
  /** Problems that stop the change until they are fixed. */
  problems: string[];
  /** Already a Custom Domain of this Worker. */
  attached: boolean;
}

/** `POST /v1/onboarding/team`: create the account's Zero Trust organization. */
export interface CreateTeamRequest {
  /** Becomes `<name>.cloudflareaccess.com`. */
  name: string;
}

/** `POST /v1/onboarding/web-address`: serve the web inbox on a hostname in one of the account's zones. */
export interface WebAddressRequest {
  hostname: string;
}

/**
 * `POST /v1/onboarding/access`: protect the web inbox with Cloudflare Access. With no body
 * fields, flaremail creates the Access application and its policy; or give the values of an
 * application you made yourself.
 */
export interface AccessSetupRequest {
  team_domain?: string;
  aud?: string;
}

export interface OnboardingStepResult {
  done: boolean;
  detail: string | null;
}

/** `POST /v1/onboarding/finish` */
export interface OnboardingFinishResponse {
  web_url: string;
}

// ---------------------------------------------------------------- the proxy for mail apps

/** The proxy's server, as `GET`, `PUT /v1/proxy` describe it. */
export interface ProxySettings {
  /** The proxy's own name, such as `mail.example.com`, once its DNS record is made. Mail apps use it as their server. */
  hostname: string | null;
  ipv4: string | null;
  ipv6: string | null;
  /** Where the proxy reaches the API: an API hostname of the Worker, such as its workers.dev address. */
  api_url: string | null;
  /** The command that installs the proxy on the server, once `hostname` and `api_url` are known. */
  install_command: string | null;
}

/** `PUT /v1/proxy`: point the proxy's name at the server, with DNS-only records. */
export interface ProxyServerRequest {
  hostname: string;
  ipv4: string;
  ipv6?: string | null;
}

/** `GET /v1/proxy/hostname-check`: whether a name can be pointed at the server, before anything changes. */
export interface ProxyHostnameCheck {
  hostname: string;
  zone_name: string | null;
  /** Stop the change. */
  problems: string[];
  /** Records the change replaces or removes. */
  warnings: string[];
}

export interface ProxyTestCheck {
  id: "dns" | "imap" | "pop3" | "smtps" | "submission" | "api";
  label: string;
  ok: boolean;
  detail: string;
}

/** `POST /v1/proxy/test`: what the Worker found when it connected to the proxy like a mail app. */
export interface ProxyTestResult {
  hostname: string;
  ok: boolean;
  checks: ProxyTestCheck[];
}

/**
 * Where updating the proxy stands:
 * - `current`: the proxy runs this deployment's version.
 * - `outdated`: it runs another version, or one that could not be read.
 * - `waiting`: the owner asked for an update, and the server's updater has not asked for it yet.
 * - `updating`: the updater has it, and is building the new version.
 * - `failed`: the updater reported that the update failed. The previous proxy keeps running.
 * - `unavailable`: this deployment was built without the proxy's source, so there is nothing to update to.
 */
export type ProxyUpdateState = "current" | "outdated" | "waiting" | "updating" | "failed" | "unavailable";

/** `GET`, `POST /v1/proxy/update`: which version of the proxy runs, and the update the owner asked for. */
export interface ProxyUpdateStatus {
  state: ProxyUpdateState;
  /** This deployment's version of the proxy, which an update installs: the start of the SHA-256 of its source. */
  latest: string | null;
  /** The version the proxy says it runs, on port 80. Null when that could not be read; `running_error` says why. */
  running: string | null;
  running_error: string | null;
  /** Whether a flaremail proxy answered at the name, or its updater has asked for updates. */
  installed: boolean;
  /**
   * When the updater on the server last asked whether to update; it asks once a minute. Null when it never
   * has: the proxy was installed before flaremail could update it, or without the install command.
   */
  checked_at: Millis | null;
  /** When the owner last asked for an update. */
  requested_at: Millis | null;
}

// ---------------------------------------------------------------- updates

/** A flaremail release, as GitHub's releases feed lists it. */
export interface Release {
  /** Such as `1.2.0`, without the tag's `v`. */
  version: string;
  /** The release's page on GitHub, with its notes. */
  url: string;
  /** When the release was published, or its notes last changed. */
  published_at: Millis;
}

/** `GET /v1/updates`: which release this deployment runs, and the latest one. */
export interface UpdateStatus {
  /** The release this deployment runs, such as `1.2.0`. */
  version: string;
  /** The latest release, from the last check that reached GitHub. Null until one has. */
  latest: Release | null;
  /** Whether `latest` is newer than `version`. */
  update_available: boolean;
  /** When this deployment last read GitHub's releases feed, which it does once a day. */
  checked_at: Millis | null;
  /** Why the last check failed, or null when it worked. */
  check_error: string | null;
  /**
   * The owner's copy of flaremail on GitHub, which Workers Builds deploys: as the owner entered it, or as
   * the build found it. Null when neither says, as for a deployment made from a clone of flaremail itself.
   */
  copy: GitHubCopy | null;
  /**
   * Whether the copy has the Update flaremail workflow, `.github/workflows/update.yml`, which keeps it up
   * to date. `unknown` without a copy, or when GitHub does not show it, as for a private repository.
   */
  workflow: "found" | "missing" | "unknown";
  /** GitHub's page that adds the workflow to the copy, with the file's name and contents filled in. Null without a copy. */
  add_workflow_url: string | null;
}

/** A copy of flaremail on GitHub. */
export interface GitHubCopy {
  /** Such as `you/flaremail`. */
  repo: string;
  /** The branch Workers Builds deploys. */
  branch: string;
  url: string;
}

/** `PUT /v1/updates`. */
export interface UpdateSettings {
  /**
   * The copy's address, such as `https://github.com/you/flaremail`, `you/flaremail`, or with the branch,
   * `https://github.com/you/flaremail/tree/production`. Null forgets the one entered.
   */
  copy: string | null;
}

// ---------------------------------------------------------------- install count

/**
 * `GET /v1/install-count`: whether this deployment tells flaremail's install counter that it exists. Once a
 * day, after setup, it sends `PUT <counter_url>/v1/installs/<install_id>` with `{"version": "<version>"}`, and
 * nothing else. On unless the owner turned it off.
 */
export interface InstallCountStatus {
  enabled: boolean;
  /** The counter, run by flaremail's maintainer. Its public count is at `<counter_url>/v1/count`. */
  counter_url: string;
  /** This deployment's random ID, made at the first send. Null before it, and after counting is turned off. */
  install_id: string | null;
  /** The release sent with it: the one this deployment runs. */
  version: string;
  /** When it was last sent. */
  sent_at: Millis | null;
  /** Why the last send failed, or null when it worked. */
  send_error: string | null;
}

/** `PUT /v1/install-count`. */
export interface InstallCountSettings {
  /** False stops sending and asks the counter to delete this install; true sends again, under a new ID. */
  enabled: boolean;
}

// ---------------------------------------------------------------- helpers

export const SYSTEM_FLAGS = [
  "\\Seen",
  "\\Answered",
  "\\Flagged",
  "\\Deleted",
  "\\Draft",
] as const;

export const MAX_RECIPIENTS = 50;
export const MAX_MESSAGE_BYTES = 25 * 1024 * 1024;
