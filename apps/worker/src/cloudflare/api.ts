// A small client for the Cloudflare REST API, used for domain setup and for
// sending raw MIME to several recipients in one call.

import { saveSettings } from "@flaremail/core/config";
import { ApiError, notConfigured } from "@flaremail/core/lib/errors";
import { CF_SETTING, cloudflareConfig } from "./config";
import type { CloudflarePlatform } from "./platform";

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

export async function hasApiToken(env: CloudflarePlatform): Promise<boolean> {
  return Boolean((await cloudflareConfig(env)).apiToken);
}

export async function cf<T>(env: CloudflarePlatform, method: string, path: string, body?: unknown): Promise<T> {
  return cfRequest<T>(env, method, path, body === undefined ? undefined : { body: JSON.stringify(body), contentType: "application/json" });
}

/** A call with a body that is not JSON, such as Vectorize's newline-delimited vectors. */
export async function cfRequest<T>(
  env: CloudflarePlatform,
  method: string,
  path: string,
  send?: { body: string; contentType: string },
  signal?: AbortSignal,
): Promise<T> {
  const token = (await cloudflareConfig(env)).apiToken;
  if (!token) {
    throw notConfigured("No Cloudflare API token is set. Add the FLAREMAIL_CF_API_TOKEN secret, or set up the domain by hand.");
  }
  const base = env.bindings.FLAREMAIL_CF_API_URL?.trim().replace(/\/$/, "") || API;
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(send ? { "Content-Type": send.contentType } : {}),
    },
    body: send?.body,
    signal,
  });
  let parsed: Envelope<T> | null = null;
  try {
    parsed = (await res.json()) as Envelope<T>;
  } catch {
    // Not JSON.
  }
  if (!res.ok || !parsed?.success) {
    const errors = parsed?.errors ?? [];
    const message = errors.map((e) => (e.code === undefined ? e.message : `${e.message} (${e.code})`)).join("; ") || `HTTP ${res.status}`;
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

/**
 * The zones among `zones` that are in the deployment's account. The API token may reach other
 * accounts too, and a routing rule or a Custom Domain there would name a Worker that the other
 * account does not have, or has under the same name. While the account is not known yet, every
 * zone: accountId() finds the account from them.
 */
async function inAccount(env: CloudflarePlatform, zones: Zone[]): Promise<Zone[]> {
  const account = (await cloudflareConfig(env)).accountId;
  return account ? zones.filter((z) => z.account.id === account) : zones;
}

/** The deployment's zones, to pick a domain from. */
export async function listZones(env: CloudflarePlatform): Promise<Zone[]> {
  const zones: Zone[] = [];
  for (let page = 1; page <= 20; page++) {
    const batch = await cf<Zone[]>(env, "GET", `/zones?per_page=50&page=${page}`);
    zones.push(...batch);
    if (batch.length < 50) break;
  }
  return inAccount(env, zones);
}

/** What looking for a domain's zone found. */
interface ZoneLookup {
  /** The zone in the deployment's account that the domain belongs to. */
  zone: Zone | null;
  /** Without one: the domain's zone in another account that the API token reaches. */
  elsewhere: Zone | null;
}

/**
 * Finds the zone that a domain belongs to: the domain itself or its closest parent. A zone in
 * another account is not used, and ends the search: a parent zone in this account does not hold
 * the DNS of a name that has a zone of its own.
 */
export async function lookupZone(env: CloudflarePlatform, domain: string): Promise<ZoneLookup> {
  const labels = domain.split(".");
  for (let i = 0; i <= labels.length - 2; i++) {
    const name = labels.slice(i).join(".");
    const zones = await cf<Zone[]>(env, "GET", `/zones?name=${encodeURIComponent(name)}`);
    if (zones.length === 0) continue;
    const mine = await inAccount(env, zones);
    return mine[0] ? { zone: mine[0], elsewhere: null } : { zone: null, elsewhere: zones[0]! };
  }
  return { zone: null, elsewhere: null };
}

/** The zone in the deployment's account that a domain belongs to, or null. */
export async function findZone(env: CloudflarePlatform, domain: string): Promise<Zone | null> {
  return (await lookupZone(env, domain)).zone;
}

/** Why a name has no zone to set up, for the person setting it up. */
export function noZoneReason(name: string, elsewhere: Zone | null): string {
  if (!elsewhere) return `No zone in this Cloudflare account contains ${name}.`;
  const account = elsewhere.account.name ? `"${elsewhere.account.name}"` : elsewhere.account.id;
  return `The zone ${elsewhere.name} is in another Cloudflare account (${account}) that the API token also reaches. flaremail sets up only names in the account it is deployed to.`;
}

export interface Account {
  id: string;
  name: string;
}

/**
 * The account ID: from CF_ACCOUNT_ID, or found once through the API token, and remembered
 * either way. A token that reaches several accounts needs CF_ACCOUNT_ID.
 */
export async function accountId(env: CloudflarePlatform): Promise<string | null> {
  const config = await cloudflareConfig(env);
  if (config.accountId) {
    // A deploy resets CF_ACCOUNT_ID to wrangler.jsonc's "", so D1 keeps the last one set.
    if (config.accountIdUnsaved) await saveSettings(env, { [CF_SETTING.accountId]: config.accountId });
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
  if (id) await saveSettings(env, { [CF_SETTING.accountId]: id });
  return id;
}

/** The Worker's name, for routing rules and its Custom Domains. */
export async function workerName(env: CloudflarePlatform): Promise<string> {
  return (await cloudflareConfig(env)).workerName;
}

/** Whether the account has a Worker with this name, or null when the API cannot tell. */
export async function workerExists(env: CloudflarePlatform, account: string, name: string): Promise<boolean | null> {
  try {
    await cf(env, "GET", `/accounts/${account}/workers/scripts/${encodeURIComponent(name)}/settings`);
    return true;
  } catch (err) {
    return err instanceof CloudflareApiError && err.httpStatus === 404 ? false : null;
  }
}

/**
 * Runs a call that names this Worker, as the target of a routing rule or a Custom Domain. If it
 * fails because no Worker has that name, as when the Worker was renamed, says so and how to fix
 * it, in place of whatever the endpoint answers.
 */
export async function withWorkerName<T>(env: CloudflarePlatform, call: (worker: string) => Promise<T>): Promise<T> {
  const worker = await workerName(env);
  try {
    return await call(worker);
  } catch (err) {
    if (!(err instanceof CloudflareApiError)) throw err;
    const account = await accountId(env).catch(() => null);
    if (!account || (await workerExists(env, account, worker)) !== false) throw err;
    throw new CloudflareApiError(
      `There is no Worker named "${worker}" on this Cloudflare account. If this Worker has another name, set the WORKER_NAME variable to it under the Worker's Settings → Variables and Secrets, then try again.`,
      err.httpStatus,
      err.errors,
    );
  }
}

interface RawSendResult {
  message_id: string;
  delivered: string[];
  queued: string[];
  permanent_bounces: string[];
  suppressed_recipients?: string[];
}

export async function sendRawRest(
  env: CloudflarePlatform,
  account: string,
  input: { from: string; recipients: string[]; mime: string },
): Promise<RawSendResult> {
  return cf<RawSendResult>(env, "POST", `/accounts/${account}/email/sending/send_raw`, {
    from: input.from,
    recipients: input.recipients,
    mime_message: input.mime,
  });
}
