// Domains, mailboxes, addresses and users.

import { Hono } from "hono";
import { and, eq, inArray } from "drizzle-orm";
import type {
  CloudflareZone,
  CreateAddressRequest,
  CreateDomainRequest,
  CreateMailboxRequest,
  CreateUserRequest,
  MailboxAiSettings,
  MailboxDetail,
  Role,
  UpdateAddressRequest,
  UpdateDomainRequest,
  UpdateMailboxRequest,
  UpdateUserRequest,
} from "@flaremail/api";
import { mailboxStub, type AppEnv } from "../../env";
import {
  adminDomainIds,
  canManageMailbox,
  isOwner,
  openableMailboxIds,
  requireDomainAdmin,
  requireOwner,
  type AuthContext,
} from "../../auth/context";
import {
  addressTargets,
  allDomainNames,
  deleteAddress,
  deleteDomain,
  findAddress,
  getAddress,
  getDomain,
  getMailbox,
  getUser,
  getUserByEmail,
  insertAddress,
  insertDomain,
  listAddresses,
  listDomains,
  listMailboxes,
  listUserRows,
  mailboxIdsOnDomains,
  ownerCount,
  mailboxUserIds,
  setAddressTargets,
  setMailboxUsers,
  setUserAccess,
  userMailboxIds,
  toAddress,
  toUsers,
  updateDomain,
  type AddressRow,
  type DomainRow,
  type MailboxRow,
  type UserRow,
} from "../../directory/directory";
import { db } from "../../directory/db";
import { imports, mailboxes, users } from "../../directory/schema";
import { hasApiToken, listZones } from "../../cloudflare/api";
import { trySyncAccessPolicy } from "../../cloudflare/web";
import { getConfig } from "../../config";
import {
  createAddressRule,
  deleteAddressRule,
  manualSetup,
  runDomainSetup,
  teardownDomain,
} from "../../cloudflare/setup";
import { isValidDomain, normalizeDomain, splitAddress } from "../../lib/address";
import { randomId } from "../../lib/crypto";
import { badRequest, conflict, forbidden, notFound } from "../../lib/errors";
import { readAiChange, readJson, requireString, stringArray, type Ctx, type HonoEnv } from "../util";
import { aiSettings } from "../../ai/settings";
import { createSearchIndex, searchIndexChanged } from "../../ai/meaning";

export const adminRoutes = new Hono<HonoEnv>();

// ---------------------------------------------------------------- helpers

async function domainOr404(env: AppEnv, idOrName: string): Promise<DomainRow> {
  const domain = await getDomain(db(env), idOrName);
  if (!domain) throw notFound("Domain");
  return domain;
}

async function addressOr404(env: AppEnv, idOrAddress: string): Promise<AddressRow> {
  let row: AddressRow | null;
  if (idOrAddress.includes("@")) {
    const parts = splitAddress(idOrAddress);
    row = parts ? await findAddress(db(env), parts.local, parts.domain) : null;
  } else row = await getAddress(db(env), idOrAddress);
  if (!row) throw notFound("Address");
  return row;
}

/** The address in the path, when the signed-in person is an admin of its domain. */
async function managedAddress(c: Ctx): Promise<AddressRow> {
  const row = await addressOr404(c.env, c.req.param("address")!);
  await requireDomainAdmin(c.env, c.get("auth"), row.domain_id);
  return row;
}

/** How long a deleted mailbox's purge waits, so that it runs after the mailbox has left the directory. */
const PURGE_DELAY_SECONDS = 60;

/** The mailbox in the path, when the signed-in person manages it. Others get a 404. */
async function managedMailbox(c: Ctx): Promise<MailboxRow> {
  const mailbox = await getMailbox(db(c.env), c.req.param("mailbox")!);
  if (!mailbox || !(await canManageMailbox(c.env, c.get("auth"), mailbox.id))) throw notFound("Mailbox");
  return mailbox;
}

