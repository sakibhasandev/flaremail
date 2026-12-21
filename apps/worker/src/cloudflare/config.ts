// The Cloudflare side of the configuration: the account, the API token, the Worker's name, and
// the Access application in front of the web inbox.
//
// The API token is always the FLAREMAIL_CF_API_TOKEN secret, and the account ID the
// CF_ACCOUNT_ID variable, which the Deploy button both asks for. A deploy resets CF_ACCOUNT_ID to
// wrangler.jsonc's "", so it is kept in the directory's settings as well. The rest, setup stores
// there. A Worker variable that is set takes precedence, so an owner can recover sign-in from
// the dashboard.

import { getConfig, value } from "@flaremail/core/config";
import type { CloudflarePlatform } from "./platform";

/** What Cloudflare's part keeps in the directory's settings table (Platform.hostSettings). */
export const CF_SETTING = {
  accessTeamDomain: "access_team_domain",
  accessAud: "access_aud",
  accessAppId: "access_app_id",
  accessPolicyId: "access_policy_id",
  accountId: "cf_account_id",
  workerName: "worker_name",
} as const;

interface CloudflareConfig {
  accessTeamDomain: string | null;
  accessAud: string | null;
  /** The Access application and policy that onboarding created, kept in step with flaremail's people. */
  accessAppId: string | null;
  accessPolicyId: string | null;
  /** Web hostname and Access come from Worker variables. */
  signInFromVars: boolean;
  /** The FLAREMAIL_CF_API_TOKEN secret. */
  apiToken: string | null;
  accountId: string | null;
  /** CF_ACCOUNT_ID is set and D1 does not hold it yet. accountId() then stores it. */
  accountIdUnsaved: boolean;
  workerName: string;
}

export function normalizeTeamDomain(team: string): string {
  return team
    .trim()
    .replace(/^https?:\/\//, "")
    .replace(/\/.*$/, "")
    .toLowerCase();
}

export async function cloudflareConfig(env: CloudflarePlatform): Promise<CloudflareConfig> {
  const { host } = await getConfig(env);
  const { bindings } = env;
  const get = (key: string) => value(host.get(key));
  const varsAccount = value(bindings.CF_ACCOUNT_ID);
  const teamDomain = value(bindings.ACCESS_TEAM_DOMAIN) ?? get(CF_SETTING.accessTeamDomain);
  return {
    accessTeamDomain: teamDomain ? normalizeTeamDomain(teamDomain) : null,
    accessAud: value(bindings.ACCESS_AUD) ?? get(CF_SETTING.accessAud),
    accessAppId: get(CF_SETTING.accessAppId),
    accessPolicyId: get(CF_SETTING.accessPolicyId),
    signInFromVars: value(bindings.WEB_HOSTNAME) !== null,
    apiToken: value(bindings.FLAREMAIL_CF_API_TOKEN),
    accountId: varsAccount ?? get(CF_SETTING.accountId),
    accountIdUnsaved: varsAccount !== null && varsAccount !== get(CF_SETTING.accountId),
    workerName: value(bindings.WORKER_NAME) ?? get(CF_SETTING.workerName) ?? "flaremail",
  };
}
