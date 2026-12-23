// The directory's tables in D1: domains, addresses, mailboxes, users and
// credentials. Mail itself is not stored here (see the Mailbox Durable Object
// and R2). `pnpm --filter @flaremail/core db:generate` writes a migration to
// apps/worker/migrations/directory after a change here.

import { sql } from "drizzle-orm";
import { check, index, integer, primaryKey, sqliteTable, text, unique, uniqueIndex, type AnySQLiteColumn } from "drizzle-orm/sqlite-core";
import type {
  ApiKeyKind,
  DomainSetupStep,
  DomainStatus,
  ImportJob,
  ImportStatus,
  MailboxAiSettings,
  MailboxStatus,
  Permission,
  Role,
  ScopeType,
  WebhookEventType,
} from "@flaremail/api";

const MAILBOX_STATUSES = ["active", "disabled"] as const satisfies readonly MailboxStatus[];
const DOMAIN_STATUSES = ["pending", "active", "error"] as const satisfies readonly DomainStatus[];
const ROLES = ["owner", "domain_admin", "member"] as const satisfies readonly Role[];
const SCOPE_TYPES = ["deployment", "domain", "mailbox"] as const satisfies readonly ScopeType[];
const API_KEY_KINDS = ["api", "mcp"] as const satisfies readonly ApiKeyKind[];
const IMPORT_STATUSES = ["running", "waiting", "done", "failed"] as const satisfies readonly ImportStatus[];

/** A required reference to another table's row, deleted along with that row. */
const belongsTo = (column: () => AnySQLiteColumn) => text().notNull().references(column, { onDelete: "cascade" });

/** `column IN ('a', 'b')`, for a CHECK constraint. */
const oneOf = (column: AnySQLiteColumn, values: readonly string[]) =>
  sql`${column} IN (${sql.raw(values.map((v) => `'${v}'`).join(", "))})`;

export const settings = sqliteTable("settings", {
  key: text().primaryKey(),
  value: text().notNull(),
});

export const mailboxes = sqliteTable(
  "mailboxes",
  {
    id: text().primaryKey(),
    display_name: text().notNull(),
    status: text({ enum: MAILBOX_STATUSES }).notNull().default("active"),
    quota_bytes: integer(),
    daily_send_limit: integer().notNull().default(500),
    /** Which AI features are on. A feature left out is off: read it with `aiSettings()`. Admins change it. */
    ai: text({ mode: "json" }).$type<Partial<MailboxAiSettings>>().notNull().default({}),
    /**
     * The Vectorize index that search by meaning keeps the mailbox's vectors in, while
     * `ai.semantic_search` is on (docs/ai-features.md, 4.9). Each time the feature is turned
     * on the mailbox gets a new one, and turning it off deletes it.
     */
    search_index: text(),
    /** Its picture's ID, which names the image in the file store (pictures.ts). Each new picture gets a new one. */
    picture: text(),
    created_at: integer().notNull(),
  },
  (t) => [check("mailboxes_status", oneOf(t.status, MAILBOX_STATUSES)), uniqueIndex("mailboxes_picture").on(t.picture)],
);

export const domains = sqliteTable(
  "domains",
  {
    id: text().primaryKey(),
    name: text().notNull().unique(),
    zone_id: text(),
    zone_name: text(),
    status: text({ enum: DOMAIN_STATUSES }).notNull().default("pending"),
    catch_all_mailbox_id: text().references(() => mailboxes.id, { onDelete: "set null" }),
    /** The result of each setup step, and warnings for the owner. */
    setup: text({ mode: "json" }).$type<DomainSetupStep[]>().notNull().default([]),
    warnings: text({ mode: "json" }).$type<string[]>().notNull().default([]),
    /** Email Sending's identifier for this domain, used to change its settings. */
    sending_subdomain_id: text(),
    created_at: integer().notNull(),
  },
  (t) => [check("domains_status", oneOf(t.status, DOMAIN_STATUSES))],
);

export const addresses = sqliteTable(
  "addresses",
  {
    id: text().primaryKey(),
    local_part: text().notNull(),
    domain_id: belongsTo(() => domains.id),
    /** Set for addresses on a subdomain, which need a routing rule each. */
    routing_rule_id: text(),
    created_at: integer().notNull(),
  },
  (t) => [unique("addresses_local_part_domain").on(t.local_part, t.domain_id)],
);