/** A requested new address, on a domain the signed-in person administers, that no one has yet. */
async function newAddress(env: AppEnv, auth: AuthContext, value: unknown): Promise<{ local: string; domain: DomainRow }> {
  const parts = splitAddress(requireString(value, "address", 320));
  if (!parts) throw badRequest("Invalid address.");
  validLocalPart(parts.local);
  const domain = await getDomain(db(env), parts.domain);
  if (!domain) throw badRequest(`${parts.domain} is not a flaremail domain. Add it first.`);
  await requireDomainAdmin(env, auth, domain.id);
  if (await findAddress(db(env), parts.local, parts.domain)) throw conflict(`${parts.local}@${parts.domain} already exists.`);
  return { local: parts.local, domain };
}

/**
 * Routes a new address to this Worker, when its domain is below its zone's apex. The zone's
 * catch-all covers the apex domain's addresses, so those need no rule of their own.
 */
async function addressRule(env: AppEnv, domain: DomainRow, local: string): Promise<string | null> {
  if (!domain.zone_name || domain.zone_name === domain.name) return null;
  return createAddressRule(env, domain, `${local}@${domain.name}`);
}

/** Domain admins may point addresses only at mailboxes they already manage, so they cannot take over others. */
async function checkTargets(env: AppEnv, auth: AuthContext, mailboxIds: string[]): Promise<void> {
  for (const id of mailboxIds) {
    if (!(await getMailbox(db(env), id))) throw badRequest(`Mailbox ${id} does not exist.`);
    if (!isOwner(auth) && !(await canManageMailbox(env, auth, id))) {
      throw forbidden(`You do not manage mailbox ${id}.`);
    }
  }
}

/**
 * The most storage someone other than the owner may give a mailbox: the larger of its quota now
 * and the deployment's default, or null for no limit when either has none.
 */
function quotaCeiling(current: number | null, byDefault: number | null): number | null {
  return current === null || byDefault === null ? null : Math.max(current, byDefault);
}

/**
 * A mailbox's storage quota from a request: a positive whole number of bytes, or null for none.
 * Only the owner may go past `ceiling` (see quotaCeiling). Undefined when left out.
 */
function quotaParam(auth: AuthContext, value: unknown, ceiling: number | null): number | null | undefined {
  if (value === undefined) return undefined;
  if (value !== null && (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0)) {
    throw badRequest("quota_bytes must be a positive whole number of bytes, or null.");
  }
  if (ceiling !== null && !isOwner(auth)) {
    if (value === null) throw forbidden("Only the owner can give a mailbox unlimited storage.");
    if (value > ceiling) throw forbidden(`Only the owner can give a mailbox more than ${ceiling} bytes of storage.`);
  }
  return value;
}

/** A mailbox's daily sending limit from a request: 0, for a mailbox that only receives, to 100000. Undefined when left out. */
function sendLimitParam(value: unknown): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > 100_000) {
    throw badRequest("daily_send_limit must be a whole number from 0 (receive only) to 100000.");
  }
  return value;
}

function validLocalPart(local: string): void {
  if (local.includes("+")) throw badRequest("Addresses cannot contain +: it separates a tag that is ignored on delivery.");
}

async function applySetup(env: AppEnv, domain: DomainRow, mode: "api" | "manual"): Promise<void> {
  const outcome = mode === "api" ? await runDomainSetup(env, domain) : manualSetup(domain.name, domain.zone_name);
  await updateDomain(db(env), domain.id, {
    zone_id: outcome.zone_id ?? domain.zone_id,
    zone_name: outcome.zone_name ?? domain.zone_name,
    status: outcome.status,
    setup: outcome.setup,
    warnings: outcome.warnings,
    sending_subdomain_id: outcome.sending_subdomain_id,
  });
}

async function domainResponse(env: AppEnv, id: string) {
  return (await listDomains(db(env), [id]))[0]!;
}

// ---------------------------------------------------------------- domains

adminRoutes.get("/domains", async (c) => {
  const auth = c.get("auth");
  // The owner's list is every domain, with no list of IDs to send.
  const ids = isOwner(auth) ? undefined : await adminDomainIds(c.env, auth);
  return c.json({ items: await listDomains(db(c.env), ids), next_cursor: null });
});

