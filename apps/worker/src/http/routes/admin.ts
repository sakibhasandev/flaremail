// Domains, mailboxes, addresses and users.

import { Hono } from "hono";
import type {
  CloudflareZone,
  CreateAddressRequest,
  CreateDomainRequest,
  CreateMailboxRequest,
  CreateUserRequest,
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
  mailboxUserIds,
  setAddressTargets,
  setMailboxUsers,
  setUserAccess,
  toAddress,
  toUsers,
  updateDomain,
  type AddressRow,
  type DomainRow,
} from "../../directory/directory";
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
import { optionalNumber, readJson, requireString, stringArray, type Ctx, type HonoEnv } from "../util";

export const adminRoutes = new Hono<HonoEnv>();

// ---------------------------------------------------------------- helpers

async function domainOr404(env: AppEnv, idOrName: string): Promise<DomainRow> {
  const domain = await getDomain(env.DB, idOrName);
  if (!domain) throw notFound("Domain");
  return domain;
}

async function addressOr404(env: AppEnv, idOrAddress: string): Promise<AddressRow> {
  let row: AddressRow | null;
  if (idOrAddress.includes("@")) {
    const parts = splitAddress(idOrAddress);
    row = parts ? await findAddress(env.DB, parts.local, parts.domain) : null;
  } else row = await getAddress(env.DB, idOrAddress);
  if (!row) throw notFound("Address");
  return row;
}

/** The address in the path, when the signed-in person is an admin of its domain. */
async function managedAddress(c: Ctx): Promise<AddressRow> {
  const row = await addressOr404(c.env, c.req.param("address")!);
  await requireDomainAdmin(c.env, c.get("auth"), row.domain_id);
  return row;
}

/** The ID of the mailbox in the path, when the signed-in person manages it. Others get a 404. */
async function managedMailbox(c: Ctx): Promise<string> {
  const id = c.req.param("mailbox")!;
  if (!(await getMailbox(c.env.DB, id)) || !(await canManageMailbox(c.env, c.get("auth"), id))) throw notFound("Mailbox");
  return id;
}

/** A requested new address, on a domain the signed-in person administers, that no one has yet. */
async function newAddress(env: AppEnv, auth: AuthContext, value: unknown): Promise<{ local: string; domain: DomainRow }> {
  const parts = splitAddress(requireString(value, "address", 320));
  if (!parts) throw badRequest("Invalid address.");
  validLocalPart(parts.local);
  const domain = await getDomain(env.DB, parts.domain);
  if (!domain) throw badRequest(`${parts.domain} is not a flaremail domain. Add it first.`);
  await requireDomainAdmin(env, auth, domain.id);
  if (await findAddress(env.DB, parts.local, parts.domain)) throw conflict(`${parts.local}@${parts.domain} already exists.`);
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
    if (!(await getMailbox(env.DB, id))) throw badRequest(`Mailbox ${id} does not exist.`);
    if (!isOwner(auth) && !(await canManageMailbox(env, auth, id))) {
      throw forbidden(`You do not manage mailbox ${id}.`);
    }
  }
}

function validLocalPart(local: string): void {
  if (local.includes("+")) throw badRequest("Addresses cannot contain +: it separates a tag that is ignored on delivery.");
}

async function applySetup(env: AppEnv, domain: DomainRow, mode: "api" | "manual"): Promise<void> {
  const outcome = mode === "api" ? await runDomainSetup(env, domain) : manualSetup(domain.name, domain.zone_name);
  await updateDomain(env.DB, domain.id, {
    zone_id: outcome.zone_id ?? domain.zone_id,
    zone_name: outcome.zone_name ?? domain.zone_name,
    status: outcome.status,
    setup: JSON.stringify(outcome.setup),
    warnings: JSON.stringify(outcome.warnings),
    sending_subdomain_id: outcome.sending_subdomain_id,
  });
}

async function domainResponse(env: AppEnv, id: string) {
  return (await listDomains(env.DB, [id]))[0]!;
}

// ---------------------------------------------------------------- domains

adminRoutes.get("/domains", async (c) => {
  const ids = await adminDomainIds(c.env, c.get("auth"));
  return c.json({ items: await listDomains(c.env.DB, ids), next_cursor: null });
});

