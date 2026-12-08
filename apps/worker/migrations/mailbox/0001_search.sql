-- The full-text index over sender, recipients, subject and body text. Its
-- rowid is the message's `seq`. Drizzle cannot declare an FTS5 table, so this
-- migration is written by hand; src/mailbox/search.ts describes it for queries.
CREATE VIRTUAL TABLE `search` USING fts5 (
	sender, recipients, subject, body,
	tokenize = 'unicode61 remove_diacritics 2'
);