adminRoutes.post("/domains", async (c) => {
  const auth = c.get("auth");
  requireOwner(auth);
  const body = await readJson<CreateDomainRequest>(c);
  const name = normalizeDomain(requireString(body.name, "name", 253));
  if (!isValidDomain(name)) throw badRequest("Invalid domain name.");
  if (await getDomain(db(c.env), name)) throw conflict(`${name} is already added.`);
  const tokenSet = await hasApiToken(c.env);
  const mode = body.mode ?? (tokenSet ? "api" : "manual");
  if (mode === "api" && !tokenSet) throw badRequest("No Cloudflare API token is set. Use manual mode.");
  if (body.catch_all_mailbox_id && !(await getMailbox(db(c.env), body.catch_all_mailbox_id))) {
    throw badRequest("The catch-all mailbox does not exist.");
  }
  const row: DomainRow = {
    id: randomId("dom"),
    name,
    zone_id: null,
    zone_name: null,
    status: "pending",
    catch_all_mailbox_id: body.catch_all_mailbox_id ?? null,
    setup: [],
    warnings: [],
    sending_subdomain_id: null,
    created_at: Date.now(),
  };
  await insertDomain(db(c.env), row);
  try {
    await applySetup(c.env, row, mode);
  } catch (err) {
    // Setup records what fails as a step. Anything else leaves no half-added domain behind,
    // so that adding it again works.
    await deleteDomain(db(c.env), row.id);
    throw err;
  }
  return c.json(await domainResponse(c.env, row.id), 201);
});

adminRoutes.get("/domains/:domain", async (c) => {
  const domain = await domainOr404(c.env, c.req.param("domain"));
  await requireDomainAdmin(c.env, c.get("auth"), domain.id);
  return c.json(await domainResponse(c.env, domain.id));
});

adminRoutes.patch("/domains/:domain", async (c) => {
  const auth = c.get("auth");
  const domain = await domainOr404(c.env, c.req.param("domain"));
  await requireDomainAdmin(c.env, auth, domain.id);
  const body = await readJson<UpdateDomainRequest>(c);
  if (body.catch_all_mailbox_id !== undefined) {
    if (body.catch_all_mailbox_id !== null) await checkTargets(c.env, auth, [body.catch_all_mailbox_id]);
    await updateDomain(db(c.env), domain.id, { catch_all_mailbox_id: body.catch_all_mailbox_id });
  }
  return c.json(await domainResponse(c.env, domain.id));
});

/** Runs domain setup again, for example after fixing a problem it reported. */
adminRoutes.post("/domains/:domain/setup", async (c) => {
  requireOwner(c.get("auth"));
  const domain = await domainOr404(c.env, c.req.param("domain"));
  const body = (await c.req.json().catch(() => ({}))) as { mode?: "api" | "manual" };
  await applySetup(c.env, domain, body.mode ?? ((await hasApiToken(c.env)) ? "api" : "manual"));
  return c.json(await domainResponse(c.env, domain.id));
});

adminRoutes.delete("/domains/:domain", async (c) => {
  requireOwner(c.get("auth"));
  const domain = await domainOr404(c.env, c.req.param("domain"));
  // Mailboxes stay: they can have addresses on other domains.
  for (const address of await listAddresses(db(c.env), { domainIds: [domain.id] })) {
    if (address.routing_rule_id) await deleteAddressRule(c.env, domain, address.routing_rule_id);
  }
  await teardownDomain(c.env, domain).catch((err) => console.error("teardown failed", err));
  await deleteDomain(db(c.env), domain.id);
  return c.body(null, 204);
});

adminRoutes.get("/cloudflare/zones", async (c) => {
  requireOwner(c.get("auth"));
  const added = new Set(await allDomainNames(db(c.env)));
  const zones: CloudflareZone[] = (await listZones(c.env)).map((z) => ({
    id: z.id,
    name: z.name,
    status: z.status,
    added: added.has(z.name),
  }));
  return c.json({ items: zones, next_cursor: null });
});

