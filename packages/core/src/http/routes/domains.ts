// Domains, and setting them up.

import { Hono } from "hono";
import type { CreateDomainRequest, UpdateDomainRequest } from "@flaremail/api";
import type { Platform } from "../../platform";
import { adminDomainIds, isOwner, requireDomainAdmin, requireOwner } from "../../auth/context";
import {
  deleteDomain,
  getDomain,
  getMailbox,
  insertDomain,
  listAddresses,
  listDomains,
  updateDomain,
  type DomainRow,
} from "../../directory/directory";
import { isValidDomain, normalizeDomain } from "../../lib/address";
import { randomId } from "../../lib/crypto";
import { badRequest, conflict } from "../../lib/errors";
import { readJson, requireString, type HonoEnv } from "../util";
import { checkTargets, domainOr404 } from "./admin-request";

export const domainRoutes = new Hono<HonoEnv>();

async function applySetup(env: Platform, domain: DomainRow, mode: "api" | "manual"): Promise<void> {
  const outcome = mode === "api" ? await env.domains.setUp(domain) : env.domains.manualSteps(domain);
  await updateDomain(env.db, domain.id, {
    zone_id: outcome.zone_id ?? domain.zone_id,
    zone_name: outcome.zone_name ?? domain.zone_name,
    status: outcome.status,
    setup: outcome.setup,
    warnings: outcome.warnings,
    sending_subdomain_id: outcome.sending_subdomain_id,
  });
}

async function domainResponse(env: Platform, id: string) {
  return (await listDomains(env.db, [id]))[0]!;
}

domainRoutes.get("/domains", async (c) => {
  const auth = c.get("auth");
  // The owner's list is every domain, with no list of IDs to send.
  const ids = isOwner(auth) ? undefined : await adminDomainIds(c.env, auth);
  return c.json({ items: await listDomains(c.env.db, ids), next_cursor: null });
});

domainRoutes.post("/domains", async (c) => {
  const auth = c.get("auth");
  requireOwner(auth);
  const body = await readJson<CreateDomainRequest>(c);
  const name = normalizeDomain(requireString(body.name, "name", 253));
  if (!isValidDomain(name)) throw badRequest("Invalid domain name.");
  if (await getDomain(c.env.db, name)) throw conflict(`${name} is already added.`);
  const tokenSet = await c.env.domains.automatic();
  const mode = body.mode ?? (tokenSet ? "api" : "manual");
  if (mode === "api" && !tokenSet) throw badRequest("No Cloudflare API token is set. Use manual mode.");
  if (body.catch_all_mailbox_id && !(await getMailbox(c.env.db, body.catch_all_mailbox_id))) {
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
  await insertDomain(c.env.db, row);
  try {
    await applySetup(c.env, row, mode);
  } catch (err) {
    // Setup records what fails as a step. Anything else leaves no half-added domain behind,
    // so that adding it again works.
    await deleteDomain(c.env.db, row.id);
    throw err;
  }
  return c.json(await domainResponse(c.env, row.id), 201);
});

domainRoutes.get("/domains/:domain", async (c) => {
  const domain = await domainOr404(c.env, c.req.param("domain"));
  await requireDomainAdmin(c.env, c.get("auth"), domain.id);
  return c.json(await domainResponse(c.env, domain.id));
});

domainRoutes.patch("/domains/:domain", async (c) => {
  const auth = c.get("auth");
  const domain = await domainOr404(c.env, c.req.param("domain"));
  await requireDomainAdmin(c.env, auth, domain.id);
  const body = await readJson<UpdateDomainRequest>(c);
  if (body.catch_all_mailbox_id !== undefined) {
    if (body.catch_all_mailbox_id !== null) await checkTargets(c.env, auth, [body.catch_all_mailbox_id]);
    await updateDomain(c.env.db, domain.id, { catch_all_mailbox_id: body.catch_all_mailbox_id });
  }
  return c.json(await domainResponse(c.env, domain.id));
});

/** Runs domain setup again, for example after fixing a problem it reported. */
domainRoutes.post("/domains/:domain/setup", async (c) => {
  requireOwner(c.get("auth"));
  const domain = await domainOr404(c.env, c.req.param("domain"));
  const body = (await c.req.json().catch(() => ({}))) as { mode?: "api" | "manual" };
  await applySetup(c.env, domain, body.mode ?? ((await c.env.domains.automatic()) ? "api" : "manual"));
  return c.json(await domainResponse(c.env, domain.id));
});

domainRoutes.delete("/domains/:domain", async (c) => {
  requireOwner(c.get("auth"));
  const domain = await domainOr404(c.env, c.req.param("domain"));
  // Mailboxes stay: they can have addresses on other domains.
  for (const address of await listAddresses(c.env.db, { domainIds: [domain.id] })) {
    if (address.routing_rule_id) await c.env.domains.removeRoute(domain, address.routing_rule_id);
  }
  await c.env.domains.tearDown(domain).catch((err) => console.error("teardown failed", err));
  await deleteDomain(c.env.db, domain.id);
  return c.body(null, 204);
});
