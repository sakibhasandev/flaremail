// Who is calling and what they may open. Every request resolves to one
// credential, then to the mailbox IDs that credential may open.

import type { Permission } from "@flaremail/api";
import type { Platform } from "../platform";
import { getConfig, saveSettings, SETTING } from "../config";
import { eq } from "drizzle-orm";
import {
  allDomainIds,
  allMailboxIds,
  domainIdsOfMailbox,
  findApiKeyByHash,
  getMailbox,
  getUserByEmail,
  mailboxIdsOnDomains,
  proxyTokenMailbox,
  userAdminDomainIds,
  userMailboxIds,
  withinDomains,
  type ApiKeyRow,
  type MailboxRow,
  type UserRow,
} from "../directory/directory";
import { apiKeys, users } from "../directory/schema";
import { randomId, sha256Hex } from "../lib/crypto";
import { forbidden, notFound, unauthorized } from "../lib/errors";
import { verifyProxyToken } from "./tokens";

export type AuthContext =
  | { kind: "access"; email: string; user: UserRow | null }
  | { kind: "api_key"; key: ApiKeyRow; permissions: Set<Permission> }
  // A proxy token's signature is checked here; that its app password still opens the mailbox
  // is checked where it opens one (requireMailbox, openableMailboxIds), in the same query that
  // reads the mailbox.
  | { kind: "proxy"; mailboxId: string; appPasswordId: string; userId: string }
  // The browser setting up a new deployment (see http/routes/onboarding.ts). It administers
  // domains, mailboxes and people like the owner, and opens no mail.
  | { kind: "setup" };

/** What a mailbox operation needs: `write` covers flags, moves, deletes, folders and imports. */
export type MailboxNeed = "read" | "send" | "write";

export const API_KEY_PREFIX = "fmk_";

/** Resolves an Access identity to a flaremail user, creating the owner at the owner's first sign-in. */
export async function accessAuth(env: Platform, email: string): Promise<AuthContext> {
  let user = await getUserByEmail(env.db, email);
  const config = await getConfig(env);
  // A deployment set up by hand, without onboarding: OWNER_EMAIL becomes the owner at first sign-in.
  if (!user && config.ownerEmail && email === config.ownerEmail) {
    const hasOwner = await env.db.select({ id: users.id }).from(users).where(eq(users.role, "owner")).limit(1).get();
    if (!hasOwner) {
      const now = Date.now();
      await env.db
        .insert(users)
        .values({ id: randomId("usr"), email, role: "owner", created_at: now, last_sign_in_at: now })
        .onConflictDoNothing();
      user = await getUserByEmail(env.db, email);
    }
  }
  // The owner got here through Access, so the deployment works: setup, if it ever ran, is over,
  // and the workers.dev address must no longer offer it.
  if (user?.role === "owner" && !config.setupComplete) {
    await saveSettings(env, { [SETTING.setupCompletedAt]: String(Date.now()) });
  }
  if (user && (!user.last_sign_in_at || Date.now() - user.last_sign_in_at > 60 * 60 * 1000)) {
    await env.db.update(users).set({ last_sign_in_at: Date.now() }).where(eq(users.id, user.id));
  }
  return { kind: "access", email, user };
}

/** Resolves a bearer token on the API hostname: an API key or a proxy token. */
export async function bearerAuth(env: Platform, header: string | null): Promise<AuthContext> {
  const m = /^Bearer\s+(\S+)$/i.exec(header ?? "");
  if (!m) throw unauthorized("Send an API key or proxy token as `Authorization: Bearer …`.");
  const token = m[1]!;
  if (token.startsWith(API_KEY_PREFIX)) {
    const found = await findApiKeyByHash(env.db, await sha256Hex(token));
    if (!found) throw unauthorized("Unknown API key.");
    // A key acts for the person who made it, so it stops working when they lose what it gives.
    if (!found.usable) throw unauthorized("This API key no longer works: the person who made it no longer has the access it gives.");
    const key = found.key;
    if (!key.last_used_at || Date.now() - key.last_used_at > 60 * 60 * 1000) {
      await env.db.update(apiKeys).set({ last_used_at: Date.now() }).where(eq(apiKeys.id, key.id));
    }
    return { kind: "api_key", key, permissions: new Set(key.permissions) };
  }
  const claims = await verifyProxyToken(env.db, token);
  if (!claims) throw unauthorized("Invalid or expired token.");
  return { kind: "proxy", mailboxId: claims.m, appPasswordId: claims.p, userId: claims.u };
}

export function requireUser(auth: AuthContext): UserRow {
  if (auth.kind !== "access") throw forbidden("Only people signed in to the web inbox can do this.");
  if (!auth.user) throw forbidden(`${auth.email} is not a flaremail user. Ask the owner to add you.`);
  return auth.user;
}

export function isOwner(auth: AuthContext): boolean {
  if (auth.kind === "setup") return true;
  if (auth.kind === "access") return auth.user?.role === "owner";
  if (auth.kind === "api_key") return auth.key.scope_type === "deployment" && auth.permissions.has("manage");
  return false;
}

export function requireOwner(auth: AuthContext): void {
  if (!isOwner(auth)) throw forbidden("Only the owner can do this.");
}

