// App passwords, API keys and webhooks.

import { Hono } from "hono";
import type {
  CreateApiKeyRequest,
  CreateApiKeyResponse,
  CreateAppPasswordRequest,
  CreateAppPasswordResponse,
  CreateWebhookRequest,
  CreateWebhookResponse,
  Permission,
  ScopeType,
  WebhookEventType,
} from "@flaremail/api";
import { WEBHOOK_EVENT_TYPES } from "@flaremail/api";
import type { AppEnv } from "../../env";
import {
  adminDomainIds,
  canManageMailbox,
  isOwner,
  openableMailboxIds,
  requireUser,
  API_KEY_PREFIX,
  type AuthContext,
} from "../../auth/context";
import {
  getDomain,
  getMailbox,
  toApiKey,
  toAppPassword,
  toWebhook,
  type ApiKeyRow,
  type AppPasswordRow,
  type WebhookRow,
} from "../../directory/directory";
import { generateAppPassword, normalizeAppPassword, randomId, randomToken, sha256Hex } from "../../lib/crypto";
import { badRequest, forbidden, notFound } from "../../lib/errors";
import { readJson, requireString, type HonoEnv } from "../util";

export const credentialRoutes = new Hono<HonoEnv>();

const SCOPES: ScopeType[] = ["deployment", "domain", "mailbox"];
const PERMISSIONS: Permission[] = ["read", "send", "manage"];

/**
 * Checks that a credential may create something (an API key or webhook) with
 * this scope: the owner anywhere, domain administrators on their domains,
 * and anyone on a mailbox they can open.
 */
async function checkScope(env: AppEnv, auth: AuthContext, scopeType: ScopeType, scopeId: string | null): Promise<void> {
  if (!SCOPES.includes(scopeType)) throw badRequest("scope_type must be deployment, domain or mailbox.");
  if (scopeType === "deployment") {
    if (scopeId) throw badRequest("A deployment scope has no scope_id.");
    if (!isOwner(auth)) throw forbidden("Only the owner can create deployment-wide credentials.");
    return;
  }
  if (!scopeId) throw badRequest("scope_id is required.");
  if (scopeType === "domain") {
    const domain = await getDomain(env.DB, scopeId);
    if (!domain) throw badRequest("The domain does not exist.");
    if (!(await adminDomainIds(env, auth)).includes(domain.id)) throw forbidden("You do not administer this domain.");
    return;
  }
  if (!(await getMailbox(env.DB, scopeId))) throw badRequest("The mailbox does not exist.");
  const can = (await openableMailboxIds(env, auth)).includes(scopeId) || (await canManageMailbox(env, auth, scopeId));
  if (!can) throw forbidden("You cannot open this mailbox.");
}

// ---------------------------------------------------------------- app passwords

credentialRoutes.get("/app-passwords", async (c) => {
  const user = requireUser(c.get("auth"));
  const rows = await c.env.DB.prepare("SELECT * FROM app_passwords WHERE user_id = ? ORDER BY created_at DESC")
    .bind(user.id)
    .all<AppPasswordRow>();
  return c.json({ items: rows.results.map(toAppPassword), next_cursor: null });
});

credentialRoutes.post("/app-passwords", async (c) => {
  const auth = c.get("auth");
  const user = requireUser(auth);
  const body = await readJson<CreateAppPasswordRequest>(c);
  const mailboxId = requireString(body.mailbox_id, "mailbox_id", 64);
  const label = requireString(body.label, "label", 100);
  if (!(await openableMailboxIds(c.env, auth)).includes(mailboxId)) throw forbidden("You cannot open this mailbox.");
  const password = generateAppPassword();
  const row: AppPasswordRow = {
    id: randomId("apw"),
    user_id: user.id,
    mailbox_id: mailboxId,
    label,
    secret_hash: await sha256Hex(normalizeAppPassword(password)),
    created_at: Date.now(),
    last_used_at: null,
  };
  await c.env.DB.prepare(
    "INSERT INTO app_passwords (id, user_id, mailbox_id, label, secret_hash, created_at) VALUES (?, ?, ?, ?, ?, ?)",
  )
    .bind(row.id, row.user_id, row.mailbox_id, row.label, row.secret_hash, row.created_at)
    .run();
  const res: CreateAppPasswordResponse = { app_password: toAppPassword(row), password };
  return c.json(res, 201);
});

credentialRoutes.delete("/app-passwords/:id", async (c) => {
  const auth = c.get("auth");
  const user = requireUser(auth);
  const row = await c.env.DB.prepare("SELECT * FROM app_passwords WHERE id = ?").bind(c.req.param("id")).first<AppPasswordRow>();
  if (!row || (row.user_id !== user.id && !isOwner(auth))) throw notFound("App password");
  await c.env.DB.prepare("DELETE FROM app_passwords WHERE id = ?").bind(row.id).run();
  return c.body(null, 204);
});

// ---------------------------------------------------------------- API keys

credentialRoutes.get("/api-keys", async (c) => {
  const auth = c.get("auth");
  const user = requireUser(auth);
  const stmt = isOwner(auth)
    ? c.env.DB.prepare("SELECT * FROM api_keys ORDER BY created_at DESC")
    : c.env.DB.prepare("SELECT * FROM api_keys WHERE created_by = ? ORDER BY created_at DESC").bind(user.id);
  const rows = await stmt.all<ApiKeyRow>();
  return c.json({ items: rows.results.map(toApiKey), next_cursor: null });
});

