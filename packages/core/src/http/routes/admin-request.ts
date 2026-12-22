// What the admin endpoints check and read alike.

import type { Platform } from "../../platform";
import { canManageMailbox, isOwner, requireDomainAdmin, type AuthContext } from "../../auth/context";
import { findAddress, getDomain, getMailbox, type DomainRow } from "../../directory/directory";
import { splitAddress } from "../../lib/address";
import { badRequest, conflict, forbidden, notFound } from "../../lib/errors";
import { requireString } from "../util";

export async function domainOr404(env: Platform, idOrName: string): Promise<DomainRow> {
  const domain = await getDomain(env.db, idOrName);
  if (!domain) throw notFound("Domain");
  return domain;
}

/** A requested new address, on a domain the signed-in person administers, that no one has yet. */
export async function newAddress(env: Platform, auth: AuthContext, value: unknown): Promise<{ local: string; domain: DomainRow }> {
  const parts = splitAddress(requireString(value, "address", 320));
  if (!parts) throw badRequest("Invalid address.");
  validLocalPart(parts.local);
  const domain = await getDomain(env.db, parts.domain);
  if (!domain) throw badRequest(`${parts.domain} is not a flaremail domain. Add it first.`);
  await requireDomainAdmin(env, auth, domain.id);
  if (await findAddress(env.db, parts.local, parts.domain)) throw conflict(`${parts.local}@${parts.domain} already exists.`);
  return { local: parts.local, domain };
}

/** Domain admins may point addresses only at mailboxes they already manage, so they cannot take over others. */
export async function checkTargets(env: Platform, auth: AuthContext, mailboxIds: string[]): Promise<void> {
  for (const id of mailboxIds) {
    if (!(await getMailbox(env.db, id))) throw badRequest(`Mailbox ${id} does not exist.`);
    if (!isOwner(auth) && !(await canManageMailbox(env, auth, id))) {
      throw forbidden(`You do not manage mailbox ${id}.`);
    }
  }
}

function validLocalPart(local: string): void {
  if (local.includes("+")) throw badRequest("Addresses cannot contain +: it separates a tag that is ignored on delivery.");
}
