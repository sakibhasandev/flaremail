// Serves the web inbox on a hostname in one of the owner's zones, with
// Cloudflare Access in front of it, through the Cloudflare API. Onboarding
// does this so the owner does not have to in the dashboard.
//
// Access lets in the people listed in one reusable policy, which flaremail
// keeps in step with its own list of people (design section 8.2).

import type { HostnameCheck } from "@flaremail/api";
import { getConfig, saveSettings, SETTING } from "@flaremail/core/config";
import { listUserRows } from "@flaremail/core/directory/directory";
import { ApiError, badRequest, notConfigured } from "@flaremail/core/lib/errors";
import { accountId, cf, CloudflareApiError, lookupZone, noZoneReason, withWorkerName, workerName, type Zone } from "./api";
import { CF_SETTING, cloudflareConfig } from "./config";
import type { CloudflarePlatform } from "./platform";

const ACCESS_APP_NAME = "flaremail";
const POLICY_NAME = "flaremail people";
const SESSION = "24h";

export async function requireAccount(env: CloudflarePlatform): Promise<string> {
  const id = await accountId(env);
  if (!id) {
    throw notConfigured(
      "flaremail could not tell which Cloudflare account to use: the API token reaches several. Set the CF_ACCOUNT_ID variable.",
    );
  }
  return id;
}

/** Cloudflare's answer to a token without the permission a call needs. */
export function isPermissionError(err: unknown): boolean {
  return (
    err instanceof CloudflareApiError &&
    (err.httpStatus === 403 || err.errors.some((e) => e.code === 10000 || e.code === 9109))
  );
}

// ---------------------------------------------------------------- Zero Trust organization

interface ZeroTrustOrg {
  team_domain: string;
  name: string;
}

/** The account's Zero Trust organization, or null when it has none yet. */
export async function zeroTrustOrg(env: CloudflarePlatform, account: string): Promise<ZeroTrustOrg | null> {
  try {
    const org = await cf<{ auth_domain?: string; name?: string } | null>(
      env,
      "GET",
      `/accounts/${account}/access/organizations`,
    );
    if (!org?.auth_domain) return null;
    return { team_domain: org.auth_domain.toLowerCase(), name: org.name ?? org.auth_domain };
  } catch (err) {
    if (isPermissionError(err)) throw err;
    if (err instanceof CloudflareApiError) return null;
    throw err;
  }
}

const TEAM_NAME = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/** Creates the account's Zero Trust organization, `<name>.cloudflareaccess.com`. */
export async function createZeroTrustOrg(env: CloudflarePlatform, account: string, name: string): Promise<ZeroTrustOrg> {
  const team = name.trim().toLowerCase();
  if (!TEAM_NAME.test(team)) {
    throw badRequest("A team name uses letters, digits and hyphens, and starts and ends with a letter or digit.");
  }
  const existing = await zeroTrustOrg(env, account);
  if (existing) return existing;
  const org = await cf<{ auth_domain: string; name: string }>(env, "POST", `/accounts/${account}/access/organizations`, {
    name: team,
    auth_domain: `${team}.cloudflareaccess.com`,
  });
  return { team_domain: org.auth_domain.toLowerCase(), name: org.name };
}

/**
 * Turns on one-time PIN, so people sign in with a code sent to their address. A new Zero Trust
 * team signs people in only with a Cloudflare account of the owner's account, which the people
 * the owner adds do not have.
 */
async function ensureOneTimePin(env: CloudflarePlatform, account: string): Promise<boolean> {
  const idps = await cf<{ id: string; type: string }[]>(env, "GET", `/accounts/${account}/access/identity_providers`);
  if (idps.some((p) => p.type === "onetimepin")) return false;
  await cf(env, "POST", `/accounts/${account}/access/identity_providers`, {
    type: "onetimepin",
    name: "One-time PIN",
    config: {},
  });
  return true;
}

// ---------------------------------------------------------------- web hostname

interface DnsRecord {
  type: string;
  name: string;
  content: string;
}

interface WorkerDomain {
  id: string;
  hostname: string;
  service: string;
  zone_id: string;
}

/** What checking a hostname finds out, filled in as it goes. */
interface HostnameFindings {
  zone_name: string | null;
  zone_id: string | null;
  problems: string[];
}

