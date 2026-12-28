// Inputs and outputs of the Mailbox object's RPC methods that are not part
// of the public API.

import type {
  Category,
  DetailsFeedback,
  EmailAddress,
  Envelope,
  FlagChange,
  FolderRole,
  KeyDetails,
  MessageAi,
  MessageIndexEntry,
  MimePart,
  SearchSort,
  SendResult,
  SmartTabsResult,
  SpamFilterResult,
} from "@flaremail/api";
import type { AuthResults, JunkVerdict } from "../mail/auth-results";

/** What the index keeps about a message, extracted once when it is stored. */
export interface IndexFields {
  header: string;
  structure: MimePart;
  envelope: Envelope;
  date: number | null;
  message_id: string | null;
  in_reply_to: string | null;
  references: string[];
  from: EmailAddress | null;
  to: EmailAddress[];
  cc: EmailAddress[];
  subject: string;
  snippet: string;
  has_attachments: boolean;
}

export interface SearchFields {
  sender: string;
  recipients: string;
  subject: string;
  body: string;
}

export interface StoredObject {
  r2_key: string;
  size: number;
  received_at: number;
  index: IndexFields;
  search: SearchFields;
}

export interface DeliverInput extends StoredObject {
  /** Repeated deliveries of the same message to this mailbox are stored once. */
  dedupe_key: string;
  /** The From address, lowercased, checked against the mailbox's sender lists. */
  sender: string | null;
  junk: JunkVerdict;
  quota_bytes: number | null;
  /**
   * The spam filter's answer, when the mailbox has the filter on and `arrivalQuestions` said
   * to ask. Applied only when neither a sender list nor authentication decides.
   */
  spam?: SpamFilterResult;
  /** Smart tabs' answer, when the mailbox has them on and `arrivalQuestions` said to ask. */
  tab?: SmartTabsResult;
  /**
   * What key details found, when the mailbox has them on and `arrivalQuestions` said to
   * look. Kept only for mail that goes to the Inbox without a warning.
   */
  details?: KeyDetails;
}

/** What `arrivalQuestions` reads of a delivery. */
export interface ArrivalCheckInput {
  dedupe_key: string;
  sender: string | null;
  junk: JunkVerdict;
  /** The message's In-Reply-To and References. */
  refs: string[];
  /** Whether the mailbox has the spam filter on. */
  spam_filter: boolean;
  /** Whether the mailbox has smart tabs on and the header rules found no tab. */
  smart_tabs: boolean;
  /** Whether the mailbox has key details on. */
  key_details: boolean;
}

/**
 * How a mailbox wants key details looked for: not at all, with patterns only, or with
 * patterns and then Workers AI for what they cannot find.
 */
export type DetailsSearch = "none" | "patterns" | "model";

/** Which of the classifier's questions a mailbox wants asked about a delivery, and how to look for key details. */
export interface ArrivalQuestions {
  spam: boolean;
  tab: boolean;
  details: DetailsSearch;
}

/** How a batch changes the mailbox, beyond the request itself. */
export interface BatchOptions {
  /**
   * The mailbox's ID, given when its spam filter is on. Moving mail into or out of
   * Junk, or marking it `$Junk` or `$NotJunk`, then keeps it as an example of spam or
   * of good mail, and queues a job to embed it (docs/ai-features.md, 4.2).
   */
  spam_examples_for?: string;
}

/** A spam example waiting to be embedded: what the embedding is made from. */
export interface PendingSpamExample {
  message_id: string;
  sender: string;
  subject: string;
  /** The start of the body. */
  body: string;
}

/** A message waiting for its vector in the search index: what the vector is made from. */
export interface SearchIndexItem {
  id: string;
  /** The sender's name and address. */
  sender: string;
  /** Recipients' names and addresses. */
  recipients: string;
  subject: string;
  /** The start of the text. */
  body: string;
}

/** What a search index job has to do: vectors to make and vectors to delete. */
export interface SearchIndexWork {
  items: SearchIndexItem[];
  /** The `seq` the index covers once `items` are in it. */
  upto: number;
  /** Messages deleted since their vector went in. */
  deletes: string[];
}

export type DeliverResult =
  | { status: "stored"; id: string; folder_id: number; uid: number; junk: boolean; ai?: MessageAi }
  | { status: "duplicate" }
  | { status: "full" };

export type FolderRef = number | FolderRole;

export interface AppendInput extends StoredObject {
  folder: FolderRef;
  flags: string[];
  /** When set, the append fails if it would take the mailbox over this many bytes. */
  quota_bytes?: number | null;
}