/** Domains this credential administers. */
export async function adminDomainIds(env: Platform, auth: AuthContext): Promise<string[]> {
  if (isOwner(auth)) {
    return allDomainIds(env.db);
  }
  if (auth.kind === "access" && auth.user?.role === "domain_admin") return userAdminDomainIds(env.db, auth.user.id);
  if (auth.kind === "api_key" && auth.permissions.has("manage") && auth.key.scope_type === "domain" && auth.key.scope_id) {
    return [auth.key.scope_id];
  }
  return [];
}

export async function requireDomainAdmin(env: Platform, auth: AuthContext, domainId: string): Promise<void> {
  if (!(await adminDomainIds(env, auth)).includes(domainId)) {
    throw forbidden("You do not administer this domain.");
  }
}

/**
 * Whether the credential may change a mailbox's settings, addresses or users (not its mail). A
 * domain administrator manages a mailbox only when every address it has is on a domain they
 * administer: one alias on their domain does not hand them someone else's mailbox.
 */
export async function canManageMailbox(env: Platform, auth: AuthContext, mailboxId: string): Promise<boolean> {
  if (isOwner(auth)) return true;
  const admin = await adminDomainIds(env, auth);
  if (admin.length === 0) return false;
  return withinDomains(await domainIdsOfMailbox(env.db, mailboxId), admin);
}

/** The IDs of the mailboxes whose mail this credential can open. */
export async function openableMailboxIds(env: Platform, auth: AuthContext): Promise<string[]> {
  switch (auth.kind) {
    case "access":
      return auth.user ? userMailboxIds(env.db, auth.user.id) : [];
    case "proxy":
      return (await proxyTokenMailbox(env.db, auth)) ? [auth.mailboxId] : [];
    case "setup":
      return [];
    case "api_key":
      if (auth.key.scope_type === "deployment") return allMailboxIds(env.db);
      if (auth.key.scope_type === "domain") return mailboxIdsOnDomains(env.db, auth.key.scope_id ? [auth.key.scope_id] : []);
      return auth.key.scope_id ? [auth.key.scope_id] : [];
  }
}

export function credentialPermissions(auth: AuthContext): Permission[] {
  if (auth.kind === "api_key") return [...auth.permissions];
  if (auth.kind === "setup") return ["manage"];
  return ["read", "send", "manage"];
}

/** Whether the credential may read mail. Every credential but an API key without `read` may. */
export function readsMail(auth: AuthContext): boolean {
  return auth.kind !== "api_key" || auth.permissions.has("read");
}

/** The API key permission each mailbox operation needs. */
const NEED_PERMISSION: Record<MailboxNeed, Permission> = { read: "read", send: "send", write: "manage" };

/** Whether a credential's scope covers a mailbox. A person must already be known to be a flaremail user (requireUser). */
async function scopeCovers(env: Platform, auth: Exclude<AuthContext, { kind: "setup" }>, mailboxId: string): Promise<boolean> {
  switch (auth.kind) {
    case "proxy":
      return auth.mailboxId === mailboxId;
    case "access":
      return (await userMailboxIds(env.db, auth.user!.id)).includes(mailboxId);
    case "api_key":
      if (auth.key.scope_type === "mailbox") return auth.key.scope_id === mailboxId;
      if (auth.key.scope_type === "deployment") return true;
      // A domain-wide key opens the mailboxes that are wholly on its domain, as its domain's administrator manages them.
      return withinDomains(await domainIdsOfMailbox(env.db, mailboxId), [auth.key.scope_id ?? ""]);
  }
}

/** The mailbox a credential's scope covers. A proxy token reads it in the query that checks its app password. */
async function readMailbox(env: Platform, auth: AuthContext, mailboxId: string): Promise<MailboxRow> {
  if (auth.kind === "proxy") {
    const mailbox = await proxyTokenMailbox(env.db, auth);
    // The app password was deleted, or its user can no longer open the mailbox. The proxy
    // logs in again on a 401, and that login fails too.
    if (!mailbox) throw unauthorized("This app password no longer opens this mailbox.");
    return mailbox;
  }
  const mailbox = await getMailbox(env.db, mailboxId);
  if (!mailbox) throw notFound("Mailbox");
  return mailbox;
}

/** Checks that the credential may do `need` on a mailbox, and returns the mailbox. */
export async function requireMailbox(
  env: Platform,
  auth: AuthContext,
  mailboxId: string,
  need: MailboxNeed,
): Promise<MailboxRow> {
  if (auth.kind === "api_key") {
    const perm = NEED_PERMISSION[need];
    if (!auth.permissions.has(perm)) throw forbidden(`This API key lacks the ${perm} permission.`);
  }
  if (auth.kind === "setup") throw forbidden("Mail opens in the web inbox once setup is finished.");
  if (auth.kind === "access") requireUser(auth);
  // Do not reveal whether a mailbox exists to a credential that cannot open it.
  if (!(await scopeCovers(env, auth, mailboxId))) throw notFound("Mailbox");
  const mailbox = await readMailbox(env, auth, mailboxId);
  if (need === "send" && mailbox.status !== "active") throw forbidden("This mailbox is disabled.");
  return mailbox;
}
