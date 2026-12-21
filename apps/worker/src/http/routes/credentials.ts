// App passwords, API keys and webhooks.

import { Hono } from "hono";
import { and, desc, eq } from "drizzle-orm";
import type {
  ApiKeyKind,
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
import { API_KEY_KINDS, WEBHOOK_EVENT_TYPES } from "@flaremail/api";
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
  getWebhook,
  toApiKey,
  toAppPassword,
  toWebhook,
  type ApiKeyRow,
  type AppPasswordRow,
  type WebhookRow,
} from "../../directory/directory";
import { db } from "../../directory/db";
import { apiKeys, appPasswords, webhooks } from "../../directory/schema";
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
    const domain = await getDomain(db(env), scopeId);
    if (!domain) throw badRequest("The domain does not exist.");
    if (!(await adminDomainIds(env, auth)).includes(domain.id)) throw forbidden("You do not administer this domain.");
    return;
  }
  if (!(await getMailbox(db(env), scopeId))) throw badRequest("The mailbox does not exist.");
  const can = (await openableMailboxIds(env, auth)).includes(scopeId) || (await canManageMailbox(env, auth, scopeId));
  if (!can) throw forbidden("You cannot open this mailbox.");
}

function scopeIdParam(value: unknown): string | null {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string" || value.length > 253) throw badRequest("scope_id must be a domain or mailbox ID.");
  return value;
}

/** A request's scope_id. A domain may be named by its name too, and is kept by its ID. */
async function requestScopeId(env: AppEnv, scopeType: ScopeType, value: unknown): Promise<string | null> {
  const scopeId = scopeIdParam(value);
  if (scopeType === "domain" && scopeId) return (await getDomain(db(env), scopeId))?.id ?? scopeId;
  return scopeId;
}

/**
 * An AI agent's key opens one mailbox and can always read it, since every tool reads mail.
 * Only an admin of the mailbox makes one: its mail leaves the account for the agent's service.
 */
async function checkAgentKey(env: AppEnv, auth: AuthContext, scopeType: ScopeType, mailboxId: string, permissions: Permission[]) {
  if (scopeType !== "mailbox") throw badRequest("An AI agent's key opens one mailbox: scope_type must be mailbox.");
  if (!permissions.includes("read")) throw badRequest("An AI agent's key needs the read permission.");
  if (!(await canManageMailbox(env, auth, mailboxId))) {
    throw forbidden("Only an admin of this mailbox can connect an AI agent to it.");
  }
}

// ---------------------------------------------------------------- app passwords

credentialRoutes.get("/app-passwords", async (c) => {
  const user = requireUser(c.get("auth"));
  const rows = await db(c.env)
    .select()
    .from(appPasswords)
    .where(eq(appPasswords.user_id, user.id))
    .orderBy(desc(appPasswords.created_at));
  return c.json({ items: rows.map(toAppPassword), next_cursor: null });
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
  await db(c.env).insert(appPasswords).values(row);
  const res: CreateAppPasswordResponse = { app_password: toAppPassword(row), password };
  return c.json(res, 201);
});

credentialRoutes.delete("/app-passwords/:id", async (c) => {
  const auth = c.get("auth");
  const user = requireUser(auth);
  // People delete their own app passwords; owners delete anyone's.
  const gone = await db(c.env)
    .delete(appPasswords)
    .where(and(eq(appPasswords.id, c.req.param("id")), isOwner(auth) ? undefined : eq(appPasswords.user_id, user.id)))
    .returning({ id: appPasswords.id });
  if (gone.length === 0) throw notFound("App password");
  return c.body(null, 204);
});

// ---------------------------------------------------------------- API keys

credentialRoutes.get("/api-keys", async (c) => {
  const auth = c.get("auth");
  const user = requireUser(auth);
  const rows = await db(c.env)
    .select()
    .from(apiKeys)
    .where(isOwner(auth) ? undefined : eq(apiKeys.created_by, user.id))
    .orderBy(desc(apiKeys.created_at));
  return c.json({ items: rows.map(toApiKey), next_cursor: null });
});

credentialRoutes.post("/api-keys", async (c) => {
  const auth = c.get("auth");
  const user = requireUser(auth);
  const body = await readJson<CreateApiKeyRequest>(c);
  const label = requireString(body.label, "label", 100);
  if (!Array.isArray(body.permissions)) throw badRequest("permissions must be a non-empty list of read, send and manage.");
  const permissions = [...new Set(body.permissions)];
  if (permissions.length === 0 || !permissions.every((p) => PERMISSIONS.includes(p))) {
    throw badRequest("permissions must be a non-empty list of read, send and manage.");
  }
  const kind: ApiKeyKind = body.kind ?? "api";
  if (!API_KEY_KINDS.includes(kind)) throw badRequest("kind must be api or mcp.");
  const scopeId = await requestScopeId(c.env, body.scope_type, body.scope_id);
  await checkScope(c.env, auth, body.scope_type, scopeId);
  if (kind === "mcp") await checkAgentKey(c.env, auth, body.scope_type, scopeId!, permissions);
  const key = `${API_KEY_PREFIX}${randomToken(32)}`;
  const row: ApiKeyRow = {
    id: randomId("key"),
    label,
    kind,
    secret_hash: await sha256Hex(key),
    scope_type: body.scope_type,
    scope_id: scopeId,
    permissions,
    created_by: user.id,
    created_at: Date.now(),
    last_used_at: null,
  };
  await db(c.env).insert(apiKeys).values(row);
  const res: CreateApiKeyResponse = { api_key: toApiKey(row), key };
  return c.json(res, 201);
});

