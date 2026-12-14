// /v1/me, /v1/sessions (app password login for the proxy), /v1/setup and /v1/defaults.

import { Hono } from "hono";
import { eq } from "drizzle-orm";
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
  firstOwner,
  isThrottled,
  listMailboxes,
  recordFailure,
  resolveRecipient,
  toUsers,
} from "../../directory/directory";
import { db } from "../../directory/db";
import { appPasswords, domains, mailboxes, users } from "../../directory/schema";
import { accountId } from "../../cloudflare/api";
import { checkVectorize } from "../../cloudflare/vectorize";
import { clientBlock, isProxyServer } from "../../cloudflare/proxy";
import { apiOrigin } from "../../cloudflare/proxy";
import { normalizeAddress } from "../../lib/address";
import { normalizeAppPassword, sha256Hex } from "../../lib/crypto";
import { ApiError, badRequest, unauthorized } from "../../lib/errors";
import { readAiChange, readJson, requireString, type HonoEnv } from "../util";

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
    user: auth.kind === "access" ? (await toUsers(db(c.env), [auth.user!], await allDomainNames(db(c.env))))[0]! : null,
    mailboxes: await listMailboxes(db(c.env), ids),
    can_admin: isOwner(auth) || admin.length > 0,
    is_owner: isOwner(auth),
    admin_domain_ids: admin,
    permissions: credentialPermissions(auth),
    defaults: config.defaults,
    mail_server: config.proxyHostname,
    api_url: await apiOrigin(c.env, c.req.url, c.get("web")),
  };
  return c.json(me);
});

accountRoutes.post("/sessions", async (c) => {
  const body = await readJson<SessionRequest>(c);
  const address = normalizeAddress(requireString(body.address, "address", 320));
  const password = normalizeAppPassword(requireString(body.password, "password", 200));
  if (body.client_ip != null && typeof body.client_ip !== "string") throw badRequest("client_ip must be a string.");
  // Failures are counted per address and client together, so a device
  // retrying a stale password does not lock out the user's other devices.
  // App passwords are random (about 79 bits), so the per-address cap only
  // has to stop sustained guessing spread over many clients.
  const config = await getConfig(c.env);
  const connectingIp = c.req.header("CF-Connecting-IP") ?? "unknown";
  const claimed = body.client_ip ? clientBlock(body.client_ip) : null;
  const addrKey = address ?? body.address.toLowerCase().slice(0, 320);
  const perClient = (client: string): [string, number][] => [
    [`login:addr-ip:${addrKey}:${client}`, 10],
    [`login:ip:${client}`, 30],
  ];
  const keys: [string, number][] = [[`login:addr:${addrKey}`, 100]];
  if (!claimed) {
    keys.push(...perClient(clientBlock(connectingIp)));
  } else if (isProxyServer(config, connectingIp)) {
    // The proxy passes on its mail app's address. Each app counts on its own, with nothing
    // against the proxy as a whole, which would let one app's failures lock out every other.
    keys.push(...perClient(claimed));
  } else {
    // A sender that passes on a client's address but is not known as the proxy: most likely the
    // proxy reaching the API from an address not entered for it, such as its IPv6 address. The
    // address it names counts only within its own share, so it can never land a failure on
    // anyone else's count; and the sender as a whole gets the room a proxy for many apps needs.
    const sender = clientBlock(connectingIp);
    keys.push(...perClient(`${sender}>${claimed}`), [`login:conn:${sender}`, 1000]);
  }
  const d = db(c.env);
  if (await isThrottled(d, keys, LOGIN_WINDOW)) {
    throw new ApiError(429, "rate_limited", "Too many failed logins. Try again later.");
  }
  const fail = async () => {
    await recordFailure(
      d,
      keys.map(([k]) => k),
      LOGIN_WINDOW,
    );
    return unauthorized("Invalid address or app password.");
  };
  if (!address) throw await fail();
  // Only an app password whose user can still open its mailbox.
  const row = await findAppPasswordByHash(d, await sha256Hex(password));
  if (!row) throw await fail();
  const [local, domain] = [address.slice(0, address.lastIndexOf("@")), address.slice(address.lastIndexOf("@") + 1)];
  const recipient = await resolveRecipient(d, local, domain);
  // The login address must be an address of the app password's mailbox (not a catch-all).
  const mailbox = recipient?.address ? recipient.mailboxes.find((m) => m.id === row.mailbox_id) : undefined;
  if (!mailbox || mailbox.status !== "active") throw await fail();

  if (!row.last_used_at || Date.now() - row.last_used_at > 5 * 60 * 1000) {
    await db(c.env).update(appPasswords).set({ last_used_at: Date.now() }).where(eq(appPasswords.id, row.id));
  }
  const { token, expires_at } = await issueProxyToken(db(c.env), { m: mailbox.id, p: row.id, u: row.user_id });
  const res: SessionResponse = {
    token,
    expires_at,
    mailbox: (await listMailboxes(db(c.env), [mailbox.id]))[0]!,
    address,
  };
  return c.json(res);
});

accountRoutes.get("/setup", async (c) => {
  requireOwner(c.get("auth"));
  const env = c.env;
  const config = await getConfig(env);
  const d = db(env);
  let account: string | null = null;
  try {
    account = await accountId(env);
  } catch {
    account = null;
  }
  const owner = await firstOwner(d);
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
    domain_count: await d.$count(domains),
    mailbox_count: await d.$count(mailboxes),
    user_count: await d.$count(users),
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
  if (body.mailbox_ai !== undefined) {
    const before = next.mailbox_ai.semantic_search;
    next.mailbox_ai = { ...next.mailbox_ai, ...readAiChange(body.mailbox_ai, "mailbox_ai") };
    // Each new mailbox would make a Vectorize index: say now if the API token may not.
    if (next.mailbox_ai.semantic_search && !before) await checkVectorize(c.env);
  }
  await saveSettings(c.env, { [SETTING.defaults]: JSON.stringify(next) });
  return c.json(next);
});
