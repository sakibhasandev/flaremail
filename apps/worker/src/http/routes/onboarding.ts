// Onboarding: setting up a new deployment in the browser, on the Worker's
// workers.dev address, right after the Deploy button.
//
// The browser first proves that it belongs to the person who deployed (see
// auth/setup-session.ts). From then on it acts as the owner: the setup pages
// use the ordinary admin API (domains, mailboxes, people, defaults) and the
// endpoints here, which do through the Cloudflare API what the owner would
// otherwise do in the dashboard: serve the web inbox on a hostname of theirs,
// and put Cloudflare Access in front of it. Finishing closes onboarding, and the
// workers.dev address goes back to serving only the API.

import { Hono } from "hono";
import { eq } from "drizzle-orm";
import type {
  AccessSetupRequest,
  CreateTeamRequest,
  DomainCheck,
  OnboardingFinishResponse,
  OnboardingSessionRequest,
  OnboardingSetup,
  OnboardingStatus,
  OnboardingStepResult,
  TokenCheck,
  User,
  WebAddressRequest,
} from "@flaremail/api";
import type { AppEnv } from "../../env";
import { getConfig, saveSettings, SETTING } from "../../config";
import { endSetupSession, hasSetupSession, startSetupSession } from "../../auth/setup-session";
import { normalizeTeamDomain } from "../../auth/access";
import { allDomainNames, firstOwner, getDomain, getUserByEmail, toUsers, type UserRow } from "../../directory/directory";
import { db } from "../../directory/db";
import { users } from "../../directory/schema";
import { accountId, cf, workerExists, type Account } from "../../cloudflare/api";
import { clientBlock } from "../../cloudflare/proxy";
import { checkDomain } from "../../cloudflare/setup";
import {
  attachWebHostname,
  checkWebHostname,
  createZeroTrustOrg,
  isPermissionError,
  requireAccount,
  setupAccess,
  syncAccessPolicy,
  zeroTrustOrg,
} from "../../cloudflare/web";
import { isValidDomain, normalizeDomain, splitAddress } from "../../lib/address";
import { randomId } from "../../lib/crypto";
import { badRequest, conflict, forbidden } from "../../lib/errors";
import { readJson, requireString, type HonoEnv } from "../util";

export const onboardingRoutes = new Hono<HonoEnv>();

const message = (err: unknown) => (err instanceof Error ? err.message.replace(/^\[[a-z_]+:\d{3}\] /, "") : String(err));

/** Every route but the status and the session needs the setup session, which the app middleware turned into `setup`. */
function requireSetup(auth: HonoEnv["Variables"]["auth"] | undefined): void {
  if (auth?.kind !== "setup") throw forbidden("Open this page from the start to continue setting up.");
}

async function userResponse(env: AppEnv, row: UserRow): Promise<User> {
  return (await toUsers(db(env), [row], await allDomainNames(db(env))))[0]!;
}

/** Each read the setup needs, with the permission that a failure points to. */
async function tokenChecks(env: AppEnv, account: string | null): Promise<TokenCheck[]> {
  const check = async (area: TokenCheck["area"], permission: string, run: () => Promise<unknown>): Promise<TokenCheck> => {
    try {
      await run();
      return { area, ok: true, detail: null };
    } catch (err) {
      return { area, ok: false, detail: isPermissionError(err) ? `Add ${permission} to the token.` : message(err) };
    }
  };
  const zones = check("zones", "Zone: Read and DNS: Edit for your zones", async () => {
    const list = await cf<unknown[]>(env, "GET", "/zones?per_page=5");
    if (list.length === 0) throw new Error("The token sees no zones. Give it Zone: Read on the zones you will use.");
  });
  if (!account) {
    // Without the account, the account-wide checks would each fail for the same reason.
    return Promise.all([
      zones,
      Promise.resolve<TokenCheck>({
        area: "workers",
        ok: false,
        detail:
          "flaremail could not find your Cloudflare account with this token. Give it the account permissions (Workers Scripts, Queues, Access) on your account, or set the CF_ACCOUNT_ID variable if it reaches several accounts.",
      }),
    ]);
  }
  return Promise.all([
    zones,
    check("workers", "Workers Scripts: Edit (account)", () => cf(env, "GET", `/accounts/${account}/workers/domains`)),
    check(
      "access",
      "Access: Apps and Policies: Edit and Access: Organizations, Identity Providers, and Groups: Edit (account)",
      () => zeroTrustOrg(env, account),
    ),
    check("queues", "Queues: Edit (account)", () => cf(env, "GET", `/accounts/${account}/queues?per_page=1`)),
  ]);
}

async function accountName(env: AppEnv, id: string): Promise<string> {
  try {
    const accounts = await cf<Account[]>(env, "GET", "/accounts?per_page=50");
    return accounts.find((a) => a.id === id)?.name ?? id;
  } catch {
    return id;
  }
}

