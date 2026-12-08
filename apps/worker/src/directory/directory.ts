// The directory in D1: domains, addresses, mailboxes, users and credentials.

import { and, asc, eq, inArray, lt, or, sql, type SQL } from "drizzle-orm";
import type { Address, ApiKey, AppPassword, Domain, Mailbox, User, Webhook, WebhookEventType } from "@flaremail/api";
import type { Db } from "./db";
import {
  addresses,
  addressTargets as addressTargetsTable,
  apiKeys,
  appPasswords,
  domainAdmins,
  domains,
  mailboxAccess,
  mailboxes,
  settings,
  throttle,
  users,
  webhooks,
} from "./schema";

// ---------------------------------------------------------------- rows

export type DomainRow = typeof domains.$inferSelect;
export type MailboxRow = typeof mailboxes.$inferSelect;
export type UserRow = typeof users.$inferSelect;
export type AppPasswordRow = typeof appPasswords.$inferSelect;
export type ApiKeyRow = typeof apiKeys.$inferSelect;
export type WebhookRow = typeof webhooks.$inferSelect;

export interface AddressRow {
  id: string;
  local_part: string;
  domain_id: string;
  domain: string;
  routing_rule_id: string | null;
  created_at: number;
}

/** IN lists stay below D1's limit of 100 bound parameters per query. */
const CHUNK = 90;

function chunks<T>(items: T[]): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += CHUNK) out.push(items.slice(i, i + CHUNK));
  return out;
}

// ---------------------------------------------------------------- settings

export async function getSetting(db: Db, key: string): Promise<string | null> {
  const row = await db.select({ value: settings.value }).from(settings).where(eq(settings.key, key)).get();
  return row?.value ?? null;
}

/** The stored values of these settings, by key. */
export async function getSettings(db: Db, keys: string[]): Promise<Map<string, string>> {
  const rows = await db.select().from(settings).where(inArray(settings.key, keys));
  return new Map(rows.map((r) => [r.key, r.value]));
}

/** Writes a setting, replacing any value it had. Not run: for `db.batch` or `await`. */
export function putSetting(db: Db, key: string, value: string) {
  return db
    .insert(settings)
    .values({ key, value })
    .onConflictDoUpdate({ target: settings.key, set: { value: sql`excluded.value` } });
}

/** Removes a setting. Not run: for `db.batch` or `await`. */
export function removeSetting(db: Db, key: string) {
  return db.delete(settings).where(eq(settings.key, key));
}

export async function setSetting(db: Db, key: string, value: string): Promise<void> {
  await putSetting(db, key, value);
}

/** Sets a value only when the key is absent, and returns the stored value. */
export async function getOrInitSetting(db: Db, key: string, make: () => string): Promise<string> {
  await db.insert(settings).values({ key, value: make() }).onConflictDoNothing();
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
    setup: row.setup,
    warnings: row.warnings,
    address_count: addressCount,
    created_at: row.created_at,
  };
}

export async function listDomains(db: Db, ids?: string[]): Promise<Domain[]> {
  if (ids && ids.length === 0) return [];
  const addressCount = db.$count(addresses, eq(addresses.domain_id, domains.id));
  const rows = await db
    .select({ row: domains, address_count: addressCount })
    .from(domains)
    .where(ids ? inArray(domains.id, ids) : undefined)
    .orderBy(asc(domains.name));
  return rows.map((r) => toDomain(r.row, r.address_count));
}

export async function getDomain(db: Db, idOrName: string): Promise<DomainRow | null> {
  const row = await db
    .select()
    .from(domains)
    .where(or(eq(domains.id, idOrName), eq(domains.name, idOrName.toLowerCase())))
    .get();
  return row ?? null;
}

export async function insertDomain(db: Db, row: DomainRow): Promise<void> {
  await db.insert(domains).values(row);
}

export async function updateDomain(db: Db, id: string, fields: Partial<Omit<DomainRow, "id">>): Promise<void> {
  if (Object.keys(fields).length === 0) return;
  await db.update(domains).set(fields).where(eq(domains.id, id));
}

export async function deleteDomain(db: Db, id: string): Promise<void> {
  await db.delete(domains).where(eq(domains.id, id));
}

// ---------------------------------------------------------------- mailboxes

