// Filters: what a mailbox does with mail that matches, as it arrives.

import type { Id, Millis } from "./common";
import type { Category } from "./folders";

/** The most filters a mailbox can have: each is checked against every message that arrives. */
export const MAX_FILTERS = 200;

/** What a message must match: all of the conditions given, and at least one. */
export interface FilterConditions {
  /**
   * The sender is any of these: an address, `@example.com` for everyone at a domain, or
   * words that follow each other in the sender's name or address, such as `City Bank`.
   */
  from?: string[];
  /** Someone in To or Cc is any of these, written as in `from`. */
  to?: string[];
  /** Whole words that the subject has. `"a phrase"` and `OR` work as in search. */
  subject?: string;
  /**
   * Whole words that the message has anywhere: sender, recipients, subject or text.
   * `"a phrase"`, `OR` and `from:`, `to:`, `subject:` and `body:` work as in search. Search's
   * other operators, such as `is:unread`, are refused.
   */
  words?: string;
  /** When true, the message has an attachment. */
  has_attachment?: boolean;
}

/** What is done with a message that matches: at least one of these. */
export interface FilterActions {
  /** The folder it goes to instead of the Inbox: Archive, Trash or one the person made. */
  folder_id?: number;
  /** The inbox tab it goes in, whatever its sender and headers say; `primary` for none. */
  category?: Category | "primary";
  mark_read?: boolean;
  star?: boolean;
}

/**
 * A filter. All that match a message apply, in the order they are listed; where two choose
 * different folders or tabs, the first one's holds. Mail that goes to Junk is not filtered.
 */
export interface FilterRule {
  id: Id;
  conditions: FilterConditions;
  /** When `folder_id` names a folder deleted since, mail stays in the Inbox and the rest still applies. */
  actions: FilterActions;
  created_at: Millis;
  updated_at: Millis;
}

export interface CreateFilterRequest {
  conditions: FilterConditions;
  actions: FilterActions;
}

/** What is left out stays as it is. `conditions` and `actions` are each replaced whole. */
export interface UpdateFilterRequest {
  conditions?: FilterConditions;
  actions?: FilterActions;
  /** Its new place in the list, from 0. */
  position?: number;
}

export interface FilterMatchesRequest {
  conditions: FilterConditions;
}

export interface FilterMatches {
  /** How many messages in the Inbox and Archive match. */
  count: number;
}

export interface ApplyFilterResult {
  /** How many messages in the Inbox and Archive matched, and had the filter applied. */
  applied: number;
}
