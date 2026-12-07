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