/** The account that runs this Worker, when the token reaches several: the one whose workers.dev subdomain this is. */
async function accountFromHostname(env: AppEnv, hostname: string): Promise<string | null> {
  const labels = hostname.split(".");
  if (labels.length < 4 || !hostname.endsWith(".workers.dev")) return null;
  const subdomain = labels[labels.length - 3]!;
  const accounts = await cf<Account[]>(env, "GET", "/accounts?per_page=50");
  for (const a of accounts) {
    try {
      const sub = await cf<{ subdomain: string }>(env, "GET", `/accounts/${a.id}/workers/subdomain`);
      if (sub.subdomain === subdomain) return a.id;
    } catch {
      // Not readable with this token: try the next.
    }
  }
  return null;
}

/**
 * Remembers this Worker's name from its workers.dev address, <name>.<subdomain>.workers.dev. The
 * Deploy button lets the owner rename the Worker, and its routing rules and Custom Domain must
 * name it. A version's preview URL looks the same, so the name is kept only if such a Worker exists.
 */
async function rememberWorkerName(env: AppEnv, account: string, hostname: string): Promise<void> {
  const labels = hostname.split(".");
  if (env.WORKER_NAME?.trim() || labels.length !== 4 || !hostname.endsWith(".workers.dev")) return;
  const name = labels[0]!;
  if ((await getConfig(env)).workerName === name) return;
  if (await workerExists(env, account, name)) await saveSettings(env, { [SETTING.workerName]: name });
}

async function setupDetails(env: AppEnv, hostname: string): Promise<OnboardingSetup> {
  let account = await accountId(env).catch(() => null);
  if (!account) {
    account = await accountFromHostname(env, hostname).catch(() => null);
    if (account) await saveSettings(env, { [SETTING.accountId]: account });
  }
  if (account) await rememberWorkerName(env, account, hostname);
  const config = await getConfig(env);
  const [checks, org, owner, name] = await Promise.all([
    tokenChecks(env, account),
    account ? zeroTrustOrg(env, account).catch(() => null) : Promise.resolve(null),
    firstOwner(db(env)),
    account ? accountName(env, account) : Promise.resolve(""),
  ]);
  return {
    account: { id: account ?? "", name },
    worker_name: config.workerName,
    api_hostname: hostname,
    owner_email_hint: config.ownerEmail,
    owner: owner ? await userResponse(env, owner) : null,
    zero_trust: org,
    token_checks: checks,
    sign_in: {
      web_hostname: config.webHostname,
      team_domain: config.accessTeamDomain,
      audience_set: Boolean(config.accessAud),
      from_vars: config.signInFromVars,
    },
  };
}

/**
 * The web inbox's address, with this request's scheme and port: https on Cloudflare, and the
 * local Worker's own in development (webmail.flaremail.localhost:8788).
 */
function webUrl(webHostname: string, requestUrl: string): string {
  const u = new URL(requestUrl);
  return `${u.protocol}//${webHostname}${u.port ? `:${u.port}` : ""}/`;
}

async function status(env: AppEnv, req: Request, connected: boolean): Promise<OnboardingStatus> {
  const config = await getConfig(env);
  const hostname = new URL(req.url).hostname;
  return {
    complete: config.setupComplete,
    token_set: Boolean(config.apiToken),
    connected: connected && !config.setupComplete,
    setup: connected && !config.setupComplete ? await setupDetails(env, hostname) : null,
    web_url: config.setupComplete && config.webHostname ? webUrl(config.webHostname, req.url) : null,
  };
}

// ---------------------------------------------------------------- open to anyone

onboardingRoutes.get("/onboarding", async (c) => {
  if (c.get("web")) {
    // Access let this person in, so sign-in is set up: there is nothing to prove with the token here.
    const res: OnboardingStatus = {
      complete: true,
      token_set: Boolean((await getConfig(c.env)).apiToken),
      connected: false,
      setup: null,
      web_url: `${new URL(c.req.url).origin}/`,
    };
    return c.json(res);
  }
  const connected = await hasSetupSession(c.env, c.req.header("Cookie"));
  return c.json(await status(c.env, c.req.raw, connected));
});

onboardingRoutes.post("/onboarding/session", async (c) => {
  const body = await readJson<OnboardingSessionRequest>(c);
  const token = requireString(body.token, "token", 500);
  const url = new URL(c.req.url);
  const setCookie = await startSetupSession(
    c.env,
    token,
    // An IPv6 client counts by its /64, so that one subscriber cannot try from address after address.
    clientBlock(c.req.header("CF-Connecting-IP") ?? "unknown"),
    url.protocol === "https:",
  );
  c.header("Set-Cookie", setCookie);
  return c.json(await status(c.env, c.req.raw, true));
});

// ---------------------------------------------------------------- the setup session

