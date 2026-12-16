// A mailbox's AI settings (docs/ai-features.md, 3.2). Admins turn features on,
// in Admin → Mailboxes or with PATCH /v1/mailboxes/{mailbox}, because Workers AI
// is billed to the deployment's account. New mailboxes start with the
// deployment's defaults (`mailbox_ai`).

import type { MailboxAiSettings } from "@flaremail/api";

/** Every AI feature a mailbox has a setting for. */
export const AI_FEATURES = [
  "spam_filter",
  "smart_tabs",
  "key_details",
  "summaries",
  "writing_help",
  "semantic_search",
  "assistant",
] as const satisfies readonly (keyof MailboxAiSettings)[];

/** Settings as stored, with every feature they have no setting for off. */
export function aiSettings(stored: Partial<MailboxAiSettings> | null | undefined): MailboxAiSettings {
  return {
    spam_filter: stored?.spam_filter === true,
    smart_tabs: stored?.smart_tabs === true,
    key_details: stored?.key_details === true,
    summaries: stored?.summaries === true,
    writing_help: stored?.writing_help === true,
    semantic_search: stored?.semantic_search === true,
    assistant: stored?.assistant === true,
  };
}
