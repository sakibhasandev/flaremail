// flaremail's services (@flaremail/core/platform) from a Worker's bindings.

import { drizzle } from "drizzle-orm/d1";
import * as directorySchema from "@flaremail/core/directory/schema";
import type { Db, HostStatus, Platform } from "@flaremail/core/platform";
import { accessSignIn } from "./access";
import { workersAi } from "./ai";
import { accountId } from "./api";
import type { Bindings } from "./bindings";
import { CF_SETTING, cloudflareConfig } from "./config";
import { emailSending } from "./email";
import { r2Files } from "./files";
import { cloudflareProxyDns, workersDevUrl } from "./proxy";
import { cloudflareDomains } from "./setup";
import { workerSockets } from "./sockets";
import { vectorize } from "./vectorize";

/** The platform as Cloudflare's own code sees it. The rest of flaremail sees a Platform. */
export interface CloudflarePlatform extends Platform {
  bindings: Bindings;
}

const platforms = new WeakMap<Bindings, CloudflarePlatform>();

/** The platform for a Worker's bindings, made once per `bindings` object. Its services read a binding when they are called. */
export function cloudflarePlatform(bindings: Bindings): CloudflarePlatform {
  let platform = platforms.get(bindings);
  if (!platform) {
    platform = build(bindings);
    platforms.set(bindings, platform);
  }
  return platform;
}

function build(b: Bindings): CloudflarePlatform {
  let db: Db | undefined;
  const platform: CloudflarePlatform = {
    bindings: b,
    get vars() {
      return { WEB_HOSTNAME: b.WEB_HOSTNAME, OWNER_EMAIL: b.OWNER_EMAIL };
    },
    hostSettings: Object.values(CF_SETTING),
    get db() {
      return (db ??= drizzle(b.DB, { schema: directorySchema }));
    },
    files: r2Files(b),
    jobs: {
      async send(job, opts) {
        await b.EVENTS.send(job, opts);
      },
      async sendBatch(jobs) {
        await b.EVENTS.sendBatch(jobs.map((body) => ({ body })));
      },
    },
    mailboxes: {
      get: (id) => b.MAILBOX.getByName(id),
      live: (id, request) => b.MAILBOX.getByName(id).fetch(request),
    },
    imports: { get: (id) => b.IMPORTS.getByName(id) },
    get signIn() {
      return accessSignIn(platform);
    },
    get mail() {
      return emailSending(platform);
    },
    // Email Routing writes its checks' results under this name.
    inbound: { authServId: "mx.cloudflare.net" },
    get domains() {
      return cloudflareDomains(platform);
    },
    get proxyDns() {
      return cloudflareProxyDns(platform);
    },
    get ai() {
      return workersAi(b);
    },
    get vectors() {
      return vectorize(platform);
    },
    assets: { fetch: (request) => b.ASSETS.fetch(request) },
    sockets: workerSockets,
    get toolCallLimit() {
      const limiter = b.MCP_RATE_LIMIT as RateLimit | undefined;
      return limiter ? { limit: async (key: string) => (await limiter.limit({ key })).success } : null;
    },
    clientAddress: (request) => request.headers.get("CF-Connecting-IP"),
    apiUrl: () => workersDevUrl(platform),
    hostStatus: () => hostStatus(platform),
  };
  return platform;
}

async function hostStatus(env: CloudflarePlatform): Promise<HostStatus> {
  const account = await accountId(env).catch(() => null);
  const config = await cloudflareConfig(env);
  return {
    access: {
      team_domain: config.accessTeamDomain,
      audience_set: Boolean(config.accessAud),
      managed_policy: Boolean(config.accessPolicyId),
    },
    cloudflare_api: { token_set: Boolean(config.apiToken), account_id: account },
    raw_send_mode: config.apiToken && account ? "rest" : "binding",
  };
}
