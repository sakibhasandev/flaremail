// /v1/me, /v1/sessions (app password login for the proxy), /v1/setup and /v1/defaults.

import { Hono } from "hono";
import {
  CATEGORIES,
  type Category,
  type DeploymentDefaults,
  type Me,
  type SessionRequest,
  type SessionResponse,
  type SetupStatus,
} from "@flaremail/api";
import {
  adminDomainIds,
  credentialPermissions,
  isOwner,
  openableMailboxIds,
  requireOwner,
  requireUser,
} from "../../auth/context";
import { issueProxyToken } from "../../auth/tokens";
import { getConfig, saveSettings, SETTING } from "../../config";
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
import { ApiError, badRequest, unauthorized } from "../../lib/errors";
import { readJson, requireString, type HonoEnv } from "../util";

const LOGIN_WINDOW = 15 * 60 * 1000;

export const accountRoutes = new Hono<HonoEnv>();

accountRoutes.get("/me", async (c) => {
  const auth = c.get("auth");
  if (auth.kind === "access") requireUser(auth);
  const ids = await openableMailboxIds(c.env, auth);
  const admin = await adminDomainIds(c.env, auth);
  const config = await getConfig(c.env);
  const me: Me = {
    credential: auth.kind,
    user: auth.kind === "access" ? (await toUsers(c.env.DB, [auth.user!], await allDomainNames(c.env.DB)))[0]! : null,
    mailboxes: await listMailboxes(c.env.DB, ids),
    can_admin: isOwner(auth) || admin.length > 0,
    is_owner: isOwner(auth),
    admin_domain_ids: admin,
    permissions: credentialPermissions(auth),
    defaults: config.defaults,
    mail_server: config.proxyHostname,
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
  const config = await getConfig(env);
  const count = async (table: string) =>
    (await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<{ n: number }>())?.n ?? 0;
  let account: string | null = null;
  try {
    account = await accountId(env);
  } catch {
    account = null;
  }
  const owner = await env.DB.prepare("SELECT email FROM users WHERE role = 'owner' ORDER BY created_at LIMIT 1").first<{
    email: string;
  }>();
  const status: SetupStatus = {
    web_hostname: config.webHostname,
    access: {
      team_domain: config.accessTeamDomain,
      audience_set: Boolean(config.accessAud),
      managed_policy: Boolean(config.accessPolicyId),
    },
    owner_email: owner?.email ?? config.ownerEmail,
    cloudflare_api: { token_set: Boolean(config.apiToken), account_id: account },
    raw_send_mode: config.apiToken && account ? "rest" : "binding",
    mail_server: config.proxyHostname,
    domain_count: await count("domains"),
    mailbox_count: await count("mailboxes"),
    user_count: await count("users"),
  };
  return c.json(status);
});

// ---------------------------------------------------------------- deployment defaults

accountRoutes.get("/defaults", async (c) => c.json((await getConfig(c.env)).defaults));

const oneOf = <T extends string>(value: unknown, allowed: readonly T[], name: string): T => {
  if (!allowed.includes(value as T)) throw badRequest(`${name} must be one of: ${allowed.join(", ")}.`);
  return value as T;
};

/** Changes some of the defaults; the rest keep their values. */
accountRoutes.put("/defaults", async (c) => {
  requireOwner(c.get("auth"));
  const body = await readJson<Partial<DeploymentDefaults>>(c);
  const next: DeploymentDefaults = { ...(await getConfig(c.env)).defaults };
  if (body.theme !== undefined) next.theme = oneOf(body.theme, ["light", "dark"] as const, "theme");
  if (body.background !== undefined) {
    if (body.background !== null && (typeof body.background !== "string" || !/^[a-z0-9-]{1,40}$/.test(body.background))) {
      throw badRequest("background must be a background's ID or null.");
    }
    next.background = body.background;
  }
  if (body.density !== undefined) next.density = oneOf(body.density, ["default", "comfortable", "compact"] as const, "density");
  if (body.reading_pane !== undefined) {
    next.reading_pane = oneOf(body.reading_pane, ["none", "vertical", "horizontal"] as const, "reading_pane");
  }
  if (body.inbox_type !== undefined) next.inbox_type = oneOf(body.inbox_type, ["default", "unread", "starred"] as const, "inbox_type");
  if (body.inbox_tabs !== undefined) {
    if (!Array.isArray(body.inbox_tabs)) throw badRequest("inbox_tabs must be a list of categories.");
    const tabs: Category[] = ["promotions", "social", "updates", "forums"];
    next.inbox_tabs = [...new Set(body.inbox_tabs.map((t) => oneOf(t, tabs, "inbox_tabs")))].filter((t) => CATEGORIES.includes(t));
  }
  if (body.show_images !== undefined) {
    if (typeof body.show_images !== "boolean") throw badRequest("show_images must be true or false.");
    next.show_images = body.show_images;
  }
  if (body.mailbox_quota_bytes !== undefined) {
    const q = body.mailbox_quota_bytes;
    if (q !== null && (typeof q !== "number" || !Number.isSafeInteger(q) || q <= 0)) {
      throw badRequest("mailbox_quota_bytes must be a positive whole number of bytes, or null.");
    }
    next.mailbox_quota_bytes = q;
  }
  if (body.mailbox_daily_send_limit !== undefined) {
    const n = body.mailbox_daily_send_limit;
    if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 1 || n > 100_000) {
      throw badRequest("mailbox_daily_send_limit must be a whole number from 1 to 100000.");
    }
    next.mailbox_daily_send_limit = n;
  }
  await saveSettings(c.env, { [SETTING.defaults]: JSON.stringify(next) });
  return c.json(next);
});
