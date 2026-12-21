// The deployment's configuration: the web inbox's hostname, Cloudflare Access,
// the owner, the Cloudflare API token and the proxy for mail apps.
//
// The API token is always the FLAREMAIL_CF_API_TOKEN secret, and the account ID
// the CF_ACCOUNT_ID variable, which the Deploy button both asks for. A deploy
// resets CF_ACCOUNT_ID to wrangler.jsonc's "", so it is kept here as well. The
// rest, onboarding stores in the directory's settings table. A Worker variable
// that is set takes precedence, so an owner can always override what onboarding
// stored, for example to recover sign-in from the dashboard.

import { DEFAULT_DEPLOYMENT_DEFAULTS, type DeploymentDefaults } from "@flaremail/api";
import { aiSettings } from "./ai/settings";
import type { Platform } from "./platform";
import { normalizeTeamDomain } from "./auth/access";
import { getSettings, putSetting, removeSetting } from "./directory/directory";

export const SETTING = {
  webHostname: "web_hostname",
  accessTeamDomain: "access_team_domain",
  accessAud: "access_aud",
  accessAppId: "access_app_id",
  accessPolicyId: "access_policy_id",
  accountId: "cf_account_id",
  workerName: "worker_name",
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
  accessTeamDomain: string | null;
  accessAud: string | null;
  /** The Access application and policy that onboarding created, kept in step with flaremail's people. */
  accessAppId: string | null;
  accessPolicyId: string | null;
  /** Web hostname and Access come from Worker variables. */
  signInFromVars: boolean;
  ownerEmail: string | null;
  /** The FLAREMAIL_CF_API_TOKEN secret. */
  apiToken: string | null;
  accountId: string | null;
  /** CF_ACCOUNT_ID is set and D1 does not hold it yet. accountId() then stores it. */
  accountIdUnsaved: boolean;
  workerName: string;
  setupComplete: boolean;
  defaults: DeploymentDefaults;
  /** The proxy for mail apps: its hostname and the server it points at. */
  proxyHostname: string | null;
  proxyIpv4: string | null;
  proxyIpv6: string | null;
  apiUrl: string | null;
}

let cached: { config: Config; at: number } | null = null;
/** How long a finished deployment's configuration is reused before it is read again. */
const CACHE_MS = 30_000;

/** Forgets the cached configuration, after this isolate changes a setting. */
export function invalidateConfig(): void {
  cached = null;
}

const value = (v: string | undefined | null) => (v && v.trim() ? v.trim() : null);

/**
 * Reads the configuration. While setup is unfinished it is read on every request, so the
 * first requests after onboarding see the result; afterwards it is cached for half a minute.
 */
export async function getConfig(env: Platform): Promise<Config> {
  if (cached && cached.config.setupComplete && Date.now() - cached.at < CACHE_MS) return cached.config;
  const stored = await getSettings(env.db, CONFIG_KEYS);
  const get = (key: string) => value(stored.get(key));

  const varsWeb = value(env.vars.WEB_HOSTNAME);
  const varsAccount = value(env.vars.CF_ACCOUNT_ID);
  const teamDomain = value(env.vars.ACCESS_TEAM_DOMAIN) ?? get(SETTING.accessTeamDomain);
  const config: Config = {
    webHostname: (varsWeb ?? get(SETTING.webHostname))?.toLowerCase() ?? null,
    accessTeamDomain: teamDomain ? normalizeTeamDomain(teamDomain) : null,
    accessAud: value(env.vars.ACCESS_AUD) ?? get(SETTING.accessAud),
    accessAppId: get(SETTING.accessAppId),
    accessPolicyId: get(SETTING.accessPolicyId),
    signInFromVars: Boolean(varsWeb),
    ownerEmail: value(env.vars.OWNER_EMAIL)?.toLowerCase() ?? null,
    apiToken: value(env.vars.FLAREMAIL_CF_API_TOKEN),
    accountId: varsAccount ?? get(SETTING.accountId),
    accountIdUnsaved: varsAccount !== null && varsAccount !== get(SETTING.accountId),
    workerName: value(env.vars.WORKER_NAME) ?? get(SETTING.workerName) ?? "flaremail",
    setupComplete: Boolean(get(SETTING.setupCompletedAt)),
    defaults: parseDefaults(get(SETTING.defaults)),
    proxyHostname: get(SETTING.proxyHostname),
    proxyIpv4: get(SETTING.proxyIpv4),
    proxyIpv6: get(SETTING.proxyIpv6),
    apiUrl: get(SETTING.apiUrl),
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