/**
 * The active zone in this account that a hostname is in, noted in `out`, and the Worker the
 * hostname already serves, if any. Null, with the reason in `out.problems`, when there is no such zone.
 */
export async function hostnameZone(
  env: CloudflarePlatform,
  hostname: string,
  out: HostnameFindings,
): Promise<{ zone: Zone; served: WorkerDomain | undefined } | null> {
  const { zone, elsewhere } = await lookupZone(env, hostname);
  if (!zone) {
    out.problems.push(noZoneReason(hostname, elsewhere));
    return null;
  }
  out.zone_name = zone.name;
  out.zone_id = zone.id;
  if (zone.status !== "active") {
    out.problems.push(`The zone ${zone.name} is ${zone.status}, not active.`);
    return null;
  }
  const account = await requireAccount(env);
  const domains = await cf<WorkerDomain[]>(
    env,
    "GET",
    `/accounts/${account}/workers/domains?hostname=${encodeURIComponent(hostname)}`,
  );
  return { zone, served: domains.find((d) => d.hostname === hostname) };
}

/** Whether the web inbox can be served at a hostname, before anything changes. */
export async function checkWebHostname(env: CloudflarePlatform, hostname: string): Promise<HostnameCheck> {
  const out: HostnameCheck = { hostname, zone_name: null, zone_id: null, problems: [], attached: false };
  if (hostname.endsWith(".workers.dev")) {
    out.problems.push("Cloudflare Access can only protect a hostname on one of your own domains, not workers.dev.");
    return out;
  }
  const found = await hostnameZone(env, hostname, out);
  if (!found) return out;
  const { zone, served } = found;
  if (served) {
    if (served.service === (await workerName(env))) out.attached = true;
    else out.problems.push(`${hostname} already serves the ${served.service} Worker.`);
    return out;
  }
  const records = await cf<DnsRecord[]>(
    env,
    "GET",
    `/zones/${zone.id}/dns_records?name=${encodeURIComponent(hostname)}&per_page=20`,
  );
  if (records.length) {
    const list = records.map((r) => `${r.type} ${r.content}`).join(", ");
    out.problems.push(`${hostname} already has DNS records (${list}). Pick another name, or remove them first.`);
  }
  return out;
}

/** Makes the hostname a Custom Domain of this Worker. Cloudflare adds its DNS record and certificate. */
export async function attachWebHostname(env: CloudflarePlatform, hostname: string): Promise<void> {
  const check = await checkWebHostname(env, hostname);
  if (check.problems.length) throw badRequest(check.problems.join(" "));
  if (!check.attached) {
    const account = await requireAccount(env);
    await withWorkerName(env, (service) =>
      cf(env, "PUT", `/accounts/${account}/workers/domains`, { hostname, service, zone_id: check.zone_id }),
    );
  }
  await saveSettings(env, { [SETTING.webHostname]: hostname });
}

// ---------------------------------------------------------------- Access

async function policyBody(env: CloudflarePlatform) {
  const emails = (await listUserRows(env.db)).map((u) => u.email);
  if (emails.length === 0) throw badRequest("Add the owner before setting up sign-in.");
  return {
    name: POLICY_NAME,
    decision: "allow",
    include: emails.map((email) => ({ email: { email } })),
    session_duration: SESSION,
  };
}

/** Creates the policy, or brings the one onboarding created up to date. Returns its ID. */
async function upsertPolicy(env: CloudflarePlatform, account: string, policyId: string | null): Promise<string> {
  const body = await policyBody(env);
  if (policyId) {
    try {
      await cf(env, "PUT", `/accounts/${account}/access/policies/${policyId}`, body);
      return policyId;
    } catch (err) {
      // Removed in the dashboard: make a new one.
      if (!(err instanceof CloudflareApiError && err.httpStatus === 404)) throw err;
    }
  }
  const created = await cf<{ id: string }>(env, "POST", `/accounts/${account}/access/policies`, body);
  return created.id;
}

function appBody(hostname: string, policyId: string) {
  return {
    name: ACCESS_APP_NAME,
    type: "self_hosted",
    domain: hostname,
    session_duration: SESSION,
    // The Worker refuses cross-site changes itself; these keep the cookie from being sent with them at all.
    same_site_cookie_attribute: "lax",
    http_only_cookie_attribute: true,
    app_launcher_visible: true,
    policies: [{ id: policyId, precedence: 1 }],
  };
}