credentialRoutes.post("/api-keys", async (c) => {
  const auth = c.get("auth");
  const user = requireUser(auth);
  const body = await readJson<CreateApiKeyRequest>(c);
  const label = requireString(body.label, "label", 100);
  const permissions = [...new Set(body.permissions ?? [])];
  if (permissions.length === 0 || !permissions.every((p) => PERMISSIONS.includes(p))) {
    throw badRequest("permissions must be a non-empty list of read, send and manage.");
  }
  let scopeId = body.scope_id ?? null;
  if (body.scope_type === "domain" && scopeId) scopeId = (await getDomain(c.env.DB, scopeId))?.id ?? scopeId;
  await checkScope(c.env, auth, body.scope_type, scopeId);
  const key = `${API_KEY_PREFIX}${randomToken(32)}`;
  const row: ApiKeyRow = {
    id: randomId("key"),
    label,
    secret_hash: await sha256Hex(key),
    scope_type: body.scope_type,
    scope_id: scopeId,
    permissions: JSON.stringify(permissions),
    created_by: user.id,
    created_at: Date.now(),
    last_used_at: null,
  };
  await c.env.DB.prepare(
    "INSERT INTO api_keys (id, label, secret_hash, scope_type, scope_id, permissions, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  )
    .bind(row.id, row.label, row.secret_hash, row.scope_type, row.scope_id, row.permissions, row.created_by, row.created_at)
    .run();
  const res: CreateApiKeyResponse = { api_key: toApiKey(row), key };
  return c.json(res, 201);
});

credentialRoutes.delete("/api-keys/:id", async (c) => {
  const auth = c.get("auth");
  const user = requireUser(auth);
  const row = await c.env.DB.prepare("SELECT * FROM api_keys WHERE id = ?").bind(c.req.param("id")).first<ApiKeyRow>();
  if (!row || (row.created_by !== user.id && !isOwner(auth))) throw notFound("API key");
  await c.env.DB.prepare("DELETE FROM api_keys WHERE id = ?").bind(row.id).run();
  return c.body(null, 204);
});

// ---------------------------------------------------------------- webhooks

function creatorId(auth: AuthContext): string | null {
  return auth.kind === "access" ? (auth.user?.id ?? null) : null;
}

function canSeeWebhook(auth: AuthContext, row: WebhookRow): boolean {
  if (isOwner(auth)) return true;
  if (auth.kind === "access") return row.created_by === auth.user?.id;
  if (auth.kind === "api_key") {
    return auth.key.scope_type === row.scope_type && auth.key.scope_id === row.scope_id;
  }
  return false;
}

function requireWebhookManager(auth: AuthContext): void {
  if (auth.kind === "proxy" || auth.kind === "setup") throw forbidden();
  if (auth.kind === "access") requireUser(auth);
  if (auth.kind === "api_key" && !auth.permissions.has("manage")) throw forbidden("This API key lacks the manage permission.");
}

credentialRoutes.get("/webhooks", async (c) => {
  const auth = c.get("auth");
  requireWebhookManager(auth);
  const rows = await c.env.DB.prepare("SELECT * FROM webhooks ORDER BY created_at DESC").all<WebhookRow>();
  return c.json({ items: rows.results.filter((r) => canSeeWebhook(auth, r)).map(toWebhook), next_cursor: null });
});

credentialRoutes.post("/webhooks", async (c) => {
  const auth = c.get("auth");
  requireWebhookManager(auth);
  const body = await readJson<CreateWebhookRequest>(c);
  const url = requireString(body.url, "url", 2000);
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw badRequest("url is not a valid URL.");
  }
  const local = parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1";
  if (parsed.protocol !== "https:" && !(local && parsed.protocol === "http:")) throw badRequest("Webhook URLs must use https.");
  const events = [...new Set(body.events ?? [])] as WebhookEventType[];
  if (events.length === 0 || !events.every((e) => WEBHOOK_EVENT_TYPES.includes(e))) {
    throw badRequest(`events must be a non-empty list of: ${WEBHOOK_EVENT_TYPES.join(", ")}.`);
  }
  let scopeId = body.scope_id ?? null;
  if (body.scope_type === "domain" && scopeId) scopeId = (await getDomain(c.env.DB, scopeId))?.id ?? scopeId;
  if (auth.kind === "api_key") {
    // An API key registers webhooks only within its own scope.
    const inScope =
      auth.key.scope_type === "deployment" ||
      (auth.key.scope_type === body.scope_type && auth.key.scope_id === scopeId);
    if (!inScope) throw forbidden("API keys can register webhooks only within their own scope.");
    if (body.scope_type === "deployment" && auth.key.scope_type !== "deployment") throw forbidden();
  } else {
    await checkScope(c.env, auth, body.scope_type, scopeId);
  }
  const secret = `whsec_${randomToken(32)}`;
  const row: WebhookRow = {
    id: randomId("whk"),
    scope_type: body.scope_type,
    scope_id: scopeId,
    url,
    signing_secret: secret,
    events: JSON.stringify(events),
    created_by: creatorId(auth),
    created_at: Date.now(),
  };
  await c.env.DB.prepare(
    "INSERT INTO webhooks (id, scope_type, scope_id, url, signing_secret, events, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  )
    .bind(row.id, row.scope_type, row.scope_id, row.url, row.signing_secret, row.events, row.created_by, row.created_at)
    .run();
  const res: CreateWebhookResponse = { webhook: toWebhook(row), signing_secret: secret };
  return c.json(res, 201);
});

credentialRoutes.delete("/webhooks/:id", async (c) => {
  const auth = c.get("auth");
  requireWebhookManager(auth);
  const row = await c.env.DB.prepare("SELECT * FROM webhooks WHERE id = ?").bind(c.req.param("id")).first<WebhookRow>();
  if (!row || !canSeeWebhook(auth, row)) throw notFound("Webhook");
  await c.env.DB.prepare("DELETE FROM webhooks WHERE id = ?").bind(row.id).run();
  return c.body(null, 204);
});
