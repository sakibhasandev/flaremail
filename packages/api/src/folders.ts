// Folders, their counts, and the inbox's tabs.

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