// ---------------------------------------------------------------- mailboxes

/** Deletes the conversations with Ask your inbox of people who can no longer open these mailboxes. */
async function forgetConversations(env: AppEnv, mailboxIds: string[], userIds: string[]): Promise<void> {
  if (!userIds.length) return;
  await Promise.all(mailboxIds.map((m) => mailboxStub(env, m).clearAssistant(userIds)));
}

/** Refuses a list of user IDs that names someone who does not exist. */
async function checkUsers(env: AppEnv, userIds: string[]): Promise<void> {
  for (const u of userIds) if (!(await getUser(db(env), u))) throw badRequest(`User ${u} does not exist.`);
}

function statusParam(value: unknown): "active" | "disabled" {
  if (value !== "active" && value !== "disabled") throw badRequest("status must be active or disabled.");
  return value;
}

/** The columns a change to a mailbox sets, with each field checked in turn. */
async function mailboxChanges(env: AppEnv, auth: AuthContext, current: MailboxRow, body: UpdateMailboxRequest) {
  const set: Partial<typeof mailboxes.$inferInsert> = {};
  if (body.display_name !== undefined) set.display_name = requireString(body.display_name, "display_name", 200);
  if (body.status !== undefined) set.status = statusParam(body.status);
  const { defaults } = await getConfig(env);
  const quota = quotaParam(auth, body.quota_bytes, quotaCeiling(current.quota_bytes, defaults.mailbox_quota_bytes));
  if (quota !== undefined) set.quota_bytes = quota;
  const limit = sendLimitParam(body.daily_send_limit);
  if (limit !== undefined) set.daily_send_limit = limit;
  // Only admins turn AI features on: the deployment's Cloudflare account pays for them.
  if (body.ai !== undefined) set.ai = { ...aiSettings(current.ai), ...readAiChange(body.ai, "ai") };
  // Search by meaning gets an index of its own each time it is turned on; it is made first, so a
  // token that may not use Vectorize leaves the setting off.
  if (set.ai?.semantic_search && !current.search_index) set.search_index = await createSearchIndex(env, current.id);
  else if (set.ai && !set.ai.semantic_search && current.search_index) set.search_index = null;
  return set;
}

/** Deletes what each AI feature that is off kept while it was on. */
async function clearAiData(env: AppEnv, mailboxId: string, ai: Partial<MailboxAiSettings>): Promise<void> {
  const stub = mailboxStub(env, mailboxId);
  // The spam filter's examples, and what the writing model made, are kept only while their feature is on.
  if (!ai.spam_filter) await stub.clearSpamExamples();
  const off = [...(ai.summaries ? [] : (["summary"] as const)), ...(ai.writing_help ? [] : (["replies"] as const))];
  if (off.length) await stub.clearAiAnswers(off);
  // Everyone's conversations with Ask your inbox go when it is turned off.
  if (!ai.assistant) await stub.clearAssistant();
}

/** Sets who can open a mailbox, and forgets the conversations of those who no longer can. */
async function replaceMailboxUsers(env: AppEnv, mailboxId: string, value: unknown): Promise<void> {
  const userIds = stringArray(value, "user_ids");
  await checkUsers(env, userIds);
  const before = await mailboxUserIds(db(env), mailboxId);
  await setMailboxUsers(db(env), mailboxId, userIds);
  await forgetConversations(env, [mailboxId], before.filter((u) => !userIds.includes(u)));
}

adminRoutes.get("/mailboxes", async (c) => {
  const auth = c.get("auth");
  let ids: string[] | undefined;
  if (c.req.query("scope") === "admin") {
    if (!isOwner(auth)) ids = await mailboxIdsOnDomains(db(c.env), await adminDomainIds(c.env, auth));
  } else ids = await openableMailboxIds(c.env, auth);
  return c.json({ items: await listMailboxes(db(c.env), ids), next_cursor: null });
});