adminRoutes.post("/domains", async (c) => {
  const auth = c.get("auth");
  requireOwner(auth);
  const body = await readJson<CreateDomainRequest>(c);
  const name = normalizeDomain(requireString(body.name, "name", 253));
  if (!isValidDomain(name)) throw badRequest("Invalid domain name.");
  if (await getDomain(c.env.DB, name)) throw conflict(`${name} is already added.`);
  const tokenSet = await hasApiToken(c.env);
  const mode = body.mode ?? (tokenSet ? "api" : "manual");
  if (mode === "api" && !tokenSet) throw badRequest("No Cloudflare API token is set. Use manual mode.");
  if (body.catch_all_mailbox_id && !(await getMailbox(c.env.DB, body.catch_all_mailbox_id))) {
    throw badRequest("The catch-all mailbox does not exist.");
  }
  const row: DomainRow = {
    id: randomId("dom"),
    name,
    zone_id: null,
    zone_name: null,
    status: "pending",
    catch_all_mailbox_id: body.catch_all_mailbox_id ?? null,
    setup: "[]",
    warnings: "[]",
    sending_subdomain_id: null,
    created_at: Date.now(),
  };
  await insertDomain(c.env.DB, row);
  await applySetup(c.env, row, mode);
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
    await updateDomain(c.env.DB, domain.id, { catch_all_mailbox_id: body.catch_all_mailbox_id });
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
  for (const address of await listAddresses(c.env.DB, { domainIds: [domain.id] })) {
    if (address.routing_rule_id) await deleteAddressRule(c.env, domain, address.routing_rule_id);
  }
  await teardownDomain(c.env, domain).catch((err) => console.error("teardown failed", err));
  await c.env.DB.prepare("DELETE FROM domains WHERE id = ?").bind(domain.id).run();
  return c.body(null, 204);
});

adminRoutes.get("/cloudflare/zones", async (c) => {
  requireOwner(c.get("auth"));
  const added = new Set(await allDomainNames(c.env.DB));
  const zones: CloudflareZone[] = (await listZones(c.env)).map((z) => ({
    id: z.id,
    name: z.name,
    status: z.status,
    added: added.has(z.name),
  }));
  return c.json({ items: zones, next_cursor: null });
});

// ---------------------------------------------------------------- mailboxes

adminRoutes.get("/mailboxes", async (c) => {
  const auth = c.get("auth");
  let ids: string[] | undefined;
  if (c.req.query("scope") === "admin") {
    if (!isOwner(auth)) ids = await mailboxIdsOnDomains(c.env.DB, await adminDomainIds(c.env, auth));
  } else ids = await openableMailboxIds(c.env, auth);
  return c.json({ items: await listMailboxes(c.env.DB, ids), next_cursor: null });
});

adminRoutes.post("/mailboxes", async (c) => {
  const auth = c.get("auth");
  const body = await readJson<CreateMailboxRequest>(c);
  const displayName = requireString(body.display_name, "display_name", 200);
  const { local, domain } = await newAddress(c.env, auth, body.address);
  // What the request leaves out comes from the deployment's defaults.
  const defaults = (await getConfig(c.env)).defaults;
  const givenQuota = optionalNumber(body.quota_bytes, "quota_bytes");
  const quota = givenQuota === undefined ? defaults.mailbox_quota_bytes : givenQuota;
  const limit = optionalNumber(body.daily_send_limit, "daily_send_limit") ?? defaults.mailbox_daily_send_limit;
  const userIds = stringArray(body.user_ids, "user_ids");
  for (const u of userIds) if (!(await getUser(c.env.DB, u))) throw badRequest(`User ${u} does not exist.`);

  const mailboxId = randomId("mbx");
  const now = Date.now();
  const ruleId = await addressRule(c.env, domain, local);
  await c.env.DB.prepare(
    "INSERT INTO mailboxes (id, display_name, status, quota_bytes, daily_send_limit, created_at) VALUES (?, ?, 'active', ?, ?, ?)",
  )
    .bind(mailboxId, displayName, quota, limit, now)
    .run();
  await insertAddress(
    c.env.DB,
    { id: randomId("adr"), local_part: local, domain_id: domain.id, routing_rule_id: ruleId, created_at: now },
    [mailboxId],
  );
  if (userIds.length) await setMailboxUsers(c.env.DB, mailboxId, userIds);
  return c.json((await listMailboxes(c.env.DB, [mailboxId]))[0], 201);
});

adminRoutes.get("/mailboxes/:mailbox", async (c) => {
  const auth = c.get("auth");
  const id = c.req.param("mailbox");
  const allowed = (await openableMailboxIds(c.env, auth)).includes(id) || (await canManageMailbox(c.env, auth, id));
  const mailbox = allowed ? (await listMailboxes(c.env.DB, [id]))[0] : undefined;
  if (!mailbox) throw notFound("Mailbox");
  const detail: MailboxDetail = {
    ...mailbox,
    usage: await mailboxStub(c.env, id).usage(),
    user_ids: await mailboxUserIds(c.env.DB, id),
  };
  return c.json(detail);
});

