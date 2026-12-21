// The Mailbox object's full-text index, for queries. It is an FTS5 virtual
// table, created by a hand-written migration (migrations/mailbox/0001_search.sql),
// so it lives outside schema.ts, where drizzle-kit would make it a plain table.

import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

/** One row per message, keyed by the message's `seq`. */
export const search = sqliteTable("search", {
  rowid: integer().notNull(),
  sender: text().notNull(),
  recipients: text().notNull(),
  subject: text().notNull(),
  body: text().notNull(),
});