adminRoutes.post("/mailboxes", async (c) => {
  const auth = c.get("auth");
  const body = await readJson<CreateMailboxRequest>(c);
  const displayName = requireString(body.display_name, "display_name", 200);
  const { local, domain } = await newAddress(c.env, auth, body.address);
  // What the request leaves out comes from the deployment's defaults.
  const defaults = (await getConfig(c.env)).defaults;
  const givenQuota = quotaParam(auth, body.quota_bytes, defaults.mailbox_quota_bytes);
  const quota = givenQuota === undefined ? defaults.mailbox_quota_bytes : givenQuota;
  const limit = sendLimitParam(body.daily_send_limit) ?? defaults.mailbox_daily_send_limit;
  const ai = { ...defaults.mailbox_ai, ...(body.ai === undefined ? {} : readAiChange(body.ai, "ai")) };
  const userIds = stringArray(body.user_ids, "user_ids");
  await checkUsers(c.env, userIds);

  const mailboxId = randomId("mbx");
  const now = Date.now();
  // Before anything else is made, so a token that may not use Vectorize leaves nothing behind.
  const searchIndex = ai.semantic_search ? await createSearchIndex(c.env, mailboxId) : null;
  const ruleId = await addressRule(c.env, domain, local);
  await db(c.env).insert(mailboxes).values({
    id: mailboxId,
    display_name: displayName,
    status: "active",
    quota_bytes: quota,
    daily_send_limit: limit,
    ai,
    search_index: searchIndex,
    created_at: now,
  });
  await searchIndexChanged(c.env, mailboxId, null, searchIndex);
  await insertAddress(
    db(c.env),
    { id: randomId("adr"), local_part: local, domain_id: domain.id, routing_rule_id: ruleId, created_at: now },
    [mailboxId],
  );
  if (userIds.length) await setMailboxUsers(db(c.env), mailboxId, userIds);
  return c.json((await listMailboxes(db(c.env), [mailboxId]))[0], 201);
});

adminRoutes.get("/mailboxes/:mailbox", async (c) => {
  const auth = c.get("auth");
  const id = c.req.param("mailbox");
  const allowed = (await openableMailboxIds(c.env, auth)).includes(id) || (await canManageMailbox(c.env, auth, id));
  const mailbox = allowed ? (await listMailboxes(db(c.env), [id]))[0] : undefined;
  if (!mailbox) throw notFound("Mailbox");
  const detail: MailboxDetail = {
    ...mailbox,
    usage: await mailboxStub(c.env, id).usage(),
    user_ids: await mailboxUserIds(db(c.env), id),
  };
  return c.json(detail);
});

adminRoutes.patch("/mailboxes/:mailbox", async (c) => {
  const current = await managedMailbox(c);
  const id = current.id;
  const body = await readJson<UpdateMailboxRequest>(c);
  const set = await mailboxChanges(c.env, c.get("auth"), current, body);
  if (Object.keys(set).length) await db(c.env).update(mailboxes).set(set).where(eq(mailboxes.id, id));
  if (set.search_index !== undefined) await searchIndexChanged(c.env, id, current.search_index, set.search_index);
  if (set.ai) await clearAiData(c.env, id, set.ai);
  if (body.user_ids !== undefined) await replaceMailboxUsers(c.env, id, body.user_ids);
  return c.json((await listMailboxes(db(c.env), [id]))[0]);
});

