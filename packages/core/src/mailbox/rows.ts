// Rows of `folders` and `messages` as the parts of a mailbox read them: which columns each
// needs, and how they become what the API answers with.

import { sql, type SQL } from "drizzle-orm";
import type { EmailAddress, KeyDetails, MessageSummary, MimePart } from "@flaremail/api";
import type { UidRange } from "../lib/uidset";
import { attachmentPreview } from "../mail/mime";
import { unsubscribeFromHeader } from "../mail/unsubscribe";
import { rowFlags } from "./flags";
import { folders, messages } from "./schema";

export type FolderRow = typeof folders.$inferSelect;

export type MessageRow = typeof messages.$inferSelect;

/** What a message summary needs: every column but the header, MIME structure and the like. */
export const SUMMARY = {
  seq: messages.seq,
  id: messages.id,
  folder_id: messages.folder_id,
  uid: messages.uid,
  modseq: messages.modseq,
  seen: messages.seen,
  answered: messages.answered,
  flagged: messages.flagged,
  deleted: messages.deleted,
  draft: messages.draft,
  keywords: messages.keywords,
  received_at: messages.received_at,
  date: messages.date,
  size: messages.size,
  thread_id: messages.thread_id,
  message_id: messages.message_id,
  in_reply_to: messages.in_reply_to,
  from_json: messages.from_json,
  to_json: messages.to_json,
  cc_json: messages.cc_json,
  subject: messages.subject,
  snippet: messages.snippet,
  has_attachments: messages.has_attachments,
  category: messages.category,
  r2_key: messages.r2_key,
};

export type SummaryRow = Pick<MessageRow, keyof typeof SUMMARY>;

export function toSummary(row: SummaryRow): MessageSummary {
  return {
    id: row.id,
    folder_id: row.folder_id,
    uid: row.uid,
    modseq: row.modseq,
    flags: rowFlags(row),
    received_at: row.received_at,
    date: row.date,
    size: row.size,
    thread_id: row.thread_id,
    message_id: row.message_id,
    in_reply_to: row.in_reply_to,
    from: row.from_json ? (JSON.parse(row.from_json) as EmailAddress) : null,
    to: JSON.parse(row.to_json) as EmailAddress[],
    cc: JSON.parse(row.cc_json) as EmailAddress[],
    subject: row.subject,
    snippet: row.snippet,
    has_attachments: row.has_attachments === 1,
    category: row.category,
  };
}

export const LIST = {
  ...SUMMARY,
  /** Folder and search pages also read the structure of messages with attachments, to name them. */
  attachment_structure: sql<string | null>`CASE WHEN ${messages.has_attachments} = 1 THEN ${messages.structure} END`,
  /** The header, only for mail from a list: the rest never need it read. */
  unsubscribe_header: sql<string | null>`CASE WHEN instr(lower(${messages.header}), 'list-unsubscribe:') > 0 THEN ${messages.header} END`,
  /** What key details found, without the rest of what AI features worked out. */
  details: sql<string | null>`json_extract(${messages.ai}, '$.details')`,
};

export function toListSummary(
  row: SummaryRow & { attachment_structure: string | null; unsubscribe_header: string | null; details: string | null },
): MessageSummary {
  const summary = toSummary(row);
  if (row.details) summary.details = JSON.parse(row.details) as KeyDetails;
  if (row.attachment_structure) {
    summary.attachment_preview = attachmentPreview(JSON.parse(row.attachment_structure) as MimePart);
  }
  const unsubscribe = row.unsubscribe_header ? unsubscribeFromHeader(row.unsubscribe_header) : undefined;
  if (unsubscribe) summary.list_unsubscribe = unsubscribe;
  return summary;
}

/** What changing or removing a message reads: its place, flags, size and object, not its header or structure. */
export const TARGET = {
  seq: messages.seq,
  id: messages.id,
  folder_id: messages.folder_id,
  uid: messages.uid,
  modseq: messages.modseq,
  seen: messages.seen,
  answered: messages.answered,
  flagged: messages.flagged,
  deleted: messages.deleted,
  draft: messages.draft,
  keywords: messages.keywords,
  size: messages.size,
  r2_key: messages.r2_key,
  category: messages.category,
  thread_id: messages.thread_id,
};

export type TargetRow = Pick<MessageRow, keyof typeof TARGET>;

/**
 * The condition that a message of a folder has a UID in `ranges`. The ranges
 * go in as one JSON parameter, however many there are (SQLite allows only so
 * many bound parameters), and each is looked up in the folder's UID index.
 */
export function uidsIn(folderId: number, ranges: UidRange[]): SQL {
  const json = JSON.stringify(ranges);
  return sql`${messages.uid} IN (SELECT m.uid FROM json_each(${json}) AS r CROSS JOIN ${messages} AS m WHERE m.folder_id = ${folderId} AND m.uid BETWEEN r.value ->> 0 AND r.value ->> 1)`;
}
