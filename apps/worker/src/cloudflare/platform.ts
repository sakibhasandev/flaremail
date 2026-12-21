// flaremail's services (platform/index.ts) from a Worker's bindings.

import { drizzle } from "drizzle-orm/d1";
import * as directorySchema from "../directory/schema";
import type { Db, Platform } from "../platform";
import { workersAi } from "./ai";
import type { Bindings } from "./bindings";
import { emailSending } from "./email";
import { r2Files } from "./files";
import { workerSockets } from "./sockets";
import { vectorize } from "./vectorize";

const platforms = new WeakMap<Bindings, Platform>();

/** The platform for a Worker's bindings, made once per `bindings` object. Its services read a binding when they are called. */
export function cloudflarePlatform(bindings: Bindings): Platform {
  let platform = platforms.get(bindings);
  if (!platform) {
    platform = build(bindings);
    platforms.set(bindings, platform);
  }
  return platform;
}

function build(b: Bindings): Platform {
  let db: Db | undefined;
  const platform: Platform = {
    get vars() {
      return {
        WEB_HOSTNAME: b.WEB_HOSTNAME,
        OWNER_EMAIL: b.OWNER_EMAIL,
        DEV_AUTH_EMAIL: b.DEV_AUTH_EMAIL,
        CF_ACCOUNT_ID: b.CF_ACCOUNT_ID,
        FLAREMAIL_CF_API_TOKEN: b.FLAREMAIL_CF_API_TOKEN,
        FLAREMAIL_CF_API_URL: b.FLAREMAIL_CF_API_URL,
        WORKER_NAME: b.WORKER_NAME,
        ACCESS_TEAM_DOMAIN: b.ACCESS_TEAM_DOMAIN,
        ACCESS_AUD: b.ACCESS_AUD,
      };
    },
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
    get mail() {
      return emailSending(platform, b);
    },
    // Email Routing writes its checks' results under this name.
    inbound: { authServId: "mx.cloudflare.net" },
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
  };
  return platform;
}
