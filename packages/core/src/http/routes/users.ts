// The people who can sign in, and their roles.

import { Hono } from "hono";
import { eq } from "drizzle-orm";
import type { CreateUserRequest, Role, UpdateUserRequest } from "@flaremail/api";
import type { Platform } from "../../platform";
import { requireOwner } from "../../auth/context";
import {
  allDomainNames,
  getDomain,
  getMailbox,
  getUser,
  getUserByEmail,
  listUserRows,
  ownerCount,
  setUserAccess,
  userMailboxIds,
  toUsers,
  type UserRow,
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

/** Refuses to leave the deployment without an owner. */
async function keepAnOwner(env: Platform): Promise<void> {
  if ((await ownerCount(env.db)) <= 1) throw conflict("A deployment needs at least one owner.");
}

/** Changes a user's role, keeping at least one owner. */
async function changeRole(env: Platform, row: UserRow, role: Role): Promise<void> {
  if (!ROLES.includes(role)) throw badRequest("role must be owner, domain_admin or member.");
  if (row.role === "owner" && role !== "owner") await keepAnOwner(env);
  await env.db.update(users).set({ role }).where(eq(users.id, row.id));
}

async function checkAccessLists(env: Platform, mailboxIds: string[], domainIds: string[]): Promise<void> {
  for (const m of mailboxIds) if (!(await getMailbox(env.db, m))) throw badRequest(`Mailbox ${m} does not exist.`);
  for (const d of domainIds) if (!(await getDomain(env.db, d))) throw badRequest(`Domain ${d} does not exist.`);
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
  if (!ROLES.includes(body.role)) throw badRequest("role must be owner, domain_admin or member.");
  if (await getUserByEmail(c.env.db, email)) throw conflict(`${email} is already a user.`);
  const mailboxIds = stringArray(body.mailbox_ids, "mailbox_ids");
  const domainIds = stringArray(body.domain_ids, "domain_ids");
  await checkAccessLists(c.env, mailboxIds, domainIds);
  const id = randomId("usr");
  await c.env.db.insert(users).values({ id, email, role: body.role, created_at: Date.now() });
  await setUserAccess(c.env.db, id, mailboxIds, body.role === "domain_admin" ? domainIds : []);
  await c.env.signIn.peopleChanged();
  return c.json(await userResponse(c.env, id), 201);
});

userRoutes.patch("/users/:user", async (c) => {
  requireOwner(c.get("auth"));
  const id = c.req.param("user");
  const row = await getUser(c.env.db, id);
  if (!row) throw notFound("User");
  const body = await readJson<UpdateUserRequest>(c);
  const mailboxIds = body.mailbox_ids === undefined ? undefined : stringArray(body.mailbox_ids, "mailbox_ids");
  const domainIds = body.domain_ids === undefined ? undefined : stringArray(body.domain_ids, "domain_ids");
  // Checked before the role changes, so a request that is refused changes nothing.
  await checkAccessLists(c.env, mailboxIds ?? [], domainIds ?? []);
  if (body.role !== undefined) await changeRole(c.env, row, body.role);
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
  if (row.role === "owner") await keepAnOwner(c.env);
  const opened = await userMailboxIds(c.env.db, id);
  await c.env.db.delete(users).where(eq(users.id, id));
  await forgetConversations(c.env, opened, [id]);
  await c.env.signIn.peopleChanged();
  return c.body(null, 204);
});
