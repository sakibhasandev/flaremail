// Messages: listing, reading, syncing and changing them.

import type { SmartTabsResult, SpamFilterResult } from "./ai";
import type { Id, Millis } from "./common";
import type { DetailsFeedback, KeyDetails } from "./details";
import type { Category, FolderRole } from "./folders";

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
  /**
   * The picture of the mailbox on this deployment that the message is from, for
   * `GET /v1/pictures/{picture}`. Only in a message's detail and a conversation's messages
   * (`thread`), and only when the message is known to be from that mailbox: its checks prove
   * the sender's domain, or it is the mailbox's own mail in Sent or Drafts.
   */
  from_picture?: Id;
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

export const SYSTEM_FLAGS = [
  "\\Seen",
  "\\Answered",
  "\\Flagged",
  "\\Deleted",
  "\\Draft",
] as const;

export const MAX_MESSAGE_BYTES = 25 * 1024 * 1024;
