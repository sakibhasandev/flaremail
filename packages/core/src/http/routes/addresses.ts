// Addresses, and the mailboxes they deliver to.

import { Hono } from "hono";
import type { CreateAddressRequest, UpdateAddressRequest } from "@flaremail/api";
import type { Platform } from "../../platform";
import { adminDomainIds, isOwner, requireDomainAdmin } from "../../auth/context";
import {
  addressTargets,
  deleteAddress,
  findAddress,
  getAddress,
  getDomain,
  insertAddress,
  listAddresses,
  setAddressTargets,
  toAddress,
  type AddressRow,
} from "../../directory/directory";
import { splitAddress } from "../../lib/address";
import { randomId } from "../../lib/crypto";
import { badRequest, notFound } from "../../lib/errors";
import { readJson, stringArray, type Ctx, type HonoEnv } from "../util";
import { checkTargets, newAddress } from "./admin-request";

export const addressRoutes = new Hono<HonoEnv>();

async function addressOr404(env: Platform, idOrAddress: string): Promise<AddressRow> {
  let row: AddressRow | null;
  if (idOrAddress.includes("@")) {
    const parts = splitAddress(idOrAddress);
    row = parts ? await findAddress(env.db, parts.local, parts.domain) : null;
  } else row = await getAddress(env.db, idOrAddress);
  if (!row) throw notFound("Address");
  return row;
}

/** The address in the path, when the signed-in person is an admin of its domain. */
async function managedAddress(c: Ctx): Promise<AddressRow> {
  const row = await addressOr404(c.env, c.req.param("address")!);
  await requireDomainAdmin(c.env, c.get("auth"), row.domain_id);
  return row;
}

addressRoutes.get("/addresses", async (c) => {
  const auth = c.get("auth");
  // The owner's list is every address, with no list of domain IDs to send.
  let domainIds = isOwner(auth) ? undefined : await adminDomainIds(c.env, auth);
  const domainFilter = c.req.query("domain");
  if (domainFilter) {
    const d = await getDomain(c.env.db, domainFilter);
    domainIds = d && (!domainIds || domainIds.includes(d.id)) ? [d.id] : [];
  }
  const items = await listAddresses(c.env.db, { domainIds, mailboxId: c.req.query("mailbox") || undefined });
  return c.json({ items, next_cursor: null });
});

addressRoutes.post("/addresses", async (c) => {
  const auth = c.get("auth");
  const body = await readJson<CreateAddressRequest>(c);
  const { local, domain } = await newAddress(c.env, auth, body.address);
  const mailboxIds = [...new Set(stringArray(body.mailbox_ids, "mailbox_ids"))];
  if (mailboxIds.length === 0) throw badRequest("mailbox_ids must name at least one mailbox.");
  await checkTargets(c.env, auth, mailboxIds);
  const ruleId = await c.env.domains.addRoute(domain, `${local}@${domain.name}`);
  const id = randomId("adr");
  await insertAddress(
    c.env.db,
    { id, local_part: local, domain_id: domain.id, routing_rule_id: ruleId, created_at: Date.now() },
    mailboxIds,
  );
  const row = (await getAddress(c.env.db, id))!;
  return c.json(toAddress(row, mailboxIds), 201);
});

addressRoutes.patch("/addresses/:address", async (c) => {
  const auth = c.get("auth");
  const row = await managedAddress(c);
  const body = await readJson<UpdateAddressRequest>(c);
  const mailboxIds = [...new Set(stringArray(body.mailbox_ids, "mailbox_ids"))];
  if (mailboxIds.length === 0) throw badRequest("mailbox_ids must name at least one mailbox.");
  await checkTargets(c.env, auth, mailboxIds);
  await setAddressTargets(c.env.db, row.id, mailboxIds);
  return c.json(toAddress(row, (await addressTargets(c.env.db, [row.id])).get(row.id) ?? []));
});

addressRoutes.delete("/addresses/:address", async (c) => {
  const row = await managedAddress(c);
  const domain = await getDomain(c.env.db, row.domain_id);
  if (domain && row.routing_rule_id) await c.env.domains.removeRoute(domain, row.routing_rule_id);
  await deleteAddress(c.env.db, row.id);
  return c.body(null, 204);
});
