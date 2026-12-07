// The directory in D1: domains, addresses, mailboxes, users and credentials.

import type {
  Address,
  ApiKey,
  AppPassword,
  Domain,
  DomainSetupStep,
  Mailbox,
  MailboxStatus,
  Permission,
  Role,
  ScopeType,
  User,
  Webhook,
  WebhookEventType,
} from "@flaremail/api";

// ---------------------------------------------------------------- rows

export interface DomainRow {
  id: string;
  name: string;
  zone_id: string | null;
  zone_name: string | null;
  status: "pending" | "active" | "error";
  catch_all_mailbox_id: string | null;
  setup: string;
  warnings: string;
  sending_subdomain_id: string | null;
  created_at: number;
}

export interface MailboxRow {
  id: string;
  display_name: string;
  status: MailboxStatus;
  quota_bytes: number | null;
  daily_send_limit: number;
  created_at: number;
}

export interface AddressRow {
  id: string;
  local_part: string;
  domain_id: string;
  domain: string;
  routing_rule_id: string | null;
  created_at: number;
}

export interface UserRow {
  id: string;
  email: string;
  role: Role;
  created_at: number;
  last_sign_in_at: number | null;
}

export interface AppPasswordRow {
  id: string;
  user_id: string;
  mailbox_id: string;
  label: string;
  secret_hash: string;
  created_at: number;
  last_used_at: number | null;
}

export interface ApiKeyRow {
  id: string;
  label: string;
  secret_hash: string;
  scope_type: ScopeType;
  scope_id: string | null;
  permissions: string;
  created_by: string | null;
  created_at: number;
  last_used_at: number | null;
}

export interface WebhookRow {
  id: string;
  scope_type: ScopeType;
  scope_id: string | null;
  url: string;
  signing_secret: string;
  events: string;
  created_by: string | null;
  created_at: number;
}

function placeholders(n: number): string {
  return Array.from({ length: n }, () => "?").join(",");
}

async function all<T>(stmt: D1PreparedStatement): Promise<T[]> {
  return (await stmt.all<T>()).results;
}

// ---------------------------------------------------------------- settings

export async function getSetting(db: D1Database, key: string): Promise<string | null> {
  const row = await db.prepare("SELECT value FROM settings WHERE key = ?").bind(key).first<{ value: string }>();
  return row?.value ?? null;
}

export async function setSetting(db: D1Database, key: string, value: string): Promise<void> {
  await db
    .prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value")
    .bind(key, value)
    .run();
}

/** Sets a value only when the key is absent, and returns the stored value. */
export async function getOrInitSetting(db: D1Database, key: string, make: () => string): Promise<string> {
  await db.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)").bind(key, make()).run();
  return (await getSetting(db, key))!;
}

// ---------------------------------------------------------------- domains

export function toDomain(row: DomainRow, addressCount = 0): Domain {
  return {
    id: row.id,
    name: row.name,
    zone_id: row.zone_id,
    zone_name: row.zone_name,
    is_subdomain: row.zone_name !== null && row.zone_name !== row.name,
    status: row.status,
    catch_all_mailbox_id: row.catch_all_mailbox_id,
    setup: JSON.parse(row.setup) as DomainSetupStep[],
    warnings: JSON.parse(row.warnings) as string[],
    address_count: addressCount,
    created_at: row.created_at,
  };
}

export async function listDomains(db: D1Database, ids?: string[]): Promise<Domain[]> {
  if (ids && ids.length === 0) return [];
  const where = ids ? `WHERE d.id IN (${placeholders(ids.length)})` : "";
  const rows = await all<DomainRow & { address_count: number }>(
    db
      .prepare(
        `SELECT d.*, (SELECT COUNT(*) FROM addresses a WHERE a.domain_id = d.id) AS address_count
         FROM domains d ${where} ORDER BY d.name`,
      )
      .bind(...(ids ?? [])),
  );
  return rows.map((r) => toDomain(r, r.address_count));
}

export async function getDomain(db: D1Database, idOrName: string): Promise<DomainRow | null> {
  return db
    .prepare("SELECT * FROM domains WHERE id = ? OR name = ?")
    .bind(idOrName, idOrName.toLowerCase())
    .first<DomainRow>();
}