export const addressTargets = sqliteTable(
  "address_targets",
  {
    address_id: belongsTo(() => addresses.id),
    mailbox_id: belongsTo(() => mailboxes.id),
  },
  (t) => [primaryKey({ columns: [t.address_id, t.mailbox_id] }), index("address_targets_mailbox").on(t.mailbox_id)],
);

export const users = sqliteTable(
  "users",
  {
    id: text().primaryKey(),
    /** The address the person signs in to Access with, lowercased. */
    email: text().notNull().unique(),
    role: text({ enum: ROLES }).notNull(),
    created_at: integer().notNull(),
    last_sign_in_at: integer(),
  },
  (t) => [check("users_role", oneOf(t.role, ROLES))],
);

export const mailboxAccess = sqliteTable(
  "mailbox_access",
  {
    user_id: belongsTo(() => users.id),
    mailbox_id: belongsTo(() => mailboxes.id),
  },
  (t) => [primaryKey({ columns: [t.user_id, t.mailbox_id] }), index("mailbox_access_mailbox").on(t.mailbox_id)],
);

export const domainAdmins = sqliteTable(
  "domain_admins",
  {
    user_id: belongsTo(() => users.id),
    domain_id: belongsTo(() => domains.id),
  },
  (t) => [primaryKey({ columns: [t.user_id, t.domain_id] })],
);

export const appPasswords = sqliteTable(
  "app_passwords",
  {
    id: text().primaryKey(),
    user_id: belongsTo(() => users.id),
    mailbox_id: belongsTo(() => mailboxes.id),
    label: text().notNull(),
    secret_hash: text().notNull().unique(),
    created_at: integer().notNull(),
    last_used_at: integer(),
  },
  (t) => [index("app_passwords_user").on(t.user_id)],
);

export const apiKeys = sqliteTable(
  "api_keys",
  {
    id: text().primaryKey(),
    label: text().notNull(),
    secret_hash: text().notNull().unique(),
    /** `mcp` keys work only at the MCP server, for AI agents (http/mcp.ts). */
    kind: text({ enum: API_KEY_KINDS }).notNull().default("api"),
    scope_type: text({ enum: SCOPE_TYPES }).notNull(),
    scope_id: text(),
    permissions: text({ mode: "json" }).$type<Permission[]>().notNull(),
    created_by: text().references(() => users.id, { onDelete: "set null" }),
    created_at: integer().notNull(),
    last_used_at: integer(),
  },
  (t) => [check("api_keys_scope_type", oneOf(t.scope_type, SCOPE_TYPES))],
);

export const webhooks = sqliteTable(
  "webhooks",
  {
    id: text().primaryKey(),
    scope_type: text({ enum: SCOPE_TYPES }).notNull(),
    scope_id: text(),
    url: text().notNull(),
    signing_secret: text().notNull(),
    events: text({ mode: "json" }).$type<WebhookEventType[]>().notNull(),
    created_by: text().references(() => users.id, { onDelete: "set null" }),
    created_at: integer().notNull(),
  },
  (t) => [check("webhooks_scope_type", oneOf(t.scope_type, SCOPE_TYPES))],
);

/** Failed app-password logins, counted per key in fixed windows. */
export const throttle = sqliteTable("throttle", {
  key: text().primaryKey(),
  window_start: integer().notNull(),
  count: integer().notNull(),
});

/**
 * Imports from other providers over IMAP. Each import runs in its own
 * MailImport Durable Object, which publishes its progress here.
 */
export const imports = sqliteTable(
  "imports",
  {
    id: text().primaryKey(),
    mailbox_id: belongsTo(() => mailboxes.id),
    /**
     * The account mail comes from and its server, lowercased, to refuse a
     * second import of the same account into the same mailbox at once.
     */
    account: text().notNull(),
    host: text().notNull(),
    status: text({ enum: IMPORT_STATUSES }).notNull(),
    /** The ImportJob as the import last published it. */
    job: text({ mode: "json" }).$type<ImportJob>().notNull(),
    created_at: integer().notNull(),
    updated_at: integer().notNull(),
  },
  (t) => [
    check("imports_status", oneOf(t.status, IMPORT_STATUSES)),
    index("imports_mailbox").on(t.mailbox_id, t.created_at),
  ],
);