/** The person who deployed. Their address is who signs in to the web inbox as the owner. */
onboardingRoutes.put("/onboarding/owner", async (c) => {
  requireSetup(c.get("auth"));
  const body = await readJson<{ email: string }>(c);
  const email = requireString(body.email, "email", 320).toLowerCase();
  if (!splitAddress(email)) throw badRequest("Invalid email address.");
  const d = db(c.env);
  const owner = await firstOwner(d);
  const taken = await getUserByEmail(db(c.env), email);
  if (owner && owner.email === email) return c.json(await userResponse(c.env, owner));
  if (taken) {
    // Someone added under People becomes the owner instead.
    await d.update(users).set({ role: "owner" }).where(eq(users.id, taken.id));
    if (owner) await d.delete(users).where(eq(users.id, owner.id));
  } else if (owner) {
    await d.update(users).set({ email }).where(eq(users.id, owner.id));
  } else {
    await d.insert(users).values({ id: randomId("usr"), email, role: "owner", created_at: Date.now() });
  }
  return c.json(await userResponse(c.env, (await getUserByEmail(db(c.env), email))!));
});

onboardingRoutes.get("/onboarding/domain-check", async (c) => {
  requireSetup(c.get("auth"));
  const name = normalizeDomain(requireString(c.req.query("name"), "name", 253));
  if (!isValidDomain(name)) throw badRequest("Invalid domain name.");
  const result: DomainCheck = { ...(await checkDomain(c.env, name)), added: Boolean(await getDomain(db(c.env), name)) };
  return c.json(result);
});

onboardingRoutes.get("/onboarding/hostname-check", async (c) => {
  requireSetup(c.get("auth"));
  const hostname = normalizeDomain(requireString(c.req.query("hostname"), "hostname", 253));
  if (!isValidDomain(hostname)) throw badRequest("Invalid hostname.");
  return c.json(await checkWebHostname(c.env, hostname));
});

onboardingRoutes.post("/onboarding/team", async (c) => {
  requireSetup(c.get("auth"));
  const body = await readJson<CreateTeamRequest>(c);
  const account = await requireAccount(c.env);
  return c.json(await createZeroTrustOrg(c.env, account, requireString(body.name, "name", 63)));
});

onboardingRoutes.post("/onboarding/web-address", async (c) => {
  requireSetup(c.get("auth"));
  const config = await getConfig(c.env);
  if (config.signInFromVars) {
    throw conflict("The WEB_HOSTNAME variable is set on the Worker, so the web inbox's address is already chosen.");
  }
  const body = await readJson<WebAddressRequest>(c);
  const hostname = normalizeDomain(requireString(body.hostname, "hostname", 253));
  if (!isValidDomain(hostname) || !hostname.includes(".")) throw badRequest("Invalid hostname.");
  await rememberWorkerName(c.env, await requireAccount(c.env), new URL(c.req.url).hostname);
  await attachWebHostname(c.env, hostname);
  const res: OnboardingStepResult = { done: true, detail: `The web inbox will be at https://${hostname}.` };
  return c.json(res);
});

onboardingRoutes.post("/onboarding/access", async (c) => {
  requireSetup(c.get("auth"));
  const config = await getConfig(c.env);
  if (config.signInFromVars) {
    throw conflict("WEB_HOSTNAME is set as a Worker variable: set ACCESS_TEAM_DOMAIN and ACCESS_AUD as variables too.");
  }
  const body = await readJson<AccessSetupRequest>(c);
  if (body.team_domain || body.aud) {
    // An Access application the owner made in the dashboard.
    const team = normalizeTeamDomain(requireString(body.team_domain, "team_domain", 253));
    const aud = requireString(body.aud, "aud", 200);
    if (!team.endsWith(".cloudflareaccess.com")) throw badRequest("The team domain ends in .cloudflareaccess.com.");
    await saveSettings(c.env, {
      [SETTING.accessTeamDomain]: team,
      [SETTING.accessAud]: aud,
      [SETTING.accessAppId]: null,
      [SETTING.accessPolicyId]: null,
    });
    const res: OnboardingStepResult = { done: true, detail: `Sign-in is checked against ${team}.` };
    return c.json(res);
  }
  const outcome = await setupAccess(c.env);
  const pin =
    outcome.one_time_pin === "added"
      ? " One-time PIN is now on, so people sign in with a code sent to their address."
      : outcome.one_time_pin === "present"
        ? ""
        : ` One-time PIN could not be turned on (${outcome.one_time_pin}); people without a Cloudflare account cannot sign in until a login method is added in Zero Trust.`;
  const res: OnboardingStepResult = { done: true, detail: `People sign in through ${outcome.team_domain}.${pin}` };
  return c.json(res);
});

onboardingRoutes.post("/onboarding/finish", async (c) => {
  requireSetup(c.get("auth"));
  const config = await getConfig(c.env);
  if (!(await firstOwner(db(c.env)))) throw badRequest("Say who the owner is first.");
  if (!config.webHostname) throw badRequest("Choose the web inbox's address first.");
  if (!config.accessTeamDomain || !config.accessAud) throw badRequest("Set up sign-in first.");
  // People added after sign-in was set up.
  await syncAccessPolicy(c.env);
  await saveSettings(c.env, { [SETTING.setupCompletedAt]: String(Date.now()) });
  c.header("Set-Cookie", await endSetupSession(c.env, new URL(c.req.url).protocol === "https:"));
  const res: OnboardingFinishResponse = { web_url: webUrl(config.webHostname, c.req.url) };
  return c.json(res);
});