export type MessageFilter = "unread" | "read" | "starred" | "unstarred";

/** What `listMessages` lists. */
export interface ListOptions {
  /** A folder, or `all`: every folder but Junk and Trash, like Gmail's All Mail. */
  folder?: FolderRef | "all";
  thread?: string;
  /** With `thread`: of a conversation with more messages than a page holds, the newest instead of the oldest. */
  newest?: boolean;
  /** One row per conversation: its newest message in the list. */
  group?: "thread";
  is?: MessageFilter;
  /** `primary` stands for mail in no category. */
  categories?: (Category | "primary")[];
  limit?: number;
  cursor?: string;
}

/** What `search` looks for. */
export interface SearchOptions {
  q: string;
  folder?: FolderRef;
  /** The IANA time zone that `after:` and `before:` days are in; UTC if left out. */
  tz?: string;
  limit?: number;
  cursor?: string;
  /** `relevance`: the best matches first, by reciprocal rank fusion of the full-text index's own ranking and `meaning`. */
  sort?: SearchSort;
  /**
   * With `relevance`: messages that search by meaning found, best first. Those that no
   * longer exist or that the query's operators leave out are dropped here.
   */
  meaning?: string[];
}

/** Which index entries `fetchByUids` reads, and which of their large fields. */
export interface FetchOptions {
  folder: FolderRef;
  uids: string;
  fields: string[];
  changed_since?: number;
  limit?: number;
  cursor?: string;
}

/** One message with its index fields, the key of its raw bytes, and what AI features worked out about it. */
export type StoredMessage = MessageIndexEntry & { r2_key: string; references: string[]; ai: MessageAi | null };

/** What tells whether a message is from who it says (pictures.ts). */
export interface SenderChecks {
  id: string;
  /** The role of the folder it is in. */
  role: FolderRole | null;
  /** The receiving server's checks, or null for a message that did not arrive through it, such as a Sent copy or an import. */
  results: AuthResults | null;
}

/** What `updateMessage` changes of a message. */
export interface MessageUpdate {
  flags?: FlagChange;
  folder_id?: number;
  details_feedback?: DetailsFeedback;
}

/** Where an imported message goes: a role folder, or a folder by name, created when missing. */
export type ImportFolder = { role: FolderRole } | { name: string };

export interface ImportCandidate {
  /** Where the message came from, such as a Gmail message ID. Null when there is nothing stable. */
  key: string | null;
  folder: ImportFolder;
  /** The Message-ID with its angle brackets, as the index stores it. */
  message_id: string | null;
}

export interface ImportItem extends StoredObject {
  key: string | null;
  folder: ImportFolder;
  flags: string[];
}

export type ImportItemResult =
  | { status: "stored"; id: string; folder_id: number }
  | { status: "duplicate" }
  | { status: "full" };

export interface BeginSendInput {
  idempotency_key: string | null;
  subject: string;
  recipients: string[];
  limit: number;
  original_message_id: string | null;
}

export type BeginSendResult =
  | { status: "started"; outbound_id: number }
  | { status: "replay"; result: SendResult }
  | { status: "in_progress" }
  | { status: "limit"; sends_today: number; limit: number };

/** What a send was made from: the draft it was written in, and the message it answers or forwards. */
export interface AfterSendInput {
  draft_id?: string;
  original_id?: string;
  forwarded?: boolean;
}

export interface DeliveryEventInput {
  cloudflare_message_id: string;
  recipient: string;
  status: "delivered" | "deferred" | "bounced" | "failed" | "rejected" | "complained";
  detail: string | null;
}

export type DeliveryEventResult =
  | { matched: false }
  | {
      matched: true;
      outbound_id: number;
      subject: string;
      sent_message_id: string | null;
      /** True when this event is a final failure and the sender has no notice of it yet. */
      notify_failure: boolean;
      original_message_id: string | null;
    };

/** A message as the writing model reads it, for summaries and writing help (docs/ai-features.md, 4.5 and 4.6). */
export interface AiSourceMessage {
  id: string;
  /** Its place in the order messages were stored, which names it in what a summary covers. */
  seq: number;
  from: EmailAddress | null;
  to: EmailAddress[];
  cc: EmailAddress[];
  /** When it was written, or else when it arrived. */
  date: number;
  subject: string;
  /** Its text, from the search index, cut short. */
  body: string;
}

export type AiAnswerKind = "summary" | "replies";

/** What the writing model made, as kept: a summary's bullets and the messages they cover, or suggested replies. */
export type AiAnswerContent = { bullets: string[]; message_ids: string[] } | { replies: string[] };