adminRoutes.patch("/mailboxes/:mailbox", async (c) => {
  const id = await managedMailbox(c);
  const body = await readJson<UpdateMailboxRequest>(c);
  const sets: string[] = [];
  const args: (string | number | null)[] = [];
  if (body.display_name !== undefined) {
    sets.push("display_name = ?");
    args.push(requireString(body.display_name, "display_name", 200));
  }
  if (body.status !== undefined) {
    if (body.status !== "active" && body.status !== "disabled") throw badRequest("status must be active or disabled.");
    sets.push("status = ?");
    args.push(body.status);
  }
  const quota = optionalNumber(body.quota_bytes, "quota_bytes");
  if (quota !== undefined) {
    sets.push("quota_bytes = ?");
    args.push(quota);
  }
  const limit = optionalNumber(body.daily_send_limit, "daily_send_limit");
  if (limit !== undefined && limit !== null) {
    sets.push("daily_send_limit = ?");
    args.push(limit);
  }
  if (sets.length) await c.env.DB.prepare(`UPDATE mailboxes SET ${sets.join(", ")} WHERE id = ?`).bind(...args, id).run();
  if (body.user_ids !== undefined) {
    const userIds = stringArray(body.user_ids, "user_ids");
    for (const u of userIds) if (!(await getUser(c.env.DB, u))) throw badRequest(`User ${u} does not exist.`);
    await setMailboxUsers(c.env.DB, id, userIds);
  }
  return c.json((await listMailboxes(c.env.DB, [id]))[0]);
});

adminRoutes.delete("/mailboxes/:mailbox", async (c) => {
  const id = await managedMailbox(c);
  // Addresses that pointed only at this mailbox go with it.
  const addresses = await listAddresses(c.env.DB, { mailboxId: id });
  for (const a of addresses) {
    if (a.mailbox_ids.length > 1) continue;
    const domain = await getDomain(c.env.DB, a.domain_id);
    if (domain && a.routing_rule_id) await deleteAddressRule(c.env, domain, a.routing_rule_id);
    await c.env.DB.prepare("DELETE FROM addresses WHERE id = ?").bind(a.id).run();
  }
  // Stop its imports now, so their provider passwords are deleted with it.
  const imports = await c.env.DB.prepare(
    "SELECT id FROM imports WHERE mailbox_id = ? AND status IN ('running', 'waiting')",
  )
    .bind(id)
    .all<{ id: string }>();
  await Promise.all(imports.results.map((r) => c.env.IMPORTS.getByName(r.id).cancel()));
  await c.env.DB.prepare("DELETE FROM mailboxes WHERE id = ?").bind(id).run();
  await mailboxStub(c.env, id).destroy();
  await c.env.EVENTS.send({ kind: "purge_mailbox", mailbox_id: id });
  return c.body(null, 204);
});

// ---------------------------------------------------------------- addresses

adminRoutes.get("/addresses", async (c) => {
  const auth = c.get("auth");
  let domainIds = await adminDomainIds(c.env, auth);
  const domainFilter = c.req.query("domain");
  if (domainFilter) {
    const d = await getDomain(c.env.DB, domainFilter);
    domainIds = d && domainIds.includes(d.id) ? [d.id] : [];
  }
  const items = await listAddresses(c.env.DB, { domainIds, mailboxId: c.req.query("mailbox") || undefined });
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
    c.env.DB,
    { id, local_part: local, domain_id: domain.id, routing_rule_id: ruleId, created_at: Date.now() },
    mailboxIds,
  );
  const row = (await getAddress(c.env.DB, id))!;
  return c.json(toAddress(row, mailboxIds), 201);
});

adminRoutes.patch("/addresses/:address", async (c) => {
  const auth = c.get("auth");
  const row = await managedAddress(c);
  const body = await readJson<UpdateAddressRequest>(c);
  const mailboxIds = [...new Set(stringArray(body.mailbox_ids, "mailbox_ids"))];
  if (mailboxIds.length === 0) throw badRequest("mailbox_ids must name at least one mailbox.");
  await checkTargets(c.env, auth, mailboxIds);
  await setAddressTargets(c.env.DB, row.id, mailboxIds);
  return c.json(toAddress(row, (await addressTargets(c.env.DB, [row.id])).get(row.id) ?? []));
});

