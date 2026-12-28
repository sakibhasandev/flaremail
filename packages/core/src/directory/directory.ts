// The directory in D1: domains, addresses, mailboxes, users and credentials.

import { and, asc, desc, eq, exists, inArray, lt, ne, notInArray, or, sql, type SQL } from "drizzle-orm";
import { alias, type AnySQLiteColumn } from "drizzle-orm/sqlite-core";
import type { Address, ApiKey, AppPassword, ConnectedAgent, Domain, Mailbox, User, Webhook, WebhookEventType } from "@flaremail/api";
import { aiSettings } from "../ai/settings";
import type { Db } from "../platform";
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

function chunks<T>(items: T[], size = CHUNK): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/** Orders text as SQLite's ORDER BY does, for rows that chunked queries gathered. */
function byText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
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

function toDomain(row: DomainRow, addressCount = 0): Domain {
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

/** Lists domains by name, all of them or the given IDs. */
export async function listDomains(db: Db, ids?: string[]): Promise<Domain[]> {
  const addressCount = db.$count(addresses, eq(addresses.domain_id, domains.id));
  const query = (where?: SQL) =>
    db
      .select({ row: domains, address_count: addressCount })
      .from(domains)
      .where(where)
      .orderBy(asc(domains.name));
  const rows: Awaited<ReturnType<typeof query>> = [];
  if (ids) {
    for (const chunk of chunks(ids)) rows.push(...(await query(inArray(domains.id, chunk))));
    rows.sort((a, b) => byText(a.row.name, b.row.name));
  } else {
    rows.push(...(await query()));
  }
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

function toMailbox(row: MailboxRow, addresses: string[]): Mailbox {
  return {
    id: row.id,
    display_name: row.display_name,
    status: row.status,
    quota_bytes: row.quota_bytes,
    daily_send_limit: row.daily_send_limit,
    addresses,
    ai: aiSettings(row.ai),
    picture: row.picture,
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

/** The mailbox whose picture has this ID. */
export async function getMailboxByPicture(db: Db, picture: string): Promise<MailboxRow | null> {
  return (await db.select().from(mailboxes).where(eq(mailboxes.picture, picture)).get()) ?? null;
}

/**
 * The mailboxes with a picture that `wanted` are the addresses of, by address (`name@domain`, in
 * normal form). An address that delivers to several mailboxes is no one mailbox's, and is left out.
 */
export async function mailboxPictures(db: Db, wanted: string[]): Promise<Map<string, { mailbox_id: string; picture: string }>> {
  const targets = new Map<string, { mailbox_id: string; picture: string | null }[]>();
  // Each address takes two bound parameters.
  for (const chunk of chunks(wanted, CHUNK / 2)) {
    const rows = await db
      .select({ local: addresses.local_part, domain: domains.name, mailbox_id: mailboxes.id, picture: mailboxes.picture })
      .from(addresses)
      .innerJoin(domains, eq(domains.id, addresses.domain_id))
      .innerJoin(addressTargetsTable, eq(addressTargetsTable.address_id, addresses.id))
      .innerJoin(mailboxes, eq(mailboxes.id, addressTargetsTable.mailbox_id))
      .where(
        or(
          ...chunk.map((a) => {
            const at = a.lastIndexOf("@");
            return and(eq(addresses.local_part, a.slice(0, at)), eq(domains.name, a.slice(at + 1)));
          }),
        ),
      );
    for (const { local, domain, ...target } of rows) {
      const address = `${local}@${domain}`;
      targets.set(address, [...(targets.get(address) ?? []), target]);
    }
  }
  const found = new Map<string, { mailbox_id: string; picture: string }>();
  for (const [address, [only, ...others]] of targets) {
    if (only?.picture && !others.length) found.set(address, { mailbox_id: only.mailbox_id, picture: only.picture });
  }
  return found;
}

export async function allMailboxIds(db: Db): Promise<string[]> {
  return (await db.select({ id: mailboxes.id }).from(mailboxes)).map((r) => r.id);
}

/**
 * Whether a mailbox with addresses on `mailboxDomains` lies wholly within `domains`. A mailbox
 * with no addresses lies within none, so only the owner manages it.
 */
export function withinDomains(mailboxDomains: string[], domains: string[]): boolean {
  return mailboxDomains.length > 0 && mailboxDomains.every((d) => domains.includes(d));
}

/**
 * Mailboxes whose addresses are all on the given domains. A mailbox that also has an address
 * elsewhere is left out: an administrator of some of its domains does not manage it.
 */
export async function mailboxIdsOnDomains(db: Db, domainIds: string[]): Promise<string[]> {
  if (domainIds.length === 0) return [];
  const candidates = new Set<string>();
  for (const chunk of chunks(domainIds)) {
    const rows = await db
      .selectDistinct({ mailbox_id: addressTargetsTable.mailbox_id })
      .from(addressTargetsTable)
      .innerJoin(addresses, eq(addresses.id, addressTargetsTable.address_id))
      .where(inArray(addresses.domain_id, chunk));
    for (const r of rows) candidates.add(r.mailbox_id);
  }
  const domainsOf = new Map<string, string[]>();
  for (const chunk of chunks([...candidates])) {
    const rows = await db
      .selectDistinct({ mailbox_id: addressTargetsTable.mailbox_id, domain_id: addresses.domain_id })
      .from(addressTargetsTable)
      .innerJoin(addresses, eq(addresses.id, addressTargetsTable.address_id))
      .where(inArray(addressTargetsTable.mailbox_id, chunk));
    for (const r of rows) domainsOf.set(r.mailbox_id, [...(domainsOf.get(r.mailbox_id) ?? []), r.domain_id]);
  }
  return [...candidates].filter((id) => withinDomains(domainsOf.get(id) ?? [], domainIds));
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
    // People who can no longer open the mailbox lose their app passwords for it.
    db
      .delete(appPasswords)
      .where(
        and(
          eq(appPasswords.mailbox_id, mailboxId),
          notInArray(
            appPasswords.user_id,
            db.select({ id: mailboxAccess.user_id }).from(mailboxAccess).where(eq(mailboxAccess.mailbox_id, mailboxId)),
          ),
        ),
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

/** Lists addresses by domain and local part: all of them, or those on the given domains, or of a mailbox. */
export async function listAddresses(db: Db, filter: { domainIds?: string[]; mailboxId?: string }): Promise<Address[]> {
  const ofMailbox = filter.mailboxId
    ? inArray(
        addresses.id,
        db
          .select({ id: addressTargetsTable.address_id })
          .from(addressTargetsTable)
          .where(eq(addressTargetsTable.mailbox_id, filter.mailboxId)),
      )
    : undefined;
  const query = (onDomains?: SQL) =>
    selectAddresses(db)
      .where(and(onDomains, ofMailbox))
      .orderBy(asc(domains.name), asc(addresses.local_part));
  const rows: AddressRow[] = [];
  if (filter.domainIds) {
    for (const chunk of chunks(filter.domainIds)) rows.push(...(await query(inArray(addresses.domain_id, chunk))));
    rows.sort((a, b) => byText(a.domain, b.domain) || byText(a.local_part, b.local_part));
  } else {
    rows.push(...(await query()));
  }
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
  const access: { user_id: string; mailbox_id: string }[] = [];
  const admins: { user_id: string; domain_id: string }[] = [];
  for (const ids of chunks(rows.map((r) => r.id))) {
    access.push(
      ...(await db
        .select({ user_id: mailboxAccess.user_id, mailbox_id: mailboxAccess.mailbox_id })
        .from(mailboxAccess)
        .where(inArray(mailboxAccess.user_id, ids))),
    );
    admins.push(
      ...(await db
        .select({ user_id: domainAdmins.user_id, domain_id: domainAdmins.domain_id })
        .from(domainAdmins)
        .where(inArray(domainAdmins.user_id, ids))),
    );
  }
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

/**
 * Matches a user whom a change may stop being an owner: one who is not an owner, or not the
 * only one. Part of the statement that makes the change, so that two owners who demote or
 * remove each other at the same moment cannot both succeed, as a count read beforehand let them.
 */
function notTheLastOwner(db: Db, userId: string): SQL | undefined {
  const other = alias(users, "other");
  const anotherOwner = db
    .select({ one: sql`1` })
    .from(other)
    .where(and(eq(other.role, "owner"), ne(other.id, userId)));
  return and(eq(users.id, userId), or(ne(users.role, "owner"), exists(anotherOwner)));
}

/** Sets a user's role. False when that would leave the deployment without an owner, and nothing changed. */
export async function setUserRole(db: Db, userId: string, role: UserRow["role"]): Promise<boolean> {
  const where = role === "owner" ? eq(users.id, userId) : notTheLastOwner(db, userId);
  return (await db.update(users).set({ role }).where(where).returning({ id: users.id })).length > 0;
}

/** Deletes a user. False when that would leave the deployment without an owner, and nothing changed. */
export async function deleteUser(db: Db, userId: string): Promise<boolean> {
  return (await db.delete(users).where(notTheLastOwner(db, userId)).returning({ id: users.id })).length > 0;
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
    // App passwords for mailboxes the person can no longer open go with that access.
    stmts.push(
      db
        .delete(appPasswords)
        .where(
          and(
            eq(appPasswords.user_id, userId),
            notInArray(
              appPasswords.mailbox_id,
              db.select({ id: mailboxAccess.mailbox_id }).from(mailboxAccess).where(eq(mailboxAccess.user_id, userId)),
            ),
          ),
        ),
    );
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

/** An app password that its user, who must still exist, can still use: they can still open its mailbox. */
const appPasswordInForce = and(
  eq(mailboxAccess.user_id, appPasswords.user_id),
  eq(mailboxAccess.mailbox_id, appPasswords.mailbox_id),
);

/** The app password with this hash, unless its user can no longer open its mailbox. */
export async function findAppPasswordByHash(db: Db, hash: string): Promise<AppPasswordRow | null> {
  const row = await db
    .select({ appPassword: appPasswords })
    .from(appPasswords)
    .innerJoin(users, eq(users.id, appPasswords.user_id))
    .innerJoin(mailboxAccess, appPasswordInForce)
    .where(eq(appPasswords.secret_hash, hash))
    .get();
  return row?.appPassword ?? null;
}

/**
 * The mailbox that a proxy token opens, while the app password it was issued for still exists
 * and its user can still open the mailbox. Null once either is no longer so.
 */
export async function proxyTokenMailbox(
  db: Db,
  token: { mailboxId: string; appPasswordId: string; userId: string },
): Promise<MailboxRow | null> {
  const row = await db
    .select({ mailbox: mailboxes })
    .from(mailboxes)
    .innerJoin(appPasswords, eq(appPasswords.mailbox_id, mailboxes.id))
    .innerJoin(users, eq(users.id, appPasswords.user_id))
    .innerJoin(mailboxAccess, appPasswordInForce)
    .where(and(eq(mailboxes.id, token.mailboxId), eq(appPasswords.id, token.appPasswordId), eq(appPasswords.user_id, token.userId)))
    .get();
  return row?.mailbox ?? null;
}

// ---------------------------------------------------------------- what a credential's creator holds

/**
 * Whether the person who made an API key or webhook still holds the rights its scope stands for:
 * the whole deployment needs an owner; a domain, an owner or an administrator of that domain; a
 * mailbox, an owner, someone who can open it, or an administrator of every domain it has an
 * address on. An AI agent's key (`mcp`) needs an owner or such an administrator: opening the
 * mailbox is not enough, since only admins connect agents. False when that person is gone. For
 * a query that joins `users` on `created_by`.
 */
function creatorHoldsScope(t: typeof apiKeys | typeof webhooks): SQL<number | null> {
  const adminsDomain = (domainId: SQL | AnySQLiteColumn) =>
    sql`EXISTS (SELECT 1 FROM ${domainAdmins} WHERE ${domainAdmins.user_id} = ${users.id} AND ${domainAdmins.domain_id} = ${domainId})`;
  const managesMailbox = sql`(${users.role} = 'domain_admin'
    AND EXISTS (SELECT 1 FROM ${addressTargetsTable} WHERE ${addressTargetsTable.mailbox_id} = ${t.scope_id})
    AND NOT EXISTS (
      SELECT 1 FROM ${addressTargetsTable} INNER JOIN ${addresses} ON ${addresses.id} = ${addressTargetsTable.address_id}
      WHERE ${addressTargetsTable.mailbox_id} = ${t.scope_id} AND NOT ${adminsDomain(addresses.domain_id)}
    ))`;
  return sql<number | null>`CASE
    WHEN ${users.id} IS NULL THEN 0
    WHEN ${users.role} = 'owner' THEN 1
    WHEN ${t.scope_type} = 'domain' THEN ${users.role} = 'domain_admin' AND ${adminsDomain(t.scope_id)}
    ${t === apiKeys ? sql`WHEN ${apiKeys.kind} = 'mcp' THEN ${t.scope_type} = 'mailbox' AND ${managesMailbox}` : sql``}
    WHEN ${t.scope_type} = 'mailbox' THEN EXISTS (
      SELECT 1 FROM ${mailboxAccess} WHERE ${mailboxAccess.user_id} = ${users.id} AND ${mailboxAccess.mailbox_id} = ${t.scope_id}
    ) OR ${managesMailbox}
    ELSE 0
  END`;
}

// ---------------------------------------------------------------- API keys

export function toApiKey(row: ApiKeyRow): ApiKey {
  return {
    id: row.id,
    label: row.label,
    kind: row.kind,
    scope_type: row.scope_type,
    scope_id: row.scope_id,
    permissions: row.permissions,
    created_by: row.created_by,
    created_at: row.created_at,
    last_used_at: row.last_used_at,
  };
}

/**
 * The API key with this hash, and whether it still works: only while the person who made it
 * still holds the rights its scope stands for.
 */
export async function findApiKeyByHash(db: Db, hash: string): Promise<{ key: ApiKeyRow; usable: boolean } | null> {
  const row = await db
    .select({ key: apiKeys, usable: creatorHoldsScope(apiKeys) })
    .from(apiKeys)
    .leftJoin(users, eq(users.id, apiKeys.created_by))
    .where(eq(apiKeys.secret_hash, hash))
    .get();
  return row ? { key: row.key, usable: Boolean(row.usable) } : null;
}

/** The AI agents connected to a mailbox: its `mcp` keys that still work, newest first. */
export async function connectedAgents(db: Db, mailboxId: string): Promise<ConnectedAgent[]> {
  const rows = await db
    .select({ key: apiKeys, email: users.email, usable: creatorHoldsScope(apiKeys) })
    .from(apiKeys)
    .leftJoin(users, eq(users.id, apiKeys.created_by))
    .where(and(eq(apiKeys.kind, "mcp"), eq(apiKeys.scope_type, "mailbox"), eq(apiKeys.scope_id, mailboxId)))
    .orderBy(desc(apiKeys.created_at));
  return rows
    .filter((r) => r.usable)
    .map(({ key, email }) => ({
      id: key.id,
      label: key.label,
      permissions: key.permissions,
      connected_by: email,
      created_at: key.created_at,
      last_used_at: key.last_used_at,
    }));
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

/**
 * Webhooks that want an event for this mailbox, on any of these domains, and whose creator still
 * holds the rights their scope stands for.
 */
export async function matchingWebhooks(
  db: Db,
  type: WebhookEventType,
  mailboxId: string,
  domainIds: string[],
): Promise<WebhookRow[]> {
  // A deployment has few webhooks: domain-wide ones are matched here rather than with an IN list.
  const rows = await db
    .select({ webhook: webhooks })
    .from(webhooks)
    .leftJoin(users, eq(users.id, webhooks.created_by))
    .where(
      and(
        or(
          eq(webhooks.scope_type, "deployment"),
          eq(webhooks.scope_type, "domain"),
          and(eq(webhooks.scope_type, "mailbox"), eq(webhooks.scope_id, mailboxId)),
        ),
        creatorHoldsScope(webhooks),
      ),
    );
  return rows
    .map((r) => r.webhook)
    .filter((r) => (r.scope_type !== "domain" || domainIds.includes(r.scope_id ?? "")) && r.events.includes(type));
}

// ---------------------------------------------------------------- login throttling

/**
 * The keys that have reached their limit of failures in the current window. Read before a login
 * is tried, and failures are recorded after, so a burst of attempts can pass a limit by as many
 * as arrive at once. In exchange a login that works costs one read and no writes, and logins
 * that work at the same moment never refuse one another.
 */
export async function throttledKeys(db: Db, limits: [key: string, max: number][], windowMs: number): Promise<Set<string>> {
  if (limits.length === 0) return new Set();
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
  const reached = limits.filter(([key, max]) => {
    const r = rows.find((x) => x.key === key);
    return r !== undefined && now - r.window_start < windowMs && r.count >= max;
  });
  return new Set(reached.map(([key]) => key));
}

/** Counts a failure against each key, each with one statement that adds to the count in place. */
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
