// /v1/me, /v1/sessions (app password login for the proxy) and /v1/setup.

import { Hono } from "hono";
import type { Me, SessionRequest, SessionResponse, SetupStatus } from "@flaremail/api";
import {
  adminDomainIds,
  credentialPermissions,
  isOwner,
  openableMailboxIds,
  requireOwner,
  requireUser,
} from "../../auth/context";
import { issueProxyToken } from "../../auth/tokens";
import { normalizeTeamDomain } from "../../auth/access";
import {
  allDomainNames,
  findAppPasswordByHash,
  isThrottled,
  listMailboxes,
  recordFailure,
  resolveRecipient,
  toUsers,
} from "../../directory/directory";
import { accountId } from "../../cloudflare/api";
import { normalizeAddress } from "../../lib/address";
import { normalizeAppPassword, sha256Hex } from "../../lib/crypto";
import { ApiError, unauthorized } from "../../lib/errors";
import { readJson, requireString, type HonoEnv } from "../util";

const LOGIN_WINDOW = 15 * 60 * 1000;

export const accountRoutes = new Hono<HonoEnv>();

accountRoutes.get("/me", async (c) => {
  const auth = c.get("auth");
  if (auth.kind === "access") requireUser(auth);
  const ids = await openableMailboxIds(c.env, auth);
  const admin = await adminDomainIds(c.env, auth);
  const me: Me = {
    credential: auth.kind,
    user: auth.kind === "access" ? (await toUsers(c.env.DB, [auth.user!], await allDomainNames(c.env.DB)))[0]! : null,
    mailboxes: await listMailboxes(c.env.DB, ids),
    can_admin: isOwner(auth) || admin.length > 0,
    is_owner: isOwner(auth),
    admin_domain_ids: admin,
    permissions: credentialPermissions(auth),
  };
  return c.json(me);
});

accountRoutes.post("/sessions", async (c) => {
  const body = await readJson<SessionRequest>(c);
  const address = normalizeAddress(requireString(body.address, "address", 320));
  const password = normalizeAppPassword(requireString(body.password, "password", 200));
  // Failures are counted per address and client IP together, so a device
  // retrying a stale password does not lock out the user's other devices.
  // App passwords are random (about 79 bits), so the per-address cap only
  // has to stop sustained guessing spread over many IPs.
  const connectingIp = c.req.header("CF-Connecting-IP") ?? "unknown";
  const clientIp = (body.client_ip ?? connectingIp).slice(0, 64);
  const addrKey = address ?? body.address.toLowerCase().slice(0, 320);
  const keys: [string, number][] = [
    [`login:addr-ip:${addrKey}:${clientIp}`, 10],
    [`login:ip:${clientIp}`, 30],
    [`login:addr:${addrKey}`, 100],
    [`login:conn:${connectingIp}`, 1000],
  ];
  if (await isThrottled(c.env.DB, keys, LOGIN_WINDOW)) {
    throw new ApiError(429, "rate_limited", "Too many failed logins. Try again later.");
  }

  const fail = async () => {
    await recordFailure(
      c.env.DB,
      keys.map(([k]) => k),
      LOGIN_WINDOW,
    );
    return unauthorized("Invalid address or app password.");
  };
  if (!address) throw await fail();
  const row = await findAppPasswordByHash(c.env.DB, await sha256Hex(password));
  if (!row) throw await fail();
  const [local, domain] = [address.slice(0, address.lastIndexOf("@")), address.slice(address.lastIndexOf("@") + 1)];
  const recipient = await resolveRecipient(c.env.DB, local, domain);
  // The login address must be an address of the app password's mailbox (not a catch-all).
  const mailbox = recipient?.address ? recipient.mailboxes.find((m) => m.id === row.mailbox_id) : undefined;
  if (!mailbox || mailbox.status !== "active") throw await fail();

  if (!row.last_used_at || Date.now() - row.last_used_at > 5 * 60 * 1000) {
    await c.env.DB.prepare("UPDATE app_passwords SET last_used_at = ? WHERE id = ?").bind(Date.now(), row.id).run();
  }
  const { token, expires_at } = await issueProxyToken(c.env.DB, { m: mailbox.id, p: row.id, u: row.user_id });
  const res: SessionResponse = {
    token,
    expires_at,
    mailbox: (await listMailboxes(c.env.DB, [mailbox.id]))[0]!,
    address,
  };
  return c.json(res);
});

accountRoutes.get("/setup", async (c) => {
  requireOwner(c.get("auth"));
  const env = c.env;
  const count = async (table: string) =>
    (await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<{ n: number }>())?.n ?? 0;
  let account: string | null = null;
  try {
    account = await accountId(env);
  } catch {
    account = null;
  }
  const status: SetupStatus = {
    web_hostname: env.WEB_HOSTNAME || null,
    access: {
      team_domain: env.ACCESS_TEAM_DOMAIN ? normalizeTeamDomain(env.ACCESS_TEAM_DOMAIN) : null,
      audience_set: Boolean(env.ACCESS_AUD),
    },
    owner_email: env.OWNER_EMAIL || null,
    cloudflare_api: { token_set: Boolean(env.CF_API_TOKEN), account_id: account },
    raw_send_mode: env.CF_API_TOKEN && account ? "rest" : "binding",
    domain_count: await count("domains"),
    mailbox_count: await count("mailboxes"),
    user_count: await count("users"),
  };
  return c.json(status);
});