adminRoutes.delete("/addresses/:address", async (c) => {
  const row = await managedAddress(c);
  const domain = await getDomain(c.env.DB, row.domain_id);
  if (domain && row.routing_rule_id) await deleteAddressRule(c.env, domain, row.routing_rule_id);
  await c.env.DB.prepare("DELETE FROM addresses WHERE id = ?").bind(row.id).run();
  return c.body(null, 204);
});

// ---------------------------------------------------------------- users

const ROLES: Role[] = ["owner", "domain_admin", "member"];

async function userResponse(env: AppEnv, id: string) {
  const row = await getUser(env.DB, id);
  if (!row) throw notFound("User");
  return (await toUsers(env.DB, [row], await allDomainNames(env.DB)))[0]!;
}

async function checkAccessLists(env: AppEnv, mailboxIds: string[], domainIds: string[]): Promise<void> {
  for (const m of mailboxIds) if (!(await getMailbox(env.DB, m))) throw badRequest(`Mailbox ${m} does not exist.`);
  for (const d of domainIds) if (!(await getDomain(env.DB, d))) throw badRequest(`Domain ${d} does not exist.`);
}

adminRoutes.get("/users", async (c) => {
  requireOwner(c.get("auth"));
  const items = await toUsers(c.env.DB, await listUserRows(c.env.DB), await allDomainNames(c.env.DB));
  return c.json({ items, next_cursor: null });
});

adminRoutes.post("/users", async (c) => {
  requireOwner(c.get("auth"));
  const body = await readJson<CreateUserRequest>(c);
  const email = requireString(body.email, "email", 320).toLowerCase();
  if (!splitAddress(email)) throw badRequest("Invalid email address.");
  if (!ROLES.includes(body.role)) throw badRequest("role must be owner, domain_admin or member.");
  if (await getUserByEmail(c.env.DB, email)) throw conflict(`${email} is already a user.`);
  const mailboxIds = stringArray(body.mailbox_ids, "mailbox_ids");
  const domainIds = stringArray(body.domain_ids, "domain_ids");
  await checkAccessLists(c.env, mailboxIds, domainIds);
  const id = randomId("usr");
  await c.env.DB.prepare("INSERT INTO users (id, email, role, created_at) VALUES (?, ?, ?, ?)")
    .bind(id, email, body.role, Date.now())
    .run();
  await setUserAccess(c.env.DB, id, mailboxIds, body.role === "domain_admin" ? domainIds : []);
  await trySyncAccessPolicy(c.env);
  return c.json(await userResponse(c.env, id), 201);
});

adminRoutes.patch("/users/:user", async (c) => {
  requireOwner(c.get("auth"));
  const id = c.req.param("user");
  const row = await getUser(c.env.DB, id);
  if (!row) throw notFound("User");
  const body = await readJson<UpdateUserRequest>(c);
  if (body.role !== undefined) {
    if (!ROLES.includes(body.role)) throw badRequest("role must be owner, domain_admin or member.");
    if (row.role === "owner" && body.role !== "owner") {
      const owners = await c.env.DB.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'owner'").first<{ n: number }>();
      if ((owners?.n ?? 0) <= 1) throw conflict("A deployment needs at least one owner.");
    }
    await c.env.DB.prepare("UPDATE users SET role = ? WHERE id = ?").bind(body.role, id).run();
  }
  const mailboxIds = body.mailbox_ids === undefined ? undefined : stringArray(body.mailbox_ids, "mailbox_ids");
  const domainIds = body.domain_ids === undefined ? undefined : stringArray(body.domain_ids, "domain_ids");
  await checkAccessLists(c.env, mailboxIds ?? [], domainIds ?? []);
  await setUserAccess(c.env.DB, id, mailboxIds, domainIds);
  return c.json(await userResponse(c.env, id));
});

adminRoutes.delete("/users/:user", async (c) => {
  const auth = c.get("auth");
  requireOwner(auth);
  const id = c.req.param("user");
  const row = await getUser(c.env.DB, id);
  if (!row) throw notFound("User");
  if (auth.kind === "access" && auth.user?.id === id) throw conflict("You cannot remove yourself.");
  if (row.role === "owner") {
    const owners = await c.env.DB.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'owner'").first<{ n: number }>();
    if ((owners?.n ?? 0) <= 1) throw conflict("A deployment needs at least one owner.");
  }
  await c.env.DB.prepare("DELETE FROM users WHERE id = ?").bind(id).run();
  await trySyncAccessPolicy(c.env);
  return c.body(null, 204);
});

