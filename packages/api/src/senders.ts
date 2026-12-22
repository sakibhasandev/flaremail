// Sender lists: whose mail always goes to Junk, or always skips it.

import type { Millis } from "./common";

export type SenderAction = "block" | "allow";

export interface SenderRule {
  /** A full address (`someone@example.com`) or a whole domain (`@example.com`). */
  pattern: string;
  action: SenderAction;
  created_at: Millis;
}

export interface CreateSenderRuleRequest {
  pattern: string;
  action: SenderAction;
}
