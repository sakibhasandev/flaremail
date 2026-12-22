// The mailbox's sender lists: addresses and domains it always allows or always blocks.

import { asc, eq, inArray } from "drizzle-orm";
import type { SenderAction, SenderRule } from "@flaremail/api";
import { senderRules } from "./schema";
import type { MailboxStore } from "./store";

/** The sender lists. */
export class SenderRules {
  private readonly db: MailboxStore["db"];

  constructor(store: MailboxStore) {
    this.db = store.db;
  }

  ruleFor(sender: string | null): SenderAction | null {
    if (!sender) return null;
    const at = sender.lastIndexOf("@");
    const domain = at >= 0 ? sender.slice(at) : null;
    const rows = this.db
      .select({ pattern: senderRules.pattern, action: senderRules.action })
      .from(senderRules)
      .where(inArray(senderRules.pattern, [sender, domain ?? sender]))
      .all();
    // A rule for the exact address wins over one for its domain.
    const exact = rows.find((r) => r.pattern === sender);
    return (exact ?? rows[0])?.action ?? null;
  }

  list(): SenderRule[] {
    return this.db
      .select({ pattern: senderRules.pattern, action: senderRules.action, created_at: senderRules.created_at })
      .from(senderRules)
      .orderBy(asc(senderRules.pattern))
      .all();
  }

  put(pattern: string, action: SenderAction): SenderRule {
    const now = Date.now();
    this.db
      .insert(senderRules)
      .values({ pattern, action, created_at: now })
      .onConflictDoUpdate({ target: senderRules.pattern, set: { action } })
      .run();
    return { pattern, action, created_at: now };
  }

  delete(pattern: string): boolean {
    const gone = this.db
      .delete(senderRules)
      .where(eq(senderRules.pattern, pattern))
      .returning({ pattern: senderRules.pattern })
      .all();
    return gone.length > 0;
  }
}
