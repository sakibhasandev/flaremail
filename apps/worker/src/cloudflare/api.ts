// A small client for the Cloudflare REST API, used for domain setup and for
// sending raw MIME to several recipients in one call.

import type { AppEnv } from "../env";
import { getConfig, saveSettings, SETTING } from "../config";
import { ApiError, notConfigured } from "../lib/errors";

const API = "https://api.cloudflare.com/client/v4";

export class CloudflareApiError extends ApiError {
  constructor(
    message: string,
    readonly httpStatus: number,
    readonly errors: { code: number; message: string }[],
  ) {
    super(502, "cloudflare_api_error", message, { status: httpStatus, errors });
  }
}

interface Envelope<T> {
  success: boolean;
  errors: { code: number; message: string }[];
  result: T;
  result_info?: { page: number; total_pages?: number; count: number };
}

export async function hasApiToken(env: AppEnv): Promise<boolean> {
  return Boolean((await getConfig(env)).apiToken);
}

export async function cf<T>(env: AppEnv, method: string, path: string, body?: unknown): Promise<T> {
  const token = (await getConfig(env)).apiToken;
  if (!token) {
    throw notConfigured("No Cloudflare API token is set. Add the FLAREMAIL_CF_API_TOKEN secret, or set up the domain by hand.");
  }
  const base = env.FLAREMAIL_CF_API_URL?.trim().replace(/\/$/, "") || API;
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let parsed: Envelope<T> | null = null;
  try {
    parsed = (await res.json()) as Envelope<T>;
  } catch {
    // Not JSON.
  }
  if (!res.ok || !parsed?.success) {
    const errors = parsed?.errors ?? [];
    const message = errors.map((e) => `${e.message} (${e.code})`).join("; ") || `HTTP ${res.status}`;
    throw new CloudflareApiError(`Cloudflare API ${method} ${path.split("?")[0]}: ${message}`, res.status, errors);
  }
  return parsed.result;
}

export interface Zone {
  id: string;
  name: string;
  status: string;
  account: { id: string; name: string };
}

export async function listZones(env: AppEnv): Promise<Zone[]> {
  const zones: Zone[] = [];
  for (let page = 1; page <= 20; page++) {
    const batch = await cf<Zone[]>(env, "GET", `/zones?per_page=50&page=${page}`);
    zones.push(...batch);
    if (batch.length < 50) break;
  }
  return zones;
}

/** Finds the zone that a domain belongs to: the domain itself or its closest parent. */
export async function findZone(env: AppEnv, domain: string): Promise<Zone | null> {
  const labels = domain.split(".");
  for (let i = 0; i <= labels.length - 2; i++) {
    const name = labels.slice(i).join(".");
    const zones = await cf<Zone[]>(env, "GET", `/zones?name=${encodeURIComponent(name)}`);
    if (zones[0]) return zones[0];
  }
  return null;
}

export interface Account {
  id: string;
  name: string;
}

/**
 * The account ID: from CF_ACCOUNT_ID, or found once through the API token, and remembered
 * either way. A token that reaches several accounts needs CF_ACCOUNT_ID.
 */
export async function accountId(env: AppEnv): Promise<string | null> {
  const config = await getConfig(env);
  if (config.accountId) {
    // A deploy resets CF_ACCOUNT_ID to wrangler.jsonc's "", so D1 keeps the last one set.
    if (config.accountIdUnsaved) await saveSettings(env, { [SETTING.accountId]: config.accountId });
    return config.accountId;
  }
  if (!config.apiToken) return null;
  const accounts = await cf<Account[]>(env, "GET", "/accounts?per_page=50");
  let id: string | null = accounts.length === 1 ? accounts[0]!.id : null;
  if (!id) {
    // Zone-only tokens list no accounts; their zones name it.
    const zones = await cf<Zone[]>(env, "GET", "/zones?per_page=50");
    const ids = [...new Set(zones.map((z) => z.account.id))];
    id = ids.length === 1 ? ids[0]! : null;
  }
  if (id) await saveSettings(env, { [SETTING.accountId]: id });
  return id;
}

/** The Worker's name, for routing rules and its Custom Domains. */
export async function workerName(env: AppEnv): Promise<string> {
  return (await getConfig(env)).workerName;
}

export interface RawSendResult {
  message_id: string;
  delivered: string[];
  queued: string[];
  permanent_bounces: string[];
  suppressed_recipients?: string[];
}

export async function sendRawRest(
  env: AppEnv,
  account: string,
  input: { from: string; recipients: string[]; mime: string },
): Promise<RawSendResult> {
  return cf<RawSendResult>(env, "POST", `/accounts/${account}/email/sending/send_raw`, {
    from: input.from,
    recipients: input.recipients,
    mime_message: input.mime,
  });
}