export async function mailboxAddresses(db: Db, mailboxIds: string[]): Promise<Map<string, string[]>> {
  const map = new Map<string, string[]>();
  for (const chunk of chunks(mailboxIds)) {
    const rows = await db
      .select({
        mailbox_id: addressTargetsTable.mailbox_id,
        address: sql<string>`${addresses.local_part} || '@' || ${domains.name}`,
      })
      .from(addressTargetsTable)
      .innerJoin(addresses, eq(addresses.id, addressTargetsTable.address_id))
      .innerJoin(domains, eq(domains.id, addresses.domain_id))
      .where(inArray(addressTargetsTable.mailbox_id, chunk))
      .orderBy(asc(domains.name), asc(addresses.local_part));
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
export async function listMailboxes(db: Db, ids?: string[]): Promise<Mailbox[]> {
  if (ids && ids.length === 0) return [];
  const rows: MailboxRow[] = [];
  if (ids) {
    for (const chunk of chunks(ids)) rows.push(...(await db.select().from(mailboxes).where(inArray(mailboxes.id, chunk))));
  } else {
    rows.push(...(await db.select().from(mailboxes)));
  }
  rows.sort((a, b) => a.display_name.localeCompare(b.display_name));
  const addressMap = await mailboxAddresses(
    db,
    rows.map((r) => r.id),
  );
  return rows.map((r) => toMailbox(r, addressMap.get(r.id) ?? []));
}

export async function getMailbox(db: Db, id: string): Promise<MailboxRow | null> {
  return (await db.select().from(mailboxes).where(eq(mailboxes.id, id)).get()) ?? null;
}

export async function allMailboxIds(db: Db): Promise<string[]> {
  return (await db.select({ id: mailboxes.id }).from(mailboxes)).map((r) => r.id);
}

/** Mailboxes that have at least one address on one of the given domains. */
export async function mailboxIdsOnDomains(db: Db, domainIds: string[]): Promise<string[]> {
  if (domainIds.length === 0) return [];
  const rows = await db
    .selectDistinct({ mailbox_id: addressTargetsTable.mailbox_id })
    .from(addressTargetsTable)
    .innerJoin(addresses, eq(addresses.id, addressTargetsTable.address_id))
    .where(inArray(addresses.domain_id, domainIds));
  return rows.map((r) => r.mailbox_id);
}

/** Domain IDs of the addresses that point at a mailbox. */
export async function domainIdsOfMailbox(db: Db, mailboxId: string): Promise<string[]> {
  const rows = await db
    .selectDistinct({ domain_id: addresses.domain_id })
    .from(addressTargetsTable)
    .innerJoin(addresses, eq(addresses.id, addressTargetsTable.address_id))
    .where(eq(addressTargetsTable.mailbox_id, mailboxId));
  return rows.map((r) => r.domain_id);
}

export async function mailboxUserIds(db: Db, mailboxId: string): Promise<string[]> {
  const rows = await db
    .select({ user_id: mailboxAccess.user_id })
    .from(mailboxAccess)
    .where(eq(mailboxAccess.mailbox_id, mailboxId));
  return rows.map((r) => r.user_id);
}

export async function setMailboxUsers(db: Db, mailboxId: string, userIds: string[]): Promise<void> {
  await db.batch([
    db.delete(mailboxAccess).where(eq(mailboxAccess.mailbox_id, mailboxId)),
    // One statement per row: a single multi-row insert could pass D1's limit on bound parameters.
    ...[...new Set(userIds)].map((u) =>
      db.insert(mailboxAccess).values({ user_id: u, mailbox_id: mailboxId }).onConflictDoNothing(),
    ),
  ]);
}

// ---------------------------------------------------------------- addresses

/** Addresses with their domain's name. */
function selectAddresses(db: Db) {
  return db
    .select({
      id: addresses.id,
      local_part: addresses.local_part,
      domain_id: addresses.domain_id,
      domain: domains.name,
      routing_rule_id: addresses.routing_rule_id,
      created_at: addresses.created_at,
    })
    .from(addresses)
    .innerJoin(domains, eq(domains.id, addresses.domain_id));
}

export async function addressTargets(db: Db, addressIds: string[]): Promise<Map<string, string[]>> {
  const map = new Map<string, string[]>();
  for (const chunk of chunks(addressIds)) {
    const rows = await db
      .select({ address_id: addressTargetsTable.address_id, mailbox_id: addressTargetsTable.mailbox_id })
      .from(addressTargetsTable)
      .where(inArray(addressTargetsTable.address_id, chunk));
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

export async function listAddresses(db: Db, filter: { domainIds?: string[]; mailboxId?: string }): Promise<Address[]> {
  const where: SQL[] = [];
  if (filter.domainIds) {
    if (filter.domainIds.length === 0) return [];
    where.push(inArray(addresses.domain_id, filter.domainIds));
  }
  if (filter.mailboxId) {
    where.push(
      inArray(
        addresses.id,
        db
          .select({ id: addressTargetsTable.address_id })
          .from(addressTargetsTable)
          .where(eq(addressTargetsTable.mailbox_id, filter.mailboxId)),
      ),
    );
  }
  const rows = await selectAddresses(db)
    .where(and(...where))
    .orderBy(asc(domains.name), asc(addresses.local_part));
  const targets = await addressTargets(
    db,
    rows.map((r) => r.id),
  );
  return rows.map((r) => toAddress(r, targets.get(r.id) ?? []));
}

export async function findAddress(db: Db, local: string, domain: string): Promise<AddressRow | null> {
  return (await selectAddresses(db).where(and(eq(addresses.local_part, local), eq(domains.name, domain))).get()) ?? null;
}

export async function getAddress(db: Db, id: string): Promise<AddressRow | null> {
  return (await selectAddresses(db).where(eq(addresses.id, id)).get()) ?? null;
}

export async function insertAddress(db: Db, row: Omit<AddressRow, "domain">, mailboxIds: string[]): Promise<void> {
  await db.batch([
    db.insert(addresses).values(row),
    ...mailboxIds.map((m) => db.insert(addressTargetsTable).values({ address_id: row.id, mailbox_id: m })),
  ]);
}

export async function setAddressTargets(db: Db, addressId: string, mailboxIds: string[]): Promise<void> {
  await db.batch([
    db.delete(addressTargetsTable).where(eq(addressTargetsTable.address_id, addressId)),
    ...[...new Set(mailboxIds)].map((m) =>
      db.insert(addressTargetsTable).values({ address_id: addressId, mailbox_id: m }),
    ),
  ]);
}

export async function deleteAddress(db: Db, id: string): Promise<void> {
  await db.delete(addresses).where(eq(addresses.id, id));
}

export interface Recipient {
  domain: DomainRow;
  address: AddressRow | null;
  mailboxes: MailboxRow[];
}

/** Finds the mailboxes that mail for `local@domain` goes to, using the catch-all when the address is unknown. */
export async function resolveRecipient(db: Db, local: string, domainName: string): Promise<Recipient | null> {
  const domain = await db.select().from(domains).where(eq(domains.name, domainName)).get();
  if (!domain) return null;
  const address = await findAddress(db, local, domainName);
  let found: MailboxRow[] = [];
  if (address) {
    const rows = await db
      .select({ mailbox: mailboxes })
      .from(mailboxes)
      .innerJoin(addressTargetsTable, eq(addressTargetsTable.mailbox_id, mailboxes.id))
      .where(eq(addressTargetsTable.address_id, address.id));
    found = rows.map((r) => r.mailbox);
  } else if (domain.catch_all_mailbox_id) {
    const m = await getMailbox(db, domain.catch_all_mailbox_id);
    if (m) found = [m];
  }
  return { domain, address, mailboxes: found };
}

// ---------------------------------------------------------------- users

export async function toUsers(db: Db, rows: UserRow[], ownDomains: string[]): Promise<User[]> {
  if (rows.length === 0) return [];
  const ids = rows.map((r) => r.id);
  const access = await db
    .select({ user_id: mailboxAccess.user_id, mailbox_id: mailboxAccess.mailbox_id })
    .from(mailboxAccess)
    .where(inArray(mailboxAccess.user_id, ids));
  const admins = await db
    .select({ user_id: domainAdmins.user_id, domain_id: domainAdmins.domain_id })
    .from(domainAdmins)
    .where(inArray(domainAdmins.user_id, ids));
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

export async function listUserRows(db: Db): Promise<UserRow[]> {
  return db.select().from(users).orderBy(asc(users.email));
}

export async function getUserByEmail(db: Db, email: string): Promise<UserRow | null> {
  return (await db.select().from(users).where(eq(users.email, email.toLowerCase())).get()) ?? null;
}

export async function getUser(db: Db, id: string): Promise<UserRow | null> {
  return (await db.select().from(users).where(eq(users.id, id)).get()) ?? null;
}

/** The first owner, the one setup made. */
export async function firstOwner(db: Db): Promise<UserRow | null> {
  return (await db.select().from(users).where(eq(users.role, "owner")).orderBy(asc(users.created_at)).limit(1).get()) ?? null;
}

export async function ownerCount(db: Db): Promise<number> {
  return db.$count(users, eq(users.role, "owner"));
}

export async function userMailboxIds(db: Db, userId: string): Promise<string[]> {
  const rows = await db
    .select({ mailbox_id: mailboxAccess.mailbox_id })
    .from(mailboxAccess)
    .where(eq(mailboxAccess.user_id, userId));
  return rows.map((r) => r.mailbox_id);
}

export async function userAdminDomainIds(db: Db, userId: string): Promise<string[]> {
  const rows = await db
    .select({ domain_id: domainAdmins.domain_id })
    .from(domainAdmins)
    .where(eq(domainAdmins.user_id, userId));
  return rows.map((r) => r.domain_id);
}

export async function allDomainNames(db: Db): Promise<string[]> {
  return (await db.select({ name: domains.name }).from(domains)).map((r) => r.name);
}

export async function allDomainIds(db: Db): Promise<string[]> {
  return (await db.select({ id: domains.id }).from(domains)).map((r) => r.id);
}

export async function setUserAccess(
  db: Db,
  userId: string,
  mailboxIds: string[] | undefined,
  domainIds: string[] | undefined,
): Promise<void> {
  const stmts = [];
  if (mailboxIds) {
    stmts.push(db.delete(mailboxAccess).where(eq(mailboxAccess.user_id, userId)));
    for (const m of new Set(mailboxIds)) stmts.push(db.insert(mailboxAccess).values({ user_id: userId, mailbox_id: m }));
  }
  if (domainIds) {
    stmts.push(db.delete(domainAdmins).where(eq(domainAdmins.user_id, userId)));
    for (const d of new Set(domainIds)) stmts.push(db.insert(domainAdmins).values({ user_id: userId, domain_id: d }));
  }
  const [first, ...rest] = stmts;
  if (first) await db.batch([first, ...rest]);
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

export async function findAppPasswordByHash(db: Db, hash: string): Promise<AppPasswordRow | null> {
  return (await db.select().from(appPasswords).where(eq(appPasswords.secret_hash, hash)).get()) ?? null;
}

// ---------------------------------------------------------------- API keys

export function toApiKey(row: ApiKeyRow): ApiKey {
  return {
    id: row.id,
    label: row.label,
    scope_type: row.scope_type,
    scope_id: row.scope_id,
    permissions: row.permissions,
    created_by: row.created_by,
    created_at: row.created_at,
    last_used_at: row.last_used_at,
  };
}

export async function findApiKeyByHash(db: Db, hash: string): Promise<ApiKeyRow | null> {
  return (await db.select().from(apiKeys).where(eq(apiKeys.secret_hash, hash)).get()) ?? null;
}

// ---------------------------------------------------------------- webhooks

export function toWebhook(row: WebhookRow): Webhook {
  return {
    id: row.id,
    scope_type: row.scope_type,
    scope_id: row.scope_id,
    url: row.url,
    events: row.events,
    created_at: row.created_at,
  };
}

export async function getWebhook(db: Db, id: string): Promise<WebhookRow | null> {
  return (await db.select().from(webhooks).where(eq(webhooks.id, id)).get()) ?? null;
}

/** Webhooks that want an event for this mailbox, on any of these domains. */
export async function matchingWebhooks(
  db: Db,
  type: WebhookEventType,
  mailboxId: string,
  domainIds: string[],
): Promise<WebhookRow[]> {
  const rows = await db
    .select()
    .from(webhooks)
    .where(
      or(
        eq(webhooks.scope_type, "deployment"),
        and(eq(webhooks.scope_type, "mailbox"), eq(webhooks.scope_id, mailboxId)),
        domainIds.length ? and(eq(webhooks.scope_type, "domain"), inArray(webhooks.scope_id, domainIds)) : undefined,
      ),
    );
  return rows.filter((r) => r.events.includes(type));
}

// ---------------------------------------------------------------- login throttling

/** Returns true when any key has reached its limit of failures in the current window. */
export async function isThrottled(db: Db, limits: [key: string, max: number][], windowMs: number): Promise<boolean> {
  if (limits.length === 0) return false;
  const now = Date.now();
  const rows = await db
    .select()
    .from(throttle)
    .where(
      inArray(
        throttle.key,
        limits.map(([k]) => k),
      ),
    );
  return limits.some(([key, max]) => {
    const r = rows.find((x) => x.key === key);
    return r !== undefined && now - r.window_start < windowMs && r.count >= max;
  });
}

export async function recordFailure(db: Db, keys: string[], windowMs: number): Promise<void> {
  const now = Date.now();
  // A window that has run out starts again at this failure.
  const expired = sql`${now} - ${throttle.window_start} >= ${windowMs}`;
  const stmts = keys.map((key) =>
    db
      .insert(throttle)
      .values({ key, window_start: now, count: 1 })
      .onConflictDoUpdate({
        target: throttle.key,
        set: {
          count: sql`CASE WHEN ${expired} THEN 1 ELSE ${throttle.count} + 1 END`,
          window_start: sql`CASE WHEN ${expired} THEN ${now} ELSE ${throttle.window_start} END`,
        },
      }),
  );
  const [first, ...rest] = stmts;
  if (first) await db.batch([first, ...rest]);
}

export async function pruneThrottle(db: Db, windowMs: number): Promise<void> {
  await db.delete(throttle).where(lt(throttle.window_start, Date.now() - windowMs));
}
