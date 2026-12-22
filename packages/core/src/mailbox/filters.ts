// The conditions that lists and searches put on messages: read or not, starred or not, and inbox tabs.

import { eq, inArray, isNull, or, type SQL } from "drizzle-orm";
import type { AnySQLiteColumn } from "drizzle-orm/sqlite-core";
import type { Category } from "@flaremail/api";
import type { MessageFilter } from "./types";

/** The columns of `messages`, or of an alias of it, that list conditions read. */
export type ListColumns = Record<"folder_id" | "category" | "thread_id" | "seen" | "flagged" | "received_at" | "seq", AnySQLiteColumn>;

export const MESSAGE_FILTERS: Record<MessageFilter, (t: ListColumns) => SQL> = {
  unread: (t) => eq(t.seen, 0),
  read: (t) => eq(t.seen, 1),
  starred: (t) => eq(t.flagged, 1),
  unstarred: (t) => eq(t.flagged, 0),
};

/**
 * In a list grouped by thread, each filter asks whether any message of a
 * conversation in the list passes a test, or whether none does.
 */
export const CONVERSATION_FILTERS: Record<MessageFilter, { any: boolean; test: (t: ListColumns) => SQL }> = {
  unread: { any: true, test: (t) => eq(t.seen, 0) },
  read: { any: false, test: (t) => eq(t.seen, 0) },
  starred: { any: true, test: (t) => eq(t.flagged, 1) },
  unstarred: { any: false, test: (t) => eq(t.flagged, 1) },
};

/** Mail in some inbox tabs; `primary` stands for mail in no category. */
export function inCategories(t: ListColumns, categories: (Category | "primary")[]): SQL | undefined {
  if (categories.length === 0) return undefined;
  const named = categories.filter((c): c is Category => c !== "primary");
  return or(named.length ? inArray(t.category, named) : undefined, categories.includes("primary") ? isNull(t.category) : undefined);
}