credentialRoutes.delete("/api-keys/:id", async (c) => {
  const auth = c.get("auth");
  const user = requireUser(auth);
  // People delete the keys they made; owners delete any.
  const gone = await db(c.env)
    .delete(apiKeys)
    .where(and(eq(apiKeys.id, c.req.param("id")), isOwner(auth) ? undefined : eq(apiKeys.created_by, user.id)))
    .returning({ id: apiKeys.id });
  if (gone.length === 0) throw notFound("API key");
  return c.body(null, 204);
});

// ---------------------------------------------------------------- webhooks

/**
 * Whose rights a new webhook stands for: the person who registers it, or the person who made the
 * API key that does (a key whose maker is gone is refused before it gets here). It stops firing
 * once they no longer hold them, so one without a maker would never fire, and is refused.
 */
function creatorId(auth: AuthContext): string {
  const id = auth.kind === "access" ? auth.user?.id : auth.kind === "api_key" ? auth.key.created_by : null;
  if (!id) throw forbidden("This credential cannot register webhooks.");
  return id;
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

/** A webhook's URL: https, or http to this machine for trying webhooks out. */
function webhookUrl(value: unknown): string {
  const url = requireString(value, "url", 2000);
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw badRequest("url is not a valid URL.");
  }
  const local = parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1";
  if (parsed.protocol !== "https:" && !(local && parsed.protocol === "http:")) throw badRequest("Webhook URLs must use https.");
  return url;
}

/** The events a webhook is sent, each once. */
function webhookEvents(value: unknown): WebhookEventType[] {
  const events = [...new Set(Array.isArray(value) ? value : [])] as WebhookEventType[];
  if (events.length === 0 || !events.every((e) => WEBHOOK_EVENT_TYPES.includes(e))) {
    throw badRequest(`events must be a non-empty list of: ${WEBHOOK_EVENT_TYPES.join(", ")}.`);
  }
  return events;
}

/** An API key registers webhooks only within its own scope. */
function requireKeyScope(auth: AuthContext, scopeType: ScopeType, scopeId: string | null): void {
  if (auth.kind !== "api_key") return;
  const inScope = auth.key.scope_type === "deployment" || (auth.key.scope_type === scopeType && auth.key.scope_id === scopeId);
  if (!inScope) throw forbidden("API keys can register webhooks only within their own scope.");
}

credentialRoutes.get("/webhooks", async (c) => {
  const auth = c.get("auth");
  requireWebhookManager(auth);
  const rows = await db(c.env).select().from(webhooks).orderBy(desc(webhooks.created_at));
  return c.json({ items: rows.filter((r) => canSeeWebhook(auth, r)).map(toWebhook), next_cursor: null });
});

credentialRoutes.post("/webhooks", async (c) => {
  const auth = c.get("auth");
  requireWebhookManager(auth);
  const body = await readJson<CreateWebhookRequest>(c);
  const url = webhookUrl(body.url);
  const events = webhookEvents(body.events);
  // Message events carry each message's sender, recipients and subject: reading them is reading mail.
  if (auth.kind === "api_key" && events.some((e) => e.startsWith("message.")) && !auth.permissions.has("read")) {
    throw forbidden("Message events carry senders, recipients and subjects: this API key needs the read permission too.");
  }
  const scopeId = await requestScopeId(c.env, body.scope_type, body.scope_id);
  requireKeyScope(auth, body.scope_type, scopeId);
  // For an API key too: a deployment-wide key can name any scope, which must exist.
  await checkScope(c.env, auth, body.scope_type, scopeId);
  const secret = `whsec_${randomToken(32)}`;
  const row: WebhookRow = {
    id: randomId("whk"),
    scope_type: body.scope_type,
    scope_id: scopeId,
    url,
    signing_secret: secret,
    events,
    created_by: creatorId(auth),
    created_at: Date.now(),
  };
  await db(c.env).insert(webhooks).values(row);
  const res: CreateWebhookResponse = { webhook: toWebhook(row), signing_secret: secret };
  return c.json(res, 201);
});

credentialRoutes.delete("/webhooks/:id", async (c) => {
  const auth = c.get("auth");
  requireWebhookManager(auth);
  const d = db(c.env);
  const row = await getWebhook(d, c.req.param("id"));
  if (!row || !canSeeWebhook(auth, row)) throw notFound("Webhook");
  await d.delete(webhooks).where(eq(webhooks.id, row.id));
  return c.body(null, 204);
});
