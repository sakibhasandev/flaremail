// The deployment's configuration: the web inbox's hostname, the owner, the
// defaults and the proxy for mail apps.
//
// Setup stores it in the directory's settings table. A variable that the host
// sets (HostVars) takes precedence, so an owner can always override what setup
// stored. The platform's own settings, such as Cloudflare's account and Access
// application (apps/worker/src/cloudflare/config.ts), are in the same table and
// read with it.

import { DEFAULT_DEPLOYMENT_DEFAULTS, type DeploymentDefaults } from "@flaremail/api";
import { aiSettings } from "./ai/settings";
import type { Platform } from "./platform";
import { getSettings, putSetting, removeSetting } from "./directory/directory";

export const SETTING = {
  webHostname: "web_hostname",
  setupCompletedAt: "setup_completed_at",
  setupSession: "setup_session",
  defaults: "defaults",
  proxyHostname: "proxy_hostname",
  proxyIpv4: "proxy_ipv4",
  proxyIpv6: "proxy_ipv6",
  /** Where the proxy reaches the API, and its install script is served from. */
  apiUrl: "api_url",
  // Updating the proxy from Admin, Mail apps (proxy/update.ts). Read there, not into Config:
  // the server's updater asks for them every minute.
  /** When the owner last asked for an update, in milliseconds. */
  proxyUpdateRequest: "proxy_update_request",
  /** What the server's updater reported for that request: "<request> ok" or "<request> failed". */
  proxyUpdateResult: "proxy_update_result",
  /** When the server's updater last asked whether to update, in milliseconds. */
  proxyUpdaterCheckedAt: "proxy_updater_checked_at",
  // Updates (updates.ts). Read there, not into Config.
  /** The last check for a new flaremail release, as JSON. */
  updateCheck: "update_check",
  /** The owner's copy of flaremail on GitHub, as they entered it in Admin: JSON {repo, branch}. */
  githubCopy: "github_copy",
  /** Counting installs (install-count.ts), as JSON: whether it is on, this install's random ID, the last send. */
  installCount: "install_count",
} as const;

/** Settings that getConfig does not read. */
const NOT_CONFIG = new Set<string>([
  SETTING.setupSession,
  SETTING.proxyUpdateRequest,
  SETTING.proxyUpdateResult,
  SETTING.proxyUpdaterCheckedAt,
  SETTING.updateCheck,
  SETTING.githubCopy,
  SETTING.installCount,
]);
const CONFIG_KEYS = Object.values(SETTING).filter((k) => !NOT_CONFIG.has(k));

export interface Config {
  webHostname: string | null;
  ownerEmail: string | null;
  setupComplete: boolean;
  defaults: DeploymentDefaults;
  /** The proxy for mail apps: its hostname and the server it points at. */
  proxyHostname: string | null;
  proxyIpv4: string | null;
  proxyIpv6: string | null;
  apiUrl: string | null;
  /** The platform's own settings that are stored (Platform.hostSettings), by name. */
  host: ReadonlyMap<string, string>;
}

let cached: { config: Config; at: number } | null = null;
/** How long a finished deployment's configuration is reused before it is read again. */
const CACHE_MS = 30_000;

/** Forgets the cached configuration, after this isolate changes a setting. */
export function invalidateConfig(): void {
  cached = null;
}

/** A variable or setting, or null when it is missing or blank. */
export const value = (v: string | undefined | null) => (v && v.trim() ? v.trim() : null);

/**
 * Reads the configuration. While setup is unfinished it is read on every request, so the
 * first requests after onboarding see the result; afterwards it is cached for half a minute.
 */
export async function getConfig(env: Platform): Promise<Config> {
  if (cached && cached.config.setupComplete && Date.now() - cached.at < CACHE_MS) return cached.config;
  const stored = await getSettings(env.db, [...CONFIG_KEYS, ...env.hostSettings]);
  const get = (key: string) => value(stored.get(key));

  const config: Config = {
    webHostname: (value(env.vars.WEB_HOSTNAME) ?? get(SETTING.webHostname))?.toLowerCase() ?? null,
    ownerEmail: value(env.vars.OWNER_EMAIL)?.toLowerCase() ?? null,
    setupComplete: Boolean(get(SETTING.setupCompletedAt)),
    defaults: parseDefaults(get(SETTING.defaults)),
    proxyHostname: get(SETTING.proxyHostname),
    proxyIpv4: get(SETTING.proxyIpv4),
    proxyIpv6: get(SETTING.proxyIpv6),
    apiUrl: get(SETTING.apiUrl),
    host: new Map(env.hostSettings.flatMap((key) => (stored.has(key) ? [[key, stored.get(key)!]] : []))),
  };
  cached = { config, at: Date.now() };
  return config;
}

/** Stores settings, removing those set to null, and forgets the cached configuration. */
export async function saveSettings(env: Platform, values: Record<string, string | null>): Promise<void> {
  const d = env.db;
  const [first, ...rest] = Object.entries(values).map(([key, v]) => (v === null ? removeSetting(d, key) : putSetting(d, key, v)));
  if (first) await d.batch([first, ...rest]);
  invalidateConfig();
}

/** Stored defaults over the built-in ones, so a setting added later has a value. */
function parseDefaults(raw: string | null): DeploymentDefaults {
  if (!raw) return DEFAULT_DEPLOYMENT_DEFAULTS;
  try {
    const stored = JSON.parse(raw) as Partial<DeploymentDefaults>;
    // An AI feature added later starts off for new mailboxes.
    return { ...DEFAULT_DEPLOYMENT_DEFAULTS, ...stored, mailbox_ai: aiSettings(stored.mailbox_ai) };
  } catch {
    return DEFAULT_DEPLOYMENT_DEFAULTS;
  }
}

/**
 * Where programs reach the API. On an API hostname it is that hostname. On the web hostname it
 * is the API hostname the owner last used (saved by GET /v1/proxy), or else the host's own
 * address for it, remembered once found so the host is asked only once.
 */
export async function apiOrigin(env: Platform, requestUrl: string, web: boolean): Promise<string | null> {
  if (!web) return new URL(requestUrl).origin;
  const config = await getConfig(env);
  if (config.apiUrl) return config.apiUrl;
  const url = await env.apiUrl();
  if (url) await saveSettings(env, { [SETTING.apiUrl]: url });
  return url;
}
