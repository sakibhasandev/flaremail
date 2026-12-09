// Inputs and outputs of the Mailbox object's RPC methods that are not part
// of the public API.

import type {
  EmailAddress,
  Envelope,
  FolderRole,
  MessageAi,
  MimePart,
  SendResult,
  SpamFilterResult,
} from "@flaremail/api";
import type { JunkVerdict } from "../mail/auth-results";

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
   * The spam filter's answer, when the mailbox has the filter on and `needsSpamCheck` said
   * to ask. Applied only when neither a sender list nor authentication decides.
   */
  spam?: SpamFilterResult;
}

/** What `needsSpamCheck` reads of a delivery. */
export interface SpamCheckInput {
  dedupe_key: string;
  sender: string | null;
  junk: JunkVerdict;
  /** The message's In-Reply-To and References. */
  refs: string[];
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

export type BeginSendResult =
  | { status: "started"; outbound_id: number }
  | { status: "replay"; result: SendResult }
  | { status: "in_progress" }
  | { status: "limit"; sends_today: number; limit: number };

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