adminRoutes.delete("/mailboxes/:mailbox", async (c) => {
  const { id, search_index: searchIndex } = await managedMailbox(c);
  // Addresses that pointed only at this mailbox go with it.
  const addresses = await listAddresses(db(c.env), { mailboxId: id });
  for (const a of addresses) {
    if (a.mailbox_ids.length > 1) continue;
    const domain = await getDomain(db(c.env), a.domain_id);
    if (domain && a.routing_rule_id) await deleteAddressRule(c.env, domain, a.routing_rule_id);
    await deleteAddress(db(c.env), a.id);
  }
  // Stop its imports now, so their provider passwords are deleted with it.
  const active = await db(c.env)
    .select({ id: imports.id })
    .from(imports)
    .where(and(eq(imports.mailbox_id, id), inArray(imports.status, ["running", "waiting"])));
  await Promise.all(active.map((r) => c.env.IMPORTS.getByName(r.id).cancel()));
  // The purge is queued first, to run once the mailbox is gone from the directory. It also
  // destroys the mailbox object, so if this request stops after the directory row is
  // deleted, nothing is left that no one can reach.
  await c.env.EVENTS.send({ kind: "purge_mailbox", mailbox_id: id }, { delaySeconds: PURGE_DELAY_SECONDS });
  if (searchIndex) await c.env.EVENTS.send({ kind: "drop_search_index", index: searchIndex });
  await db(c.env).delete(mailboxes).where(eq(mailboxes.id, id));
  try {
    await mailboxStub(c.env, id).destroy();
  } catch (err) {
    console.warn("Could not destroy a deleted mailbox's object now; its purge will", id, err);
  }
  return c.body(null, 204);
});

// ---------------------------------------------------------------- addresses

adminRoutes.get("/addresses", async (c) => {
  const auth = c.get("auth");
  // The owner's list is every address, with no list of domain IDs to send.
  let domainIds = isOwner(auth) ? undefined : await adminDomainIds(c.env, auth);
  const domainFilter = c.req.query("domain");
  if (domainFilter) {
    const d = await getDomain(db(c.env), domainFilter);
    domainIds = d && (!domainIds || domainIds.includes(d.id)) ? [d.id] : [];
  }
  const items = await listAddresses(db(c.env), { domainIds, mailboxId: c.req.query("mailbox") || undefined });
  return c.json({ items, next_cursor: null });
});

adminRoutes.post("/addresses", async (c) => {
  const auth = c.get("auth");
  const body = await readJson<CreateAddressRequest>(c);
  const { local, domain } = await newAddress(c.env, auth, body.address);
  const mailboxIds = [...new Set(stringArray(body.mailbox_ids, "mailbox_ids"))];
  if (mailboxIds.length === 0) throw badRequest("mailbox_ids must name at least one mailbox.");
  await checkTargets(c.env, auth, mailboxIds);
  const ruleId = await addressRule(c.env, domain, local);
  const id = randomId("adr");
  await insertAddress(
    db(c.env),
    { id, local_part: local, domain_id: domain.id, routing_rule_id: ruleId, created_at: Date.now() },
    mailboxIds,
  );
  const row = (await getAddress(db(c.env), id))!;
  return c.json(toAddress(row, mailboxIds), 201);
});

adminRoutes.patch("/addresses/:address", async (c) => {
  const auth = c.get("auth");
  const row = await managedAddress(c);
  const body = await readJson<UpdateAddressRequest>(c);
  const mailboxIds = [...new Set(stringArray(body.mailbox_ids, "mailbox_ids"))];
  if (mailboxIds.length === 0) throw badRequest("mailbox_ids must name at least one mailbox.");
  await checkTargets(c.env, auth, mailboxIds);
  await setAddressTargets(db(c.env), row.id, mailboxIds);
  return c.json(toAddress(row, (await addressTargets(db(c.env), [row.id])).get(row.id) ?? []));
});

adminRoutes.delete("/addresses/:address", async (c) => {
  const row = await managedAddress(c);
  const domain = await getDomain(db(c.env), row.domain_id);
  if (domain && row.routing_rule_id) await deleteAddressRule(c.env, domain, row.routing_rule_id);
  await deleteAddress(db(c.env), row.id);
  return c.body(null, 204);
});

// ---------------------------------------------------------------- users

const ROLES: Role[] = ["owner", "domain_admin", "member"];

async function userResponse(env: AppEnv, id: string) {
  const row = await getUser(db(env), id);
  if (!row) throw notFound("User");
  return (await toUsers(db(env), [row], await allDomainNames(db(env))))[0]!;
}