export async function insertDomain(db: D1Database, row: DomainRow): Promise<void> {
  await db
    .prepare(
      `INSERT INTO domains (id, name, zone_id, zone_name, status, catch_all_mailbox_id, setup, warnings, sending_subdomain_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      row.id,
      row.name,
      row.zone_id,
      row.zone_name,
      row.status,
      row.catch_all_mailbox_id,
      row.setup,
      row.warnings,
      row.sending_subdomain_id,
      row.created_at,
    )
    .run();
}

export async function updateDomain(db: D1Database, id: string, fields: Partial<Omit<DomainRow, "id">>): Promise<void> {
  const keys = Object.keys(fields) as (keyof typeof fields)[];
  if (keys.length === 0) return;
  await db
    .prepare(`UPDATE domains SET ${keys.map((k) => `${k} = ?`).join(", ")} WHERE id = ?`)
    .bind(...keys.map((k) => fields[k] ?? null), id)
    .run();
}

export async function deleteDomain(db: D1Database, id: string): Promise<void> {
  await db.prepare("DELETE FROM domains WHERE id = ?").bind(id).run();
}

// ---------------------------------------------------------------- mailboxes

export async function mailboxAddresses(db: D1Database, mailboxIds: string[]): Promise<Map<string, string[]>> {
  const map = new Map<string, string[]>();
  if (mailboxIds.length === 0) return map;
  for (let i = 0; i < mailboxIds.length; i += 90) {
    const chunk = mailboxIds.slice(i, i + 90);
    const rows = await all<{ mailbox_id: string; address: string }>(
      db
        .prepare(
          `SELECT t.mailbox_id, a.local_part || '@' || d.name AS address
           FROM address_targets t JOIN addresses a ON a.id = t.address_id JOIN domains d ON d.id = a.domain_id
           WHERE t.mailbox_id IN (${placeholders(chunk.length)}) ORDER BY d.name, a.local_part`,
        )
        .bind(...chunk),
    );
    for (const r of rows) {
      const list = map.get(r.mailbox_id) ?? [];
      list.push(r.address);
      map.set(r.mailbox_id, list);
    }
  }
  return map;
}

export function toMailbox(row: MailboxRow, addresses: string[]): Mailbox {
  return {
    id: row.id,
    display_name: row.display_name,
    status: row.status,
    quota_bytes: row.quota_bytes,
    daily_send_limit: row.daily_send_limit,
    addresses,
    created_at: row.created_at,
  };
}

/** Lists mailboxes, all of them or the given IDs. */
export async function listMailboxes(db: D1Database, ids?: string[]): Promise<Mailbox[]> {
  if (ids && ids.length === 0) return [];
  const rows: MailboxRow[] = [];
  if (ids) {
    for (let i = 0; i < ids.length; i += 90) {
      const chunk = ids.slice(i, i + 90);
      rows.push(
        ...(await all<MailboxRow>(
          db.prepare(`SELECT * FROM mailboxes WHERE id IN (${placeholders(chunk.length)})`).bind(...chunk),
        )),
      );
    }
  } else {
    rows.push(...(await all<MailboxRow>(db.prepare("SELECT * FROM mailboxes"))));
  }
  rows.sort((a, b) => a.display_name.localeCompare(b.display_name));
  const addresses = await mailboxAddresses(
    db,
    rows.map((r) => r.id),
  );
  return rows.map((r) => toMailbox(r, addresses.get(r.id) ?? []));
}

export async function getMailbox(db: D1Database, id: string): Promise<MailboxRow | null> {
  return db.prepare("SELECT * FROM mailboxes WHERE id = ?").bind(id).first<MailboxRow>();
}

export async function allMailboxIds(db: D1Database): Promise<string[]> {
  return (await all<{ id: string }>(db.prepare("SELECT id FROM mailboxes"))).map((r) => r.id);
}

/** Mailboxes that have at least one address on one of the given domains. */
export async function mailboxIdsOnDomains(db: D1Database, domainIds: string[]): Promise<string[]> {
  if (domainIds.length === 0) return [];
  const rows = await all<{ mailbox_id: string }>(
    db
      .prepare(
        `SELECT DISTINCT t.mailbox_id FROM address_targets t JOIN addresses a ON a.id = t.address_id
         WHERE a.domain_id IN (${placeholders(domainIds.length)})`,
      )
      .bind(...domainIds),
  );
  return rows.map((r) => r.mailbox_id);
}

/** Domain IDs of the addresses that point at a mailbox. */
export async function domainIdsOfMailbox(db: D1Database, mailboxId: string): Promise<string[]> {
  const rows = await all<{ domain_id: string }>(
    db
      .prepare(
        "SELECT DISTINCT a.domain_id FROM address_targets t JOIN addresses a ON a.id = t.address_id WHERE t.mailbox_id = ?",
      )
      .bind(mailboxId),
  );
  return rows.map((r) => r.domain_id);
}

export async function mailboxUserIds(db: D1Database, mailboxId: string): Promise<string[]> {
  return (
    await all<{ user_id: string }>(db.prepare("SELECT user_id FROM mailbox_access WHERE mailbox_id = ?").bind(mailboxId))
  ).map((r) => r.user_id);
}

export async function setMailboxUsers(db: D1Database, mailboxId: string, userIds: string[]): Promise<void> {
  await db.batch([
    db.prepare("DELETE FROM mailbox_access WHERE mailbox_id = ?").bind(mailboxId),
    ...[...new Set(userIds)].map((u) =>
      db.prepare("INSERT OR IGNORE INTO mailbox_access (user_id, mailbox_id) VALUES (?, ?)").bind(u, mailboxId),
    ),
  ]);
}

// ---------------------------------------------------------------- addresses

const ADDRESS_SELECT = `SELECT a.id, a.local_part, a.domain_id, d.name AS domain, a.routing_rule_id, a.created_at
  FROM addresses a JOIN domains d ON d.id = a.domain_id`;

export async function addressTargets(db: D1Database, addressIds: string[]): Promise<Map<string, string[]>> {
  const map = new Map<string, string[]>();
  for (let i = 0; i < addressIds.length; i += 90) {
    const chunk = addressIds.slice(i, i + 90);
    const rows = await all<{ address_id: string; mailbox_id: string }>(
      db
        .prepare(`SELECT address_id, mailbox_id FROM address_targets WHERE address_id IN (${placeholders(chunk.length)})`)
        .bind(...chunk),
    );
    for (const r of rows) map.set(r.address_id, [...(map.get(r.address_id) ?? []), r.mailbox_id]);
  }
  return map;
}

export function toAddress(row: AddressRow, mailboxIds: string[]): Address {
  return {
    id: row.id,
    address: `${row.local_part}@${row.domain}`,
    local_part: row.local_part,
    domain_id: row.domain_id,
    domain: row.domain,
    mailbox_ids: mailboxIds,
    routing_rule_id: row.routing_rule_id,
    created_at: row.created_at,
  };
}

export async function listAddresses(
  db: D1Database,
  filter: { domainIds?: string[]; mailboxId?: string },
): Promise<Address[]> {
  const where: string[] = [];
  const args: string[] = [];
  if (filter.domainIds) {
    if (filter.domainIds.length === 0) return [];
    where.push(`a.domain_id IN (${placeholders(filter.domainIds.length)})`);
    args.push(...filter.domainIds);
  }
  if (filter.mailboxId) {
    where.push("a.id IN (SELECT address_id FROM address_targets WHERE mailbox_id = ?)");
    args.push(filter.mailboxId);
  }
  const rows = await all<AddressRow>(
    db
      .prepare(`${ADDRESS_SELECT} ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY d.name, a.local_part`)
      .bind(...args),
  );
  const targets = await addressTargets(
    db,
    rows.map((r) => r.id),
  );
  return rows.map((r) => toAddress(r, targets.get(r.id) ?? []));
}

export async function findAddress(db: D1Database, local: string, domain: string): Promise<AddressRow | null> {
  return db
    .prepare(`${ADDRESS_SELECT} WHERE a.local_part = ? AND d.name = ?`)
    .bind(local, domain)
    .first<AddressRow>();
}

export async function getAddress(db: D1Database, id: string): Promise<AddressRow | null> {
  return db.prepare(`${ADDRESS_SELECT} WHERE a.id = ?`).bind(id).first<AddressRow>();
}

export async function insertAddress(
  db: D1Database,
  row: Omit<AddressRow, "domain">,
  mailboxIds: string[],
): Promise<void> {
  await db.batch([
    db
      .prepare("INSERT INTO addresses (id, local_part, domain_id, routing_rule_id, created_at) VALUES (?, ?, ?, ?, ?)")
      .bind(row.id, row.local_part, row.domain_id, row.routing_rule_id, row.created_at),
    ...mailboxIds.map((m) =>
      db.prepare("INSERT INTO address_targets (address_id, mailbox_id) VALUES (?, ?)").bind(row.id, m),
    ),
  ]);
}

export async function setAddressTargets(db: D1Database, addressId: string, mailboxIds: string[]): Promise<void> {
  await db.batch([
    db.prepare("DELETE FROM address_targets WHERE address_id = ?").bind(addressId),
    ...[...new Set(mailboxIds)].map((m) =>
      db.prepare("INSERT INTO address_targets (address_id, mailbox_id) VALUES (?, ?)").bind(addressId, m),
    ),
  ]);
}

export async function deleteAddress(db: D1Database, id: string): Promise<void> {
  await db.prepare("DELETE FROM addresses WHERE id = ?").bind(id).run();
}

export interface Recipient {
  domain: DomainRow;
  address: AddressRow | null;
  mailboxes: MailboxRow[];
}

/** Finds the mailboxes that mail for `local@domain` goes to, using the catch-all when the address is unknown. */
export async function resolveRecipient(db: D1Database, local: string, domainName: string): Promise<Recipient | null> {
  const domain = await db.prepare("SELECT * FROM domains WHERE name = ?").bind(domainName).first<DomainRow>();
  if (!domain) return null;
  const address = await findAddress(db, local, domainName);
  let mailboxes: MailboxRow[] = [];
  if (address) {
    mailboxes = await all<MailboxRow>(
      db
        .prepare("SELECT m.* FROM mailboxes m JOIN address_targets t ON t.mailbox_id = m.id WHERE t.address_id = ?")
        .bind(address.id),
    );
  } else if (domain.catch_all_mailbox_id) {
    const m = await getMailbox(db, domain.catch_all_mailbox_id);
    if (m) mailboxes = [m];
  }
  return { domain, address, mailboxes };
}

// ---------------------------------------------------------------- users

export async function toUsers(db: D1Database, rows: UserRow[], ownDomains: string[]): Promise<User[]> {
  if (rows.length === 0) return [];
  const ids = rows.map((r) => r.id);
  const access = await all<{ user_id: string; mailbox_id: string }>(
    db.prepare(`SELECT user_id, mailbox_id FROM mailbox_access WHERE user_id IN (${placeholders(ids.length)})`).bind(...ids),
  );
  const admins = await all<{ user_id: string; domain_id: string }>(
    db.prepare(`SELECT user_id, domain_id FROM domain_admins WHERE user_id IN (${placeholders(ids.length)})`).bind(...ids),
  );
  return rows.map((r) => {
    const domain = r.email.slice(r.email.lastIndexOf("@") + 1);
    return {
      id: r.id,
      email: r.email,
      role: r.role,
      mailbox_ids: access.filter((a) => a.user_id === r.id).map((a) => a.mailbox_id),
      domain_ids: admins.filter((a) => a.user_id === r.id).map((a) => a.domain_id),
      created_at: r.created_at,
      last_sign_in_at: r.last_sign_in_at,
      sign_in_address_on_own_domain: ownDomains.some((d) => domain === d || domain.endsWith(`.${d}`)),
    };
  });
}

export async function listUserRows(db: D1Database): Promise<UserRow[]> {
  return all<UserRow>(db.prepare("SELECT * FROM users ORDER BY email"));
}

export async function getUserByEmail(db: D1Database, email: string): Promise<UserRow | null> {
  return db.prepare("SELECT * FROM users WHERE email = ?").bind(email.toLowerCase()).first<UserRow>();
}

export async function getUser(db: D1Database, id: string): Promise<UserRow | null> {
  return db.prepare("SELECT * FROM users WHERE id = ?").bind(id).first<UserRow>();
}

export async function userMailboxIds(db: D1Database, userId: string): Promise<string[]> {
  return (
    await all<{ mailbox_id: string }>(db.prepare("SELECT mailbox_id FROM mailbox_access WHERE user_id = ?").bind(userId))
  ).map((r) => r.mailbox_id);
}

export async function userAdminDomainIds(db: D1Database, userId: string): Promise<string[]> {
  return (
    await all<{ domain_id: string }>(db.prepare("SELECT domain_id FROM domain_admins WHERE user_id = ?").bind(userId))
  ).map((r) => r.domain_id);
}

export async function allDomainNames(db: D1Database): Promise<string[]> {
  return (await all<{ name: string }>(db.prepare("SELECT name FROM domains"))).map((r) => r.name);
}

export async function setUserAccess(
  db: D1Database,
  userId: string,
  mailboxIds: string[] | undefined,
  domainIds: string[] | undefined,
): Promise<void> {
  const stmts: D1PreparedStatement[] = [];
  if (mailboxIds) {
    stmts.push(db.prepare("DELETE FROM mailbox_access WHERE user_id = ?").bind(userId));
    for (const m of new Set(mailboxIds)) {
      stmts.push(db.prepare("INSERT INTO mailbox_access (user_id, mailbox_id) VALUES (?, ?)").bind(userId, m));
    }
  }
  if (domainIds) {
    stmts.push(db.prepare("DELETE FROM domain_admins WHERE user_id = ?").bind(userId));
    for (const d of new Set(domainIds)) {
      stmts.push(db.prepare("INSERT INTO domain_admins (user_id, domain_id) VALUES (?, ?)").bind(userId, d));
    }
  }
  if (stmts.length) await db.batch(stmts);
}

// ---------------------------------------------------------------- app passwords

export function toAppPassword(row: AppPasswordRow): AppPassword {
  return {
    id: row.id,
    user_id: row.user_id,
    mailbox_id: row.mailbox_id,
    label: row.label,
    created_at: row.created_at,
    last_used_at: row.last_used_at,
  };
}

export async function findAppPasswordByHash(db: D1Database, hash: string): Promise<AppPasswordRow | null> {
  return db.prepare("SELECT * FROM app_passwords WHERE secret_hash = ?").bind(hash).first<AppPasswordRow>();
}

// ---------------------------------------------------------------- API keys

export function toApiKey(row: ApiKeyRow): ApiKey {
  return {
    id: row.id,
    label: row.label,
    scope_type: row.scope_type,
    scope_id: row.scope_id,
    permissions: JSON.parse(row.permissions) as Permission[],
    created_by: row.created_by,
    created_at: row.created_at,
    last_used_at: row.last_used_at,
  };
}

export async function findApiKeyByHash(db: D1Database, hash: string): Promise<ApiKeyRow | null> {
  return db.prepare("SELECT * FROM api_keys WHERE secret_hash = ?").bind(hash).first<ApiKeyRow>();
}

// ---------------------------------------------------------------- webhooks

export function toWebhook(row: WebhookRow): Webhook {
  return {
    id: row.id,
    scope_type: row.scope_type,
    scope_id: row.scope_id,
    url: row.url,
    events: JSON.parse(row.events) as WebhookEventType[],
    created_at: row.created_at,
  };
}

/** Webhooks that want an event for this mailbox, on any of these domains. */
export async function matchingWebhooks(
  db: D1Database,
  type: WebhookEventType,
  mailboxId: string,
  domainIds: string[],
): Promise<WebhookRow[]> {
  const rows = await all<WebhookRow>(
    db
      .prepare(
        `SELECT * FROM webhooks WHERE scope_type = 'deployment'
           OR (scope_type = 'mailbox' AND scope_id = ?)
           ${domainIds.length ? `OR (scope_type = 'domain' AND scope_id IN (${placeholders(domainIds.length)}))` : ""}`,
      )
      .bind(mailboxId, ...domainIds),
  );
  return rows.filter((r) => (JSON.parse(r.events) as string[]).includes(type));
}

// ---------------------------------------------------------------- login throttling

/** Returns true when any key has reached its limit of failures in the current window. */
export async function isThrottled(db: D1Database, limits: [key: string, max: number][], windowMs: number): Promise<boolean> {
  if (limits.length === 0) return false;
  const now = Date.now();
  const rows = await all<{ key: string; window_start: number; count: number }>(
    db
      .prepare(`SELECT key, window_start, count FROM throttle WHERE key IN (${placeholders(limits.length)})`)
      .bind(...limits.map(([k]) => k)),
  );
  return limits.some(([key, max]) => {
    const r = rows.find((x) => x.key === key);
    return r !== undefined && now - r.window_start < windowMs && r.count >= max;
  });
}

export async function recordFailure(db: D1Database, keys: string[], windowMs: number): Promise<void> {
  const now = Date.now();
  await db.batch(
    keys.map((key) =>
      db
        .prepare(
          `INSERT INTO throttle (key, window_start, count) VALUES (?, ?, 1)
           ON CONFLICT (key) DO UPDATE SET
             count = CASE WHEN ? - window_start >= ? THEN 1 ELSE count + 1 END,
             window_start = CASE WHEN ? - window_start >= ? THEN ? ELSE window_start END`,
        )
        .bind(key, now, now, windowMs, now, windowMs, now),
    ),
  );
}

export async function pruneThrottle(db: D1Database, windowMs: number): Promise<void> {
  await db.prepare("DELETE FROM throttle WHERE window_start < ?").bind(Date.now() - windowMs).run();
}
