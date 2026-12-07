-- The directory: domains, addresses, mailboxes, users and credentials.
-- Mail itself is not stored here (see the Mailbox Durable Object and R2).

CREATE TABLE settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE mailboxes (
  id TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
  quota_bytes INTEGER,
  daily_send_limit INTEGER NOT NULL DEFAULT 500,
  created_at INTEGER NOT NULL
);

CREATE TABLE domains (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  zone_id TEXT,
  zone_name TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'active', 'error')),
  catch_all_mailbox_id TEXT REFERENCES mailboxes (id) ON DELETE SET NULL,
  -- JSON: the result of each setup step, and warnings for the owner.
  setup TEXT NOT NULL DEFAULT '[]',
  warnings TEXT NOT NULL DEFAULT '[]',
  -- Email Sending's identifier for this domain, used to change its settings.
  sending_subdomain_id TEXT,
  created_at INTEGER NOT NULL
);

CREATE TABLE addresses (
  id TEXT PRIMARY KEY,
  local_part TEXT NOT NULL,
  domain_id TEXT NOT NULL REFERENCES domains (id) ON DELETE CASCADE,
  -- Set for addresses on a subdomain, which need a routing rule each.
  routing_rule_id TEXT,
  created_at INTEGER NOT NULL,
  UNIQUE (local_part, domain_id)
);

CREATE TABLE address_targets (
  address_id TEXT NOT NULL REFERENCES addresses (id) ON DELETE CASCADE,
  mailbox_id TEXT NOT NULL REFERENCES mailboxes (id) ON DELETE CASCADE,
  PRIMARY KEY (address_id, mailbox_id)
);
CREATE INDEX address_targets_mailbox ON address_targets (mailbox_id);

CREATE TABLE users (
  id TEXT PRIMARY KEY,
  -- The address the person signs in to Access with, lowercased.
  email TEXT NOT NULL UNIQUE,
  role TEXT NOT NULL CHECK (role IN ('owner', 'domain_admin', 'member')),
  created_at INTEGER NOT NULL,
  last_sign_in_at INTEGER
);

CREATE TABLE mailbox_access (
  user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  mailbox_id TEXT NOT NULL REFERENCES mailboxes (id) ON DELETE CASCADE,
  PRIMARY KEY (user_id, mailbox_id)
);
CREATE INDEX mailbox_access_mailbox ON mailbox_access (mailbox_id);

CREATE TABLE domain_admins (
  user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  domain_id TEXT NOT NULL REFERENCES domains (id) ON DELETE CASCADE,
  PRIMARY KEY (user_id, domain_id)
);

CREATE TABLE app_passwords (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  mailbox_id TEXT NOT NULL REFERENCES mailboxes (id) ON DELETE CASCADE,
  label TEXT NOT NULL,
  secret_hash TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER
);
CREATE INDEX app_passwords_user ON app_passwords (user_id);

CREATE TABLE api_keys (
  id TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  secret_hash TEXT NOT NULL UNIQUE,
  scope_type TEXT NOT NULL CHECK (scope_type IN ('deployment', 'domain', 'mailbox')),
  scope_id TEXT,
  -- JSON array of 'read', 'send', 'manage'.
  permissions TEXT NOT NULL,
  created_by TEXT REFERENCES users (id) ON DELETE SET NULL,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER
);

CREATE TABLE webhooks (
  id TEXT PRIMARY KEY,
  scope_type TEXT NOT NULL CHECK (scope_type IN ('deployment', 'domain', 'mailbox')),
  scope_id TEXT,
  url TEXT NOT NULL,
  signing_secret TEXT NOT NULL,
  -- JSON array of event types.
  events TEXT NOT NULL,
  created_by TEXT REFERENCES users (id) ON DELETE SET NULL,
  created_at INTEGER NOT NULL
);

-- Failed app-password logins, counted per key in fixed windows.
CREATE TABLE throttle (
  key TEXT PRIMARY KEY,
  window_start INTEGER NOT NULL,
  count INTEGER NOT NULL
);