/** Refuses to leave the deployment without an owner. */
async function keepAnOwner(env: AppEnv): Promise<void> {
  if ((await ownerCount(db(env))) <= 1) throw conflict("A deployment needs at least one owner.");
}

/** Changes a user's role, keeping at least one owner. */
async function changeRole(env: AppEnv, row: UserRow, role: Role): Promise<void> {
  if (!ROLES.includes(role)) throw badRequest("role must be owner, domain_admin or member.");
  if (row.role === "owner" && role !== "owner") await keepAnOwner(env);
  await db(env).update(users).set({ role }).where(eq(users.id, row.id));
}

async function checkAccessLists(env: AppEnv, mailboxIds: string[], domainIds: string[]): Promise<void> {
  for (const m of mailboxIds) if (!(await getMailbox(db(env), m))) throw badRequest(`Mailbox ${m} does not exist.`);
  for (const d of domainIds) if (!(await getDomain(db(env), d))) throw badRequest(`Domain ${d} does not exist.`);
}

adminRoutes.get("/users", async (c) => {
  requireOwner(c.get("auth"));
  const items = await toUsers(db(c.env), await listUserRows(db(c.env)), await allDomainNames(db(c.env)));
  return c.json({ items, next_cursor: null });
});

adminRoutes.post("/users", async (c) => {
  requireOwner(c.get("auth"));
  const body = await readJson<CreateUserRequest>(c);
  const email = requireString(body.email, "email", 320).toLowerCase();
  if (!splitAddress(email)) throw badRequest("Invalid email address.");
  if (!ROLES.includes(body.role)) throw badRequest("role must be owner, domain_admin or member.");
  if (await getUserByEmail(db(c.env), email)) throw conflict(`${email} is already a user.`);
  const mailboxIds = stringArray(body.mailbox_ids, "mailbox_ids");
  const domainIds = stringArray(body.domain_ids, "domain_ids");
  await checkAccessLists(c.env, mailboxIds, domainIds);
  const id = randomId("usr");
  await db(c.env).insert(users).values({ id, email, role: body.role, created_at: Date.now() });
  await setUserAccess(db(c.env), id, mailboxIds, body.role === "domain_admin" ? domainIds : []);
  await trySyncAccessPolicy(c.env);
  return c.json(await userResponse(c.env, id), 201);
});

adminRoutes.patch("/users/:user", async (c) => {
  requireOwner(c.get("auth"));
  const id = c.req.param("user");
  const row = await getUser(db(c.env), id);
  if (!row) throw notFound("User");
  const body = await readJson<UpdateUserRequest>(c);
  if (body.role !== undefined) await changeRole(c.env, row, body.role);
  const mailboxIds = body.mailbox_ids === undefined ? undefined : stringArray(body.mailbox_ids, "mailbox_ids");
  const domainIds = body.domain_ids === undefined ? undefined : stringArray(body.domain_ids, "domain_ids");
  await checkAccessLists(c.env, mailboxIds ?? [], domainIds ?? []);
  const before = mailboxIds === undefined ? [] : await userMailboxIds(db(c.env), id);
  await setUserAccess(db(c.env), id, mailboxIds, domainIds);
  if (mailboxIds !== undefined) await forgetConversations(c.env, before.filter((m) => !mailboxIds.includes(m)), [id]);
  return c.json(await userResponse(c.env, id));
});

adminRoutes.delete("/users/:user", async (c) => {
  const auth = c.get("auth");
  requireOwner(auth);
  const id = c.req.param("user");
  const row = await getUser(db(c.env), id);
  if (!row) throw notFound("User");
  if (auth.kind === "access" && auth.user?.id === id) throw conflict("You cannot remove yourself.");
  if (row.role === "owner") await keepAnOwner(c.env);
  const opened = await userMailboxIds(db(c.env), id);
  await db(c.env).delete(users).where(eq(users.id, id));
  await forgetConversations(c.env, opened, [id]);
  await trySyncAccessPolicy(c.env);
  return c.body(null, 204);
});

