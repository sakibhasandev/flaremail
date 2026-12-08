// Lists group mail by conversation, as Gmail does: each row stands for a
// thread's messages in the list, and acting on the row acts on all of them.

import type { ConversationCounts, MessageSummary } from "@flaremail/api";
import { hasFlag } from "./format";

/** The messages a row stands for: its conversation's in the list, or just its own. */
export function rowIds(m: MessageSummary): string[] {
  return m.conversation?.ids ?? [m.id];
}

export function rowUnread(m: MessageSummary): boolean {
  return m.conversation ? m.conversation.unread : !hasFlag(m.flags, "\\Seen");
}

export function rowStarred(m: MessageSummary): boolean {
  return m.conversation ? m.conversation.flagged : hasFlag(m.flags, "\\Flagged");
}

/** Counts as a grouped list shows them: conversations, where the server counts them. */
export function listCounts(c: { total: number; unseen: number; threads?: ConversationCounts } | undefined): ConversationCounts {
  return c?.threads ?? { total: c?.total ?? 0, unseen: c?.unseen ?? 0 };
}

/**
 * What opening a conversation marks read: those of `messages` that are unread and not
 * among the ids already `looked` at since it was opened.
 */
export function readOnOpen(messages: Pick<MessageSummary, "id" | "flags">[], looked: ReadonlySet<string>): string[] {
  return messages.filter((m) => !looked.has(m.id) && !hasFlag(m.flags, "\\Seen")).map((m) => m.id);
}

/** What has been looked at in an open conversation: since which message was opened, and which messages. */
export interface Looked {
  open?: string;
  ids: ReadonlySet<string>;
}

type Flagged = Pick<MessageSummary, "id" | "flags">;

/**
 * One look at an open conversation: which of its messages to mark read now, and what has
 * been looked at since it opened. `others` are its other messages in the same folder.
 * Only fresh copies are looked at: a cached copy can say a message is read that was since
 * marked unread elsewhere, and looking at that would leave it unread.
 */
export function lookAtOpen(
  looked: Looked,
  open: Flagged,
  others: Flagged[],
  fresh: { message: boolean; thread: boolean },
): { looked: Looked; read: string[] } {
  const before = looked.open === open.id ? looked.ids : new Set<string>();
  const seen = [...(fresh.message ? [open] : []), ...(fresh.thread ? others.filter((t) => t.id !== open.id) : [])];
  const read = readOnOpen(seen, before);
  return { looked: { open: open.id, ids: new Set([...before, ...seen.map((m) => m.id)]) }, read };
}

/**
 * A row's conversation's messages in the row's own folder, as the reader acts on them:
 * what moving the row moves in a list that mixes folders, such as Starred, where the row
 * can also stand for a reply in Sent or a draft. `thread` is the whole conversation.
 */
export function rowIdsInFolder(m: MessageSummary, thread: Pick<MessageSummary, "id" | "folder_id">[]): string[] {
  const listed = new Set(rowIds(m));
  return [m.id, ...thread.filter((t) => t.id !== m.id && t.folder_id === m.folder_id && listed.has(t.id)).map((t) => t.id)];
}
