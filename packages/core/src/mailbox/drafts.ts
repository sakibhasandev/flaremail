// Drafts, and what sending one does to it and to the message it answers.

import { and, eq, inArray, notInArray, or } from "drizzle-orm";
import type { Changes } from "./changes";
import type { Folders } from "./folders";
import { messages } from "./schema";
import type { MailboxStore } from "./store";
import type { AfterSendInput } from "./types";

/** Finds and deletes drafts. */
export class Drafts {
  private readonly db: MailboxStore["db"];

  constructor(
    store: MailboxStore,
    private readonly folders: Folders,
    private readonly changes: Changes,
  ) {
    this.db = store.db;
  }

  /** A draft by ID: a message in Drafts or flagged \Draft. Undefined for any other message. */
  private row(id: string) {
    return this.db
      .select({ id: messages.id, in_reply_to: messages.in_reply_to, refs: messages.refs })
      .from(messages)
      .where(and(eq(messages.id, id), or(eq(messages.draft, 1), inArray(messages.folder_id, this.folders.withRoles(["drafts"])))))
      .get();
  }

  /**
   * Deletes a draft that was sent or saved again. Any other message is left
   * alone, so an ID given as a draft's cannot delete mail.
   */
  async delete(id: string): Promise<boolean> {
    if (typeof id !== "string" || !this.row(id)) return false;
    await this.changes.batch({ action: "delete", ids: [id] });
    return true;
  }

  /**
   * The messages a draft answers or forwards, found by Message-ID: a reply
   * names its original in In-Reply-To, a forward only in References. Drafts
   * keep no other record of it, so this is how a draft reopened from Drafts
   * and sent still marks its original.
   */
  private original(id: string): { ids: string[]; forwarded: boolean } | null {
    const draft = this.row(id);
    if (!draft) return null;
    const refs = JSON.parse(draft.refs) as string[];
    const target = draft.in_reply_to ?? refs[refs.length - 1];
    if (!target) return null;
    const ids = this.db
      .select({ id: messages.id })
      .from(messages)
      .where(and(eq(messages.message_id, target), notInArray(messages.folder_id, this.folders.withRoles(["drafts"]))))
      .limit(20)
      .all()
      .map((r) => r.id);
    return ids.length ? { ids, forwarded: draft.in_reply_to === null } : null;
  }

  /**
   * After a send: deletes the draft it was written in, if `draft_id` is a
   * draft, and marks the message it answers \Answered or forwards
   * $Forwarded. Without `original_id`, the draft says which message that is.
   */
  async afterSend(input: AfterSendInput): Promise<void> {
    let original = input.original_id !== undefined ? { ids: [input.original_id], forwarded: input.forwarded === true } : null;
    if (input.draft_id !== undefined) {
      original ??= typeof input.draft_id === "string" ? this.original(input.draft_id) : null;
      await this.delete(input.draft_id);
    }
    if (original) {
      await this.changes.batch({ action: "flags", ids: original.ids, flags: { add: [original.forwarded ? "$Forwarded" : "\\Answered"] } });
    }
  }
}
