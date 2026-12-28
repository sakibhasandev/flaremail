// The people who can sign in, and their roles.

import { Hono } from "hono";
import { eq } from "drizzle-orm";
import type { CreateUserRequest, Role, UpdateUserRequest } from "@flaremail/api";
import type { Platform } from "../../platform";
import { requireOwner } from "../../auth/context";
import {
  allDomainNames,
  deleteUser,
  getDomain,
  getMailbox,
  getUser,
  getUserByEmail,
  listUserRows,
  setUserAccess,
  setUserRole,
  userMailboxIds,
  toUsers,
} from "../../directory/directory";
import { users } from "../../directory/schema";
import { splitAddress } from "../../lib/address";
import { randomId } from "../../lib/crypto";
import { badRequest, conflict, notFound } from "../../lib/errors";
import { readJson, requireString, stringArray, type HonoEnv } from "../util";
import { forgetConversations } from "./mailboxes";

export const userRoutes = new Hono<HonoEnv>();

const ROLES: Role[] = ["owner", "domain_admin", "member"];

async function userResponse(env: Platform, id: string) {
  const row = await getUser(env.db, id);
  if (!row) throw notFound("User");
  return (await toUsers(env.db, [row], await allDomainNames(env.db)))[0]!;
}

const needsAnOwner = () => conflict("A deployment needs at least one owner.");

function checkRole(role: unknown): Role {
  if (!ROLES.includes(role as Role)) throw badRequest("role must be owner, domain_admin or member.");
  return role as Role;
}

/**
 * Checks the mailboxes and domains a person is to get, and returns the domains' IDs: a domain
 * may be given by name, as a key's or a webhook's may, and its ID is what is stored.
 */
async function checkAccessLists(env: Platform, mailboxIds: string[], domains: string[]): Promise<string[]> {
  for (const m of mailboxIds) if (!(await getMailbox(env.db, m))) throw badRequest(`Mailbox ${m} does not exist.`);
  const domainIds: string[] = [];
  for (const d of domains) {
    const domain = await getDomain(env.db, d);
    if (!domain) throw badRequest(`Domain ${d} does not exist.`);
    domainIds.push(domain.id);
  }
  return domainIds;
}

userRoutes.get("/users", async (c) => {
  requireOwner(c.get("auth"));
  const items = await toUsers(c.env.db, await listUserRows(c.env.db), await allDomainNames(c.env.db));
  return c.json({ items, next_cursor: null });
});

userRoutes.post("/users", async (c) => {
  requireOwner(c.get("auth"));
  const body = await readJson<CreateUserRequest>(c);
  const email = requireString(body.email, "email", 320).toLowerCase();
  if (!splitAddress(email)) throw badRequest("Invalid email address.");
  const role = checkRole(body.role);
  if (await getUserByEmail(c.env.db, email)) throw conflict(`${email} is already a user.`);
  const mailboxIds = stringArray(body.mailbox_ids, "mailbox_ids");
  const domainIds = await checkAccessLists(c.env, mailboxIds, stringArray(body.domain_ids, "domain_ids"));
  const id = randomId("usr");
  await c.env.db.insert(users).values({ id, email, role, created_at: Date.now() });
  try {
    await setUserAccess(c.env.db, id, mailboxIds, role === "domain_admin" ? domainIds : []);
  } catch (err) {
    // A person without the access asked for is not left behind, where a retry would find them
    // "already a user": a mailbox or domain deleted since it was checked, for one.
    await c.env.db.delete(users).where(eq(users.id, id));
    throw err;
  }
  await c.env.signIn.peopleChanged();
  return c.json(await userResponse(c.env, id), 201);
});

userRoutes.patch("/users/:user", async (c) => {
  requireOwner(c.get("auth"));
  const id = c.req.param("user");
  const row = await getUser(c.env.db, id);
  if (!row) throw notFound("User");
  const body = await readJson<UpdateUserRequest>(c);
  const role = body.role === undefined ? row.role : checkRole(body.role);
  const mailboxIds = body.mailbox_ids === undefined ? undefined : stringArray(body.mailbox_ids, "mailbox_ids");
  // Checked before the role changes, so a request that is refused changes nothing.
  const given = await checkAccessLists(c.env, mailboxIds ?? [], stringArray(body.domain_ids, "domain_ids"));
  // Only a domain administrator has domains. Someone who stops being one loses them, so that
  // making them one again later starts with the domains given then, not the old ones.
  const domainIds = role !== "domain_admin" ? [] : body.domain_ids === undefined ? undefined : given;
  // One statement that keeps at least one owner, however many such changes arrive at once.
  if (role !== row.role && !(await setUserRole(c.env.db, id, role))) throw needsAnOwner();
  const before = mailboxIds === undefined ? [] : await userMailboxIds(c.env.db, id);
  await setUserAccess(c.env.db, id, mailboxIds, domainIds);
  if (mailboxIds !== undefined) await forgetConversations(c.env, before.filter((m) => !mailboxIds.includes(m)), [id]);
  return c.json(await userResponse(c.env, id));
});

userRoutes.delete("/users/:user", async (c) => {
  const auth = c.get("auth");
  requireOwner(auth);
  const id = c.req.param("user");
  const row = await getUser(c.env.db, id);
  if (!row) throw notFound("User");
  if (auth.kind === "access" && auth.user?.id === id) throw conflict("You cannot remove yourself.");
  const opened = await userMailboxIds(c.env.db, id);
  if (!(await deleteUser(c.env.db, id))) throw needsAnOwner();
  await forgetConversations(c.env, opened, [id]);
  await c.env.signIn.peopleChanged();
  return c.body(null, 204);
});
