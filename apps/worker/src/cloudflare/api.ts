// A small client for the Cloudflare REST API, used for domain setup and for
// sending raw MIME to several recipients in one call.

import type { AppEnv } from "../env";
import { getSetting, setSetting } from "../directory/directory";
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

export function hasApiToken(env: AppEnv): boolean {
  return Boolean(env.CF_API_TOKEN);
}

export async function cf<T>(env: AppEnv, method: string, path: string, body?: unknown): Promise<T> {
  if (!env.CF_API_TOKEN) {
    throw notConfigured("No Cloudflare API token is set. Add the CF_API_TOKEN secret, or set up the domain by hand.");
  }
  const res = await fetch(`${API}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${env.CF_API_TOKEN}`,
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

/** The account ID: from CF_ACCOUNT_ID, or found once through the API token and remembered. */
export async function accountId(env: AppEnv): Promise<string | null> {
  if (env.CF_ACCOUNT_ID) return env.CF_ACCOUNT_ID;
  const stored = await getSetting(env.DB, "cf_account_id");
  if (stored) return stored;
  if (!env.CF_API_TOKEN) return null;
  const zones = await cf<Zone[]>(env, "GET", "/zones?per_page=1");
  const id = zones[0]?.account.id;
  if (id) await setSetting(env.DB, "cf_account_id", id);
  return id ?? null;
}

export function workerName(env: AppEnv): string {
  return env.WORKER_NAME || "flaremail";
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