interface AccessOutcome {
  team_domain: string;
  aud: string;
  /** One-time PIN was turned on, or could not be (with why). */
  one_time_pin: "added" | "present" | string;
}

/** Puts an Access application in front of the web hostname that lets in flaremail's people. */
export async function setupAccess(env: CloudflarePlatform): Promise<AccessOutcome> {
  const { webHostname } = await getConfig(env);
  if (!webHostname) throw badRequest("Choose the web inbox's address first.");
  const config = await cloudflareConfig(env);
  const account = await requireAccount(env);
  const org = await zeroTrustOrg(env, account);
  if (!org) {
    throw new ApiError(
      409,
      "not_configured",
      "This Cloudflare account has no Zero Trust team yet. Create one, then try again.",
    );
  }
  const policyId = await upsertPolicy(env, account, config.accessPolicyId);
  // Kept at once: if a call for the application fails below, running this again finds the policy
  // and does not make another.
  if (policyId !== config.accessPolicyId) await saveSettings(env, { [CF_SETTING.accessPolicyId]: policyId });
  let app: { id: string; aud: string } | null = null;
  if (config.accessAppId) {
    try {
      app = await cf(env, "PUT", `/accounts/${account}/access/apps/${config.accessAppId}`, appBody(webHostname, policyId));
    } catch (err) {
      if (!(err instanceof CloudflareApiError && err.httpStatus === 404)) throw err;
    }
  }
  app ??= await cf<{ id: string; aud: string }>(env, "POST", `/accounts/${account}/access/apps`, appBody(webHostname, policyId));
  await saveSettings(env, {
    [CF_SETTING.accessAppId]: app.id,
    [CF_SETTING.accessAud]: app.aud,
    [CF_SETTING.accessTeamDomain]: org.team_domain,
  });
  let oneTimePin: AccessOutcome["one_time_pin"];
  try {
    oneTimePin = (await ensureOneTimePin(env, account)) ? "added" : "present";
  } catch (err) {
    oneTimePin = err instanceof Error ? err.message : String(err);
  }
  return { team_domain: org.team_domain, aud: app.aud, one_time_pin: oneTimePin };
}

/**
 * Puts a policy made anew on the application that onboarding created, when the application has
 * no policy left and so lets nobody in. One that has policies of its own is left as it is: the
 * owner decides there who gets in.
 */
async function attachNewPolicy(env: CloudflarePlatform, account: string, appId: string | null, policyId: string): Promise<void> {
  const { webHostname } = await getConfig(env);
  if (!appId || !webHostname) return;
  const app = await cf<{ policies?: unknown[] }>(env, "GET", `/accounts/${account}/access/apps/${appId}`);
  if (app.policies?.length) {
    console.warn(
      `The Access policy "${POLICY_NAME}" was gone and was made again, but the Access application has other policies, so it was not added to it. Add it in Zero Trust if flaremail's people should get in by it.`,
    );
    return;
  }
  await cf(env, "PUT", `/accounts/${account}/access/apps/${appId}`, appBody(webHostname, policyId));
}

/**
 * Lists every flaremail person in the Access policy that onboarding created, so adding
 * someone in flaremail also lets them past Access. A policy that was deleted in the dashboard
 * is made again, or nobody added from then on could sign in. Does nothing for an Access
 * application set up by hand.
 */
export async function syncAccessPolicy(env: CloudflarePlatform): Promise<void> {
  const config = await cloudflareConfig(env);
  if (!config.accessPolicyId || !config.apiToken) return;
  const account = await requireAccount(env);
  const policyId = await upsertPolicy(env, account, config.accessPolicyId);
  if (policyId === config.accessPolicyId) return;
  try {
    await attachNewPolicy(env, account, config.accessAppId, policyId);
  } catch (err) {
    // The next change of people tries again from the start. The new policy goes, so that each
    // try does not leave one more behind.
    await cf(env, "DELETE", `/accounts/${account}/access/policies/${policyId}`).catch(() => {});
    throw err;
  }
  await saveSettings(env, { [CF_SETTING.accessPolicyId]: policyId });
}
