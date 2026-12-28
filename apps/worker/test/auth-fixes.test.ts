// Who may do what, and for how long: domain administrators and domain-wide
// keys stay within mailboxes wholly on their domains; app passwords, proxy
// tokens, API keys and webhooks stop working once the person behind them
// loses the access they stand for; login throttling counts the real client;
// admin lists past D1's limit on bound parameters; malformed Access tokens;
// domain setup that fails part way; webhook and sending-limit checks.
// Storage is shared by the tests in this file, so they build on each other.

import { beforeAll, describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import type {
  CreateApiKeyResponse,
  CreateAppPasswordResponse,
  CreateWebhookResponse,
  Domain,
  Mailbox,
  Me,
  Page,
  SessionResponse,
  User,
} from "@flaremail/api";
import type { Bindings } from "../src/cloudflare/bindings";
import { verifyAccessToken } from "../src/cloudflare/access";
import { invalidateConfig, saveSettings, SETTING } from "@flaremail/core/config";
import { runDomainSetup } from "../src/cloudflare/setup";
import { matchingWebhooks, type DomainRow } from "@flaremail/core/directory/directory";
import { domainAdmins, domains, users, webhooks } from "@flaremail/core/directory/schema";
import { cloudflarePlatform } from "../src/cloudflare/platform";
import { aliceMailbox, api, cfError, fetchApp, json, jsonBody, ok, stubCloudflare, WEB, type CloudflareCall, platform } from "./helpers";

const appEnv = env as unknown as Bindings;

/** A request to the web hostname, signed in as `email` (dev bypass), or as the owner. */
function web(path: string, init: { method?: string; body?: unknown; as?: string; bindings?: Partial<Bindings> } = {}) {
  const headers: Record<string, string> = { Origin: WEB };
  const body = jsonBody(headers, init.body);
  const bindings = { ...appEnv, ...(init.as ? { DEV_AUTH_EMAIL: init.as } : {}), ...init.bindings };
  return fetchApp(new Request(`${WEB}${path}`, { method: init.method ?? "GET", headers, body }), bindings);
}

/** An app-password login, as the proxy makes it or as anyone else could. */
function login(address: string, password: string, from: { ip?: string; client?: unknown } = {}) {
  const headers: Record<string, string> = {};
  if (from.ip) headers["CF-Connecting-IP"] = from.ip;
  const body: Record<string, unknown> = { address, password };
  if (from.client !== undefined) body.client_ip = from.client;
  return api(null, "/v1/sessions", { method: "POST", body, headers });
}

const DANA = "dana@outside.test";
const BOB = "bob@outside.test";

let me: Me;
let alice: Mailbox;
let team: Mailbox;
let adm: Domain;
let dana: User;
let bob: User;

beforeAll(async () => {
  // The owner's mailbox has alice@example.com and an alias on adm.test, which Dana administers.
  // Dana's team mailbox is wholly on adm.test. Bob shares the owner's mailbox.
  ({ me, mailbox: alice } = await aliceMailbox());
  adm = await json<Domain>(web("/v1/domains", { method: "POST", body: { name: "adm.test", mode: "manual" } }));
  team = await json<Mailbox>(web("/v1/mailboxes", { method: "POST", body: { display_name: "Team", address: "team@adm.test" } }));
  await json(web("/v1/addresses", { method: "POST", body: { address: "postmaster@adm.test", mailbox_ids: [alice.id] } }));
  dana = await json<User>(
    web("/v1/users", { method: "POST", body: { email: DANA, role: "domain_admin", domain_ids: [adm.id], mailbox_ids: [team.id] } }),
  );
  bob = await json<User>(
    web("/v1/users", { method: "POST", body: { email: BOB, role: "member", mailbox_ids: [alice.id] } }),
  );
});

async function apiKey(as: string, body: Record<string, unknown>): Promise<string> {
  return (await json<CreateApiKeyResponse>(web("/v1/api-keys", { method: "POST", as, body: { label: "k", ...body } }))).key;
}

async function appPassword(as: string, mailboxId: string): Promise<string> {
  const res = web("/v1/app-passwords", { method: "POST", as, body: { mailbox_id: mailboxId, label: "phone" } });
  return (await json<CreateAppPasswordResponse>(res)).password;
}

const ids = (page: Page<Mailbox>) => page.items.map((m) => m.id);

describe("domain administrators", () => {
  it("manage only the mailboxes wholly on their domains", async () => {
    expect(ids(await json<Page<Mailbox>>(web("/v1/mailboxes?scope=admin", { as: DANA })))).toEqual([team.id]);
    // One alias on adm.test does not hand Dana the owner's mailbox.
    const takeOver = await web(`/v1/mailboxes/${alice.id}`, { method: "PATCH", as: DANA, body: { user_ids: [dana.id] } });
    expect(takeOver.status).toBe(404);
    expect((await web(`/v1/mailboxes/${alice.id}`, { method: "DELETE", as: DANA })).status).toBe(404);
    expect((await web(`/v1/mailboxes/${alice.id}`, { as: DANA })).status).toBe(404);
    const readKey = await web("/v1/api-keys", {
      method: "POST",
      as: DANA,
      body: { label: "x", scope_type: "mailbox", scope_id: alice.id, permissions: ["read"] },
    });
    expect(readKey.status).toBe(403);
    const alias = await web("/v1/addresses", { method: "POST", as: DANA, body: { address: "sales@adm.test", mailbox_ids: [alice.id] } });
    expect(alias.status).toBe(403);
    // Their own domain's mailbox is theirs to change.
    expect((await web(`/v1/mailboxes/${team.id}`, { method: "PATCH", as: DANA, body: { display_name: "Team A" } })).status).toBe(200);
    // The owner's mailbox is untouched.
    const detail = await json<{ user_ids: string[] }>(web(`/v1/mailboxes/${alice.id}`));
    expect(detail.user_ids).not.toContain(dana.id);
  });

  it("make domain-wide keys that open only the mailboxes wholly on their domain", async () => {
    const key = await apiKey(DANA, { scope_type: "domain", scope_id: "adm.test", permissions: ["read", "manage"] });
    expect((await api(key, `/v1/mailboxes/${team.id}/folders`)).status).toBe(200);
    expect((await api(key, `/v1/mailboxes/${alice.id}/folders`)).status).toBe(404);
    expect(ids(await json<Page<Mailbox>>(api(key, "/v1/mailboxes")))).toEqual([team.id]);
    expect((await api(key, `/v1/mailboxes/${alice.id}`, { method: "PATCH", body: { display_name: "Mine" } })).status).toBe(404);
  });

  it("leave a mailbox with no addresses to the owner", async () => {
    const spare = await json<Mailbox>(web("/v1/mailboxes", { method: "POST", body: { display_name: "Spare", address: "spare@adm.test" } }));
    expect((await web(`/v1/mailboxes/${spare.id}`, { method: "PATCH", as: DANA, body: { display_name: "S" } })).status).toBe(200);
    expect((await web("/v1/addresses/spare@adm.test", { method: "DELETE" })).status).toBe(204);
    expect((await web(`/v1/mailboxes/${spare.id}`, { method: "PATCH", as: DANA, body: { display_name: "S2" } })).status).toBe(404);
    expect((await web(`/v1/mailboxes/${spare.id}`, { method: "PATCH", body: { display_name: "S3" } })).status).toBe(200);
  });
});

describe("revoked access", () => {
  it("ends an app password and its proxy tokens when its user loses the mailbox", async () => {
    const password = await appPassword(BOB, alice.id);
    const session = await json<SessionResponse>(login("alice@example.com", password, { ip: "198.51.100.1" }));
    expect((await api(session.token, `/v1/mailboxes/${alice.id}/folders`)).status).toBe(200);

    await json(web(`/v1/mailboxes/${alice.id}`, { method: "PATCH", body: { user_ids: [me.user!.id] } }));
    try {
      expect((await api(session.token, `/v1/mailboxes/${alice.id}/folders`)).status).toBe(401);
      expect((await login("alice@example.com", password, { ip: "198.51.100.1" })).status).toBe(401);
      // The app password went with the access.
      expect((await json<Page<unknown>>(web("/v1/app-passwords", { as: BOB }))).items).toEqual([]);
    } finally {
      await json(web(`/v1/mailboxes/${alice.id}`, { method: "PATCH", body: { user_ids: [me.user!.id, bob.id] } }));
    }
  });

  it("checks the user's access each time an app password or its token is used", async () => {
    const password = await appPassword(BOB, alice.id);
    const session = await json<SessionResponse>(login("alice@example.com", password, { ip: "198.51.100.2" }));
    // Access removed behind the API's back, with nothing cleaned up.
    await env.DB.prepare("DELETE FROM mailbox_access WHERE user_id = ? AND mailbox_id = ?").bind(bob.id, alice.id).run();
    try {
      expect((await api(session.token, `/v1/mailboxes/${alice.id}/folders`)).status).toBe(401);
      expect((await json<Me>(api(session.token, "/v1/me"))).mailboxes).toEqual([]);
      expect((await login("alice@example.com", password, { ip: "198.51.100.2" })).status).toBe(401);
    } finally {
      await env.DB.prepare("INSERT INTO mailbox_access (user_id, mailbox_id) VALUES (?, ?)").bind(bob.id, alice.id).run();
    }
    expect((await login("alice@example.com", password, { ip: "198.51.100.2" })).status).toBe(200);
  });

  it("ends a domain-wide key when its maker stops administering the domain", async () => {
    const key = await apiKey(DANA, { scope_type: "domain", scope_id: adm.id, permissions: ["manage"] });
    expect((await api(key, "/v1/domains/adm.test")).status).toBe(200);
    await json(web(`/v1/users/${dana.id}`, { method: "PATCH", body: { role: "member" } }));
    try {
      expect((await api(key, "/v1/domains/adm.test")).status).toBe(401);
    } finally {
      await json(web(`/v1/users/${dana.id}`, { method: "PATCH", body: { role: "domain_admin", domain_ids: [adm.id] } }));
    }
    expect((await api(key, "/v1/domains/adm.test")).status).toBe(200);
  });

  it("ends a deployment-wide key when its maker is no longer an owner", async () => {
    const olga = await json<User>(web("/v1/users", { method: "POST", body: { email: "olga@outside.test", role: "owner" } }));
    const key = await apiKey("olga@outside.test", { scope_type: "deployment", permissions: ["manage"] });
    expect((await api(key, "/v1/users")).status).toBe(200);
    await json(web(`/v1/users/${olga.id}`, { method: "PATCH", body: { role: "member" } }));
    expect((await api(key, "/v1/users")).status).toBe(401);
  });

  it("ends the keys and webhooks of a person who is removed", async () => {
    const carl = await json<User>(
      web("/v1/users", { method: "POST", body: { email: "carl@outside.test", role: "member", mailbox_ids: [team.id] } }),
    );
    const key = await apiKey("carl@outside.test", { scope_type: "mailbox", scope_id: team.id, permissions: ["read"] });
    const hook = await json<CreateWebhookResponse>(
      web("/v1/webhooks", {
        method: "POST",
        as: "carl@outside.test",
        body: { url: "https://hooks.test/carl", scope_type: "mailbox", scope_id: team.id, events: ["message.received"] },
      }),
    );
    const hookIds = async () => (await matchingWebhooks(platform.db, "message.received", team.id, [adm.id])).map((w) => w.id);
    expect((await api(key, `/v1/mailboxes/${team.id}/folders`)).status).toBe(200);
    expect(await hookIds()).toContain(hook.webhook.id);

    expect((await web(`/v1/users/${carl.id}`, { method: "DELETE" })).status).toBe(204);
    expect((await api(key, `/v1/mailboxes/${team.id}/folders`)).status).toBe(401);
    expect(await hookIds()).not.toContain(hook.webhook.id);
  });

  it("makes a webhook registered with an API key stand for the key's maker", async () => {
    const key = await apiKey(DANA, { scope_type: "domain", scope_id: adm.id, permissions: ["read", "manage"] });
    const hook = await json<CreateWebhookResponse>(
      api(key, "/v1/webhooks", {
        method: "POST",
        body: { url: "https://hooks.test/dana", scope_type: "domain", scope_id: adm.id, events: ["message.received"] },
      }),
    );
    const row = await platform.db.query.webhooks.findFirst({ where: (w, { eq }) => eq(w.id, hook.webhook.id) });
    expect(row?.created_by).toBe(dana.id);
    const hookIds = async () => (await matchingWebhooks(platform.db, "message.received", team.id, [adm.id])).map((w) => w.id);
    expect(await hookIds()).toContain(hook.webhook.id);
    // Another domain's events do not reach it.
    expect((await matchingWebhooks(platform.db, "message.received", alice.id, ["dom_other"])).map((w) => w.id)).not.toContain(
      hook.webhook.id,
    );
    await json(web(`/v1/users/${dana.id}`, { method: "PATCH", body: { role: "member" } }));
    try {
      expect(await hookIds()).not.toContain(hook.webhook.id);
    } finally {
      await json(web(`/v1/users/${dana.id}`, { method: "PATCH", body: { role: "domain_admin", domain_ids: [adm.id] } }));
    }
  });
});

describe("login throttling", () => {
  const PROXY_V4 = "203.0.113.10";
  let password: string;

  beforeAll(async () => {
    await saveSettings(platform, { [SETTING.proxyIpv4]: PROXY_V4, [SETTING.proxyIpv6]: "2001:db8:aa::10" });
    password = await appPassword(BOB, alice.id);
  });

  it("believes client_ip only from the proxy's own server", async () => {
    // Someone else names a victim's address as theirs.
    let last = 0;
    for (let i = 0; i < 11; i++) {
      last = (await login("alice@example.com", "wrong", { ip: "198.51.100.66", client: "192.0.2.77" })).status;
    }
    expect(last).toBe(429);
    // The victim, through the proxy, is not locked out; the one who failed is.
    expect((await login("alice@example.com", password, { ip: PROXY_V4, client: "192.0.2.77" })).status).toBe(200);
    expect((await login("alice@example.com", password, { ip: "198.51.100.66", client: "192.0.2.77" })).status).toBe(429);
  });

  it("never keeps the right password out because of wrong ones from elsewhere", async () => {
    // One machine names a different client each time: only the count for the address fills.
    const address = "alice@example.com";
    const forget = () => env.DB.prepare("DELETE FROM throttle WHERE key = ?").bind(`login:addr:${address}`).run();
    await forget();
    for (let i = 1; i <= 100; i++) {
      expect((await login(address, "wrong", { ip: "198.51.100.90", client: `10.9.0.${i}` })).status).toBe(401);
    }
    try {
      // More wrong passwords are turned away, from any client.
      expect((await login(address, "wrong", { ip: "198.51.100.90", client: "10.9.9.9" })).status).toBe(429);
      expect((await login(address, "wrong", { ip: PROXY_V4, client: "192.0.2.60" })).status).toBe(429);
      // The address's own mail apps still get in: through the proxy, and directly.
      expect((await login(address, password, { ip: PROXY_V4, client: "192.0.2.61" })).status).toBe(200);
      expect((await login(address, password, { ip: "198.51.100.91" })).status).toBe(200);
    } finally {
      await forget();
    }
  });

  const throttleKeys = async () =>
    (await env.DB.prepare("SELECT key FROM throttle").all<{ key: string }>()).results.map((r) => r.key);

  it("counts the proxy's mail apps each on their own, with nothing against the proxy as a whole", async () => {
    expect((await login("nobody@example.com", "wrong", { ip: PROXY_V4, client: "192.0.2.90" })).status).toBe(401);
    const keys = await throttleKeys();
    expect(keys).toContain("login:ip:192.0.2.90");
    expect(keys.some((k) => k.includes(PROXY_V4))).toBe(false);
  });

  it("knows the proxy by any address in its IPv6 /64, and counts IPv6 clients by /64", async () => {
    const proxy = "2001:DB8:AA:0:0:0:0:10";
    for (let i = 1; i <= 10; i++) {
      expect((await login("v6@example.com", "wrong", { ip: proxy, client: `2001:db8:1:2::${i}` })).status).toBe(401);
    }
    expect((await login("v6@example.com", "wrong", { ip: proxy, client: "2001:db8:1:2:ffff::1" })).status).toBe(429);
    expect((await login("v6@example.com", "wrong", { ip: proxy, client: "2001:db8:1:3::1" })).status).toBe(401);
    // Another address of the proxy's block is the proxy too: its client shares the count it has through the IPv4 address.
    for (let i = 0; i < 10; i++) {
      expect((await login("v6b@example.com", "wrong", { ip: "2001:db8:aa::99", client: "192.0.2.120" })).status).toBe(401);
    }
    expect((await login("v6b@example.com", "wrong", { ip: PROXY_V4, client: "192.0.2.120" })).status).toBe(429);
  });

  it("does not lock every mail app out when the proxy is not recognised", async () => {
    // The proxy reaches the API from an address no one entered for it, such as its IPv6 address
    // on a server whose IPv4 address alone was given.
    const unknown = "2001:db8:bb::5";
    for (let i = 0; i < 35; i++) {
      expect((await login("many@example.com", "wrong", { ip: unknown, client: `192.0.2.${150 + i}` })).status).toBe(401);
    }
    expect((await login("alice@example.com", password, { ip: unknown, client: "192.0.2.149" })).status).toBe(200);
    // One stale phone locks out only itself.
    for (let i = 0; i < 10; i++) {
      expect((await login("alice@example.com", "stale", { ip: unknown, client: "192.0.2.200" })).status).toBe(401);
    }
    expect((await login("alice@example.com", password, { ip: unknown, client: "192.0.2.200" })).status).toBe(429);
    expect((await login("alice@example.com", password, { ip: unknown, client: "192.0.2.201" })).status).toBe(200);
    // The sender as a whole has the room a proxy needs, and a limit.
    expect(await throttleKeys()).toContain("login:conn:2001:db8:bb:0::/64");
  });

  it("lets logins that work at the same moment all through", async () => {
    const statuses = await Promise.all(
      Array.from({ length: 15 }, async () => (await login("alice@example.com", password, { ip: PROXY_V4, client: "192.0.2.88" })).status),
    );
    expect(statuses.every((s) => s === 200)).toBe(true);
  });

  it("does not count a login that works", async () => {
    const from = { ip: PROXY_V4, client: "192.0.2.91" };
    for (let i = 0; i < 9; i++) expect((await login("alice@example.com", "wrong", from)).status).toBe(401);
    expect((await login("alice@example.com", password, from)).status).toBe(200);
    expect((await login("alice@example.com", "wrong", from)).status).toBe(401);
    expect((await login("alice@example.com", "wrong", from)).status).toBe(429);
  });

  it("refuses a client_ip that is not a string", async () => {
    expect((await login("alice@example.com", password, { ip: PROXY_V4, client: 12345 })).status).toBe(400);
  });
});

describe("webhooks", () => {
  it("need the read permission for message events", async () => {
    const manageOnly = await apiKey(DANA, { scope_type: "domain", scope_id: adm.id, permissions: ["manage"] });
    const body = { url: "https://hooks.test/x", scope_type: "domain", scope_id: adm.id, events: ["message.received"] };
    expect((await api(manageOnly, "/v1/webhooks", { method: "POST", body })).status).toBe(403);
  });

  it("check the scope a deployment-wide key names", async () => {
    const key = await apiKey("owner@example.com", { scope_type: "deployment", permissions: ["read", "manage"] });
    const create = (scope: Record<string, unknown>) =>
      api(key, "/v1/webhooks", { method: "POST", body: { url: "https://hooks.test/y", events: ["message.received"], ...scope } });
    expect((await create({ scope_type: "galaxy" })).status).toBe(400);
    expect((await create({})).status).toBe(400);
    expect((await create({ scope_type: "mailbox", scope_id: "mbx_missing" })).status).toBe(400);
    expect((await create({ scope_type: "domain" })).status).toBe(400);
    expect((await create({ scope_type: "mailbox", scope_id: team.id })).status).toBe(201);
  });
});

describe("sending limits", () => {
  it("keep a mailbox's daily limit within the deployment's bounds, with 0 for receive only", async () => {
    const patch = (body: unknown, as?: string) => web(`/v1/mailboxes/${team.id}`, { method: "PATCH", as, body });
    expect((await patch({ daily_send_limit: 1_000_000 }, DANA)).status).toBe(400);
    expect((await patch({ daily_send_limit: -1 }, DANA)).status).toBe(400);
    expect((await patch({ daily_send_limit: 0 }, DANA)).status).toBe(200);
    expect((await patch({ daily_send_limit: 2000 }, DANA)).status).toBe(200);
    const create = await web("/v1/mailboxes", {
      method: "POST",
      as: DANA,
      body: { display_name: "Bulk", address: "bulk@adm.test", daily_send_limit: 10_000_000 },
    });
    expect(create.status).toBe(400);
  });

  it("let only the owner raise a quota past the mailbox's own or the default", async () => {
    const patch = (body: unknown, as?: string) => web(`/v1/mailboxes/${team.id}`, { method: "PATCH", as, body });
    await json(web("/v1/defaults", { method: "PUT", body: { mailbox_quota_bytes: 500_000_000 } }));
    try {
      expect((await patch({ quota_bytes: 1_000_000_000 })).status).toBe(200);
      expect((await patch({ quota_bytes: null }, DANA)).status).toBe(403);
      expect((await patch({ quota_bytes: 0 }, DANA)).status).toBe(400);
      expect((await patch({ quota_bytes: 2_000_000_000 }, DANA)).status).toBe(403);
      expect((await patch({ quota_bytes: 1_000_000_000 }, DANA)).status).toBe(200);
      expect((await patch({ quota_bytes: 800_000_000 }, DANA)).status).toBe(200);
      // Lowered, it does not go back up but by the owner, though up to the default it may.
      expect((await patch({ quota_bytes: 1_000_000_000 }, DANA)).status).toBe(403);
      expect((await patch({ quota_bytes: 300_000_000 }, DANA)).status).toBe(200);
      expect((await patch({ quota_bytes: 500_000_000 }, DANA)).status).toBe(200);
      const create = (quota: number) =>
        web("/v1/mailboxes", { method: "POST", as: DANA, body: { display_name: "Q", address: `q${quota}@adm.test`, quota_bytes: quota } });
      expect((await create(2_000_000_000)).status).toBe(403);
      expect((await create(100_000_000)).status).toBe(201);
      // Unlimited, only the owner makes it; from there anything is a cut.
      expect((await patch({ quota_bytes: null })).status).toBe(200);
      expect((await patch({ quota_bytes: null, display_name: "Team B" }, DANA)).status).toBe(200);
      expect((await patch({ quota_bytes: 5_000_000_000_000 }, DANA)).status).toBe(200);
    } finally {
      await json(web("/v1/defaults", { method: "PUT", body: { mailbox_quota_bytes: null } }));
    }
  });
});

describe("Access tokens", () => {
  const b64 = (v: unknown) => btoa(JSON.stringify(v)).replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");

  it("refuse malformed tokens with a 401", async () => {
    const team = "team.cloudflareaccess.com";
    await expect(verifyAccessToken(`${b64(null)}.${b64({})}.c2ln`, team, "aud")).rejects.toMatchObject({ status: 401 });
    await expect(verifyAccessToken(`${b64({ alg: "RS256", kid: "k" })}.${b64(7)}.c2ln`, team, "aud")).rejects.toMatchObject({
      status: 401,
    });
    // A signature that is not base64url is refused before any signing key is fetched.
    await expect(verifyAccessToken(`${b64({ alg: "RS256", kid: "k" })}.${b64({})}.%%%`, team, "aud")).rejects.toMatchObject({
      status: 401,
    });
  });

  it("answer a malformed token on the web hostname with a 401", async () => {
    invalidateConfig();
    const bindings = { DEV_AUTH_EMAIL: undefined, ACCESS_TEAM_DOMAIN: "team.cloudflareaccess.com", ACCESS_AUD: "aud" };
    const res = await fetchApp(
      new Request(`${WEB}/v1/me`, { headers: { "Cf-Access-Jwt-Assertion": `${b64(null)}.${b64({})}.c2ln` } }),
      { ...appEnv, ...bindings },
    );
    invalidateConfig();
    expect(res.status).toBe(401);
  });
});

describe("domain setup through the Cloudflare API", () => {
  const calls: CloudflareCall[] = [];
  let zoneLookup: "fails" | "works" = "works";
  let routing: Response | null = null;
  let sending: Response | null = null;
  const withToken = { FLAREMAIL_CF_API_TOKEN: "cf-token", CF_ACCOUNT_ID: "acc_1" };

  // Method, a test of the path, and the answer. The first route that matches answers.
  const routes: [string, (path: string) => boolean, () => Response][] = [
    [
      "GET",
      (p) => zoneLookup === "fails" && p.startsWith("/zones?name="),
      () => cfError(403, { code: 9109, message: "Unauthorized to access requested resource" }),
    ],
    ["GET", (p) => p.includes("/dns_records"), () => ok([])],
    ["GET", (p) => p.startsWith("/zones/zone_1/email/routing/rules?"), () => ok([])],
    ["POST", (p) => p === "/zones/zone_1/email/routing/dns", () => routing?.clone() ?? ok([])],
    ["POST", (p) => p === "/zones/zone_1/email/sending/subdomains", () => sending?.clone() ?? ok({ id: "sub_1" })],
    ["GET", (p) => p === "/zones/zone_1/email/sending/subdomains", () => ok([{ id: "sub_9", name: "news.example.com" }])],
    ["PATCH", (p) => p.startsWith("/zones/zone_1/email/sending/subdomains/"), () => ok({})],
  ];
  stubCloudflare(calls, (method, path) => routes.find(([m, matches]) => m === method && matches(path))?.[2]());

  const domain = (name: string): DomainRow => ({
    id: `dom_${name}`,
    name,
    zone_id: null,
    zone_name: null,
    status: "pending",
    catch_all_mailbox_id: null,
    setup: [],
    warnings: [],
    sending_subdomain_id: null,
    created_at: Date.now(),
  });
  const run = (name: string) => runDomainSetup(cloudflarePlatform({ ...appEnv, ...withToken }), domain(name));
  const step = (out: Awaited<ReturnType<typeof run>>, name: string) => out.setup.find((s) => s.step === name);

  it("does not take a missing thing for one that is already there", async () => {
    routing = cfError(400, { code: 1003, message: "Zone does not exist" });
    const out = await run("news.example.com");
    routing = null;
    expect(step(out, "enable_routing")).toMatchObject({ status: "failed" });
    expect(out.status).toBe("error");
  });

  it("takes a step that says it is already on for done, whatever 4xx it comes with", async () => {
    routing = cfError(422, { code: 2005, message: "Email Routing is already enabled for this zone" });
    const unprocessable = await run("news.example.com");
    routing = Response.json({ success: false, errors: [{ code: 2005, message: "Already enabled." }], result: null });
    const failedBody = await run("news.example.com");
    routing = cfError(404, { code: 1003, message: "Zone does not exist" });
    const missing = await run("news.example.com");
    routing = null;
    expect(step(unprocessable, "enable_routing")).toMatchObject({ status: "done", detail: "Already enabled." });
    expect(step(failedBody, "enable_routing")).toMatchObject({ status: "done", detail: "Already enabled." });
    expect(step(missing, "enable_routing")).toMatchObject({ status: "failed" });
  });

  it("takes sending that is already on for done", async () => {
    sending = cfError(409, { code: 2032, message: "Sending subdomain conflict" });
    const conflict = await run("news.example.com");
    sending = cfError(400, { code: 2031, message: "This subdomain already exists" });
    const exists = await run("news.example.com");
    sending = cfError(400, { code: 1003, message: "Zone does not exist" });
    const missing = await run("news.example.com");
    sending = null;
    expect(step(conflict, "enable_sending")).toMatchObject({ status: "done", detail: "Already enabled." });
    expect(conflict.sending_subdomain_id).toBe("sub_9");
    expect(step(exists, "enable_sending")).toMatchObject({ status: "done" });
    expect(step(missing, "enable_sending")).toMatchObject({ status: "failed" });
  });

  it("keeps a domain whose zone could not be looked up, so setup can run again", async () => {
    zoneLookup = "fails";
    const added = await web("/v1/domains", { method: "POST", body: { name: "lists.example.com", mode: "api" }, bindings: withToken });
    zoneLookup = "works";
    expect(added.status).toBe(201);
    const failed = (await added.json()) as Domain;
    expect(failed.status).toBe("error");
    expect(failed.setup.find((s) => s.step === "check_zone")).toMatchObject({ status: "failed" });

    const again = await json<Domain>(web(`/v1/domains/${failed.id}/setup`, { method: "POST", body: { mode: "api" }, bindings: withToken }));
    expect(again.setup.find((s) => s.step === "check_zone")).toMatchObject({ status: "done" });
    expect(again.status).toBe("active");
  });
});

describe("admin lists past D1's 100 bound parameters", () => {
  const COUNT = 120;

  beforeAll(async () => {
    const d = platform.db;
    const now = Date.now();
    const many = Array.from({ length: COUNT }, (_, i) => String(i).padStart(3, "0"));
    await d.batch([
      d.insert(domains).values({ id: `dom_bulk${many[0]}`, name: `bulk${many[0]}.test`, created_at: now }),
      ...many.slice(1).map((n) => d.insert(domains).values({ id: `dom_bulk${n}`, name: `bulk${n}.test`, created_at: now })),
      ...many.map((n) => d.insert(users).values({ id: `usr_bulk${n}`, email: `p${n}@outside.test`, role: "member", created_at: now })),
      // Dana administers every one of them.
      ...many.map((n) => d.insert(domainAdmins).values({ user_id: dana.id, domain_id: `dom_bulk${n}` })),
    ]);
    for (const n of many.slice(0, 3)) {
      await json(web("/v1/addresses", { method: "POST", body: { address: `info@bulk${n}.test`, mailbox_ids: [team.id] } }));
    }
  });

  it("lists every user for the owner", async () => {
    const list = await json<Page<User>>(web("/v1/users"));
    expect(list.items.length).toBeGreaterThan(COUNT);
  });

  it("lists every domain and address for the owner, and for an administrator of them all", async () => {
    for (const as of [undefined, DANA]) {
      const list = await json<Page<Domain>>(web("/v1/domains", { as }));
      const names = list.items.map((x) => x.name);
      expect(names.filter((n) => n.startsWith("bulk"))).toHaveLength(COUNT);
      expect(names).toEqual([...names].sort());
      const addresses = (await json<Page<{ address: string }>>(web("/v1/addresses", { as }))).items.map((a) => a.address);
      expect(addresses).toEqual(expect.arrayContaining(["info@bulk000.test", "info@bulk002.test", "team@adm.test"]));
    }
    expect(ids(await json<Page<Mailbox>>(web("/v1/mailboxes?scope=admin", { as: DANA })))).toContain(team.id);
  });

  it("matches webhooks for a mailbox on many domains", async () => {
    const domainIds = Array.from({ length: COUNT }, (_, i) => `dom_bulk${String(i).padStart(3, "0")}`);
    await platform.db
      .insert(webhooks)
      .values({
        id: "whk_bulk",
        scope_type: "domain",
        scope_id: domainIds[COUNT - 1]!,
        url: "https://hooks.test/bulk",
        signing_secret: "s",
        events: ["message.received"],
        created_by: me.user!.id,
        created_at: Date.now(),
      });
    const found = await matchingWebhooks(platform.db, "message.received", team.id, domainIds);
    expect(found.map((w) => w.id)).toContain("whk_bulk");
  });
});
