-- Imports from other providers over IMAP. Each import runs in its own
-- MailImport Durable Object, which publishes its progress here.

CREATE TABLE imports (
  id TEXT PRIMARY KEY,
  mailbox_id TEXT NOT NULL REFERENCES mailboxes (id) ON DELETE CASCADE,
  -- The account mail comes from and its server, lowercased, to refuse a
  -- second import of the same account into the same mailbox at once.
  account TEXT NOT NULL,
  host TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('running', 'waiting', 'done', 'failed')),
  -- JSON: the ImportJob as the import last published it.
  job TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX imports_mailbox ON imports (mailbox_id, created_at);
