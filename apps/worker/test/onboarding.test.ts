// Onboarding a new deployment on its workers.dev address, with the Cloudflare
// API answered by a stub. Storage is shared by the tests in this file, so they
// build on each other: connect, set up, finish.

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type {
  DeploymentDefaults,
  DomainCheck,
  Mailbox,
  OnboardingStatus,
  OnboardingStepResult,
  User,
} from "@flaremail/api";
import { app } from "../src/http/app";
import type { AppEnv } from "../src/env";
import { invalidateConfig } from "../src/config";

// Renamed when deployed, as the Deploy button allows.
const HOST = "https://flaremail-demo.acme.workers.dev";
const TOKEN = "cf-token-for-tests";
const ACCOUNT = "acc_1";
const withToken = { ...(env as unknown as AppEnv), FLAREMAIL_CF_API_TOKEN: TOKEN, WEB_HOSTNAME: "", DEV_AUTH_EMAIL: undefined };

let cookie = "";

async function call(
  path: string,
  init: { method?: string; body?: unknown; cookie?: string | null; origin?: string | null; host?: string } = {},
): Promise<Response> {
  const headers: Record<string, string> = {};
  const c = init.cookie === undefined ? cookie : init.cookie;
  if (c) headers.Cookie = c;
  const origin = init.origin === undefined ? HOST : init.origin;
  if (origin) headers.Origin = origin;
  let body: BodyInit | undefined;
  if (init.body !== undefined) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(init.body);
  }
  const ctx = createExecutionContext();
  const res = await app.fetch(
    new Request(`${init.host ?? HOST}${path}`, { method: init.method ?? "GET", headers, body, redirect: "manual" }),
    withToken,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  return res;
}

async function json<T>(res: Response | Promise<Response>): Promise<T> {
  const r = await res;
  const text = await r.text();
  if (!r.ok) throw new Error(`${r.status}: ${text}`);
  return JSON.parse(text) as T;
}

// ---------------------------------------------------------------- the Cloudflare API stub

interface Call {
  method: string;
  path: string;
  body: unknown;
}
const calls: Call[] = [];
const ok = (result: unknown) => Response.json({ success: true, errors: [], result });

function cloudflare(method: string, path: string): Response {
  if (method === "GET" && path.startsWith("/accounts?")) return ok([{ id: ACCOUNT, name: "Acme" }]);
  if (method === "GET" && path.startsWith("/zones?name=example.com")) {
    return ok([{ id: "zone_1", name: "example.com", status: "active", account: { id: ACCOUNT, name: "Acme" } }]);
  }
  if (method === "GET" && path.startsWith("/zones?name=")) return ok([]);
  if (method === "GET" && path.startsWith("/zones?")) {
    return ok([{ id: "zone_1", name: "example.com", status: "active", account: { id: ACCOUNT, name: "Acme" } }]);
  }
  if (method === "GET" && path.includes("/dns_records?type=MX")) return ok([{ type: "MX", name: "example.com", content: "mx.other.test" }]);
  if (method === "GET" && path.includes("/dns_records")) return ok([]);
  if (method === "GET" && path === `/accounts/${ACCOUNT}/workers/scripts/flaremail-demo/settings`) return ok({ bindings: [] });
  if (method === "GET" && path.startsWith(`/accounts/${ACCOUNT}/workers/domains`)) return ok([]);
  if (method === "PUT" && path === `/accounts/${ACCOUNT}/workers/domains`) return ok({ id: "wd_1" });
  if (method === "GET" && path.startsWith(`/accounts/${ACCOUNT}/queues`)) return ok([]);
  if (method === "GET" && path === `/accounts/${ACCOUNT}/access/organizations`) {
    return ok({ auth_domain: "acme.cloudflareaccess.com", name: "acme" });
  }
  if (method === "POST" && path === `/accounts/${ACCOUNT}/access/policies`) return ok({ id: "pol_1" });
  if (method === "PUT" && path === `/accounts/${ACCOUNT}/access/policies/pol_1`) return ok({ id: "pol_1" });
  if (method === "POST" && path === `/accounts/${ACCOUNT}/access/apps`) return ok({ id: "app_1", aud: "aud-123" });
  if (method === "GET" && path === `/accounts/${ACCOUNT}/access/identity_providers`) return ok([]);
  if (method === "POST" && path === `/accounts/${ACCOUNT}/access/identity_providers`) return ok({ id: "idp_1" });
  return Response.json({ success: false, errors: [{ code: 7003, message: `stub: no route ${method} ${path}` }], result: null }, { status: 404 });
}

beforeAll(() => {
  invalidateConfig();
  const real = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const req = new Request(input, init);
    const url = new URL(req.url);
    if (url.hostname !== "api.cloudflare.com") return real(input, init);
    const path = url.pathname.replace("/client/v4", "") + url.search;
    const text = await req.text();
    calls.push({ method: req.method, path, body: text ? JSON.parse(text) : undefined });
    return cloudflare(req.method, path);
  });
});

afterAll(() => {
  vi.restoreAllMocks();
  invalidateConfig();
});

// ---------------------------------------------------------------- tests

describe("before setup", () => {
  it("sends the workers.dev address to the onboarding page", async () => {
    const res = await call("/", { cookie: null });
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe("/onboarding");
  });

  it("says where setup stands without telling a stranger anything else", async () => {
    const s = await json<OnboardingStatus>(call("/v1/onboarding", { cookie: null }));
    expect(s).toMatchObject({ complete: false, token_set: true, connected: false, setup: null });
  });

  it("does not let a stranger act as the owner", async () => {
    expect((await call("/v1/domains", { cookie: null })).status).toBe(401);
    expect((await call("/v1/domains", { cookie: "flaremail_setup=guess" })).status).toBe(401);
  });

  it("refuses a token that is not the deployed one", async () => {
    const res = await call("/v1/onboarding/session", { method: "POST", body: { token: "wrong" }, cookie: null });
    expect(res.status).toBe(403);
  });

  it("starts a session for the token the Worker was deployed with", async () => {
    const res = await call("/v1/onboarding/session", { method: "POST", body: { token: TOKEN }, cookie: null });
    expect(res.status).toBe(200);
    const setCookie = res.headers.get("Set-Cookie")!;
    expect(setCookie).toMatch(/^flaremail_setup=[^;]+; Path=\/; Max-Age=86400; HttpOnly; SameSite=Strict; Secure$/);
    cookie = setCookie.split(";")[0]!;
    const s = (await res.json()) as OnboardingStatus;
    expect(s.connected).toBe(true);
    expect(s.setup?.account).toEqual({ id: ACCOUNT, name: "Acme" });
    expect(s.setup?.worker_name).toBe("flaremail-demo");
    expect(s.setup?.zero_trust?.team_domain).toBe("acme.cloudflareaccess.com");
    expect(s.setup?.token_checks.every((c) => c.ok)).toBe(true);
  });

  it("refuses the session's changes from another site", async () => {
    const res = await call("/v1/onboarding/owner", { method: "PUT", body: { email: "x@y.test" }, origin: "https://evil.test" });
    expect(res.status).toBe(403);
  });
});

describe("setting up", () => {
  let owner: User;
  let mailbox: Mailbox;

  it("records the owner, and changes their address when asked again", async () => {
    await json<User>(call("/v1/onboarding/owner", { method: "PUT", body: { email: "First@Outside.test" } }));
    owner = await json<User>(call("/v1/onboarding/owner", { method: "PUT", body: { email: "boss@outside.test" } }));
    expect(owner).toMatchObject({ email: "boss@outside.test", role: "owner" });
    const users = await json<{ items: User[] }>(call("/v1/users"));
    expect(users.items.map((u) => u.email)).toEqual(["boss@outside.test"]);
  });

  it("checks a domain before setting it up", async () => {
    const check = await json<DomainCheck>(call("/v1/onboarding/domain-check?name=example.com"));
    expect(check.zone_name).toBe("example.com");
    expect(check.problems[0]).toContain("mx.other.test");
    const missing = await json<DomainCheck>(call("/v1/onboarding/domain-check?name=nowhere.test"));
    expect(missing.problems[0]).toContain("No zone");
  });

  it("stores defaults, and gives new mailboxes the mailbox defaults", async () => {
    const saved = await json<DeploymentDefaults>(
      call("/v1/defaults", {
        method: "PUT",
        body: { theme: "light", background: "aurora", density: "compact", inbox_tabs: ["social"], mailbox_quota_bytes: 5e9, mailbox_daily_send_limit: 200 },
      }),
    );
    expect(saved).toMatchObject({ theme: "light", background: "aurora", density: "compact", inbox_tabs: ["social"], show_images: true });
    expect((await call("/v1/defaults", { method: "PUT", body: { density: "roomy" } })).status).toBe(400);

    await json(call("/v1/domains", { method: "POST", body: { name: "example.com", mode: "manual" } }));
    mailbox = await json<Mailbox>(
      call("/v1/mailboxes", { method: "POST", body: { display_name: "Boss", address: "boss@example.com", user_ids: [owner.id] } }),
    );
    expect(mailbox).toMatchObject({ quota_bytes: 5e9, daily_send_limit: 200 });
  });

  it("administers but opens no mail", async () => {
    expect((await call(`/v1/mailboxes/${mailbox.id}/messages?folder=inbox`)).status).toBe(403);
    expect((await call("/v1/webhooks")).status).toBe(403);
  });

  it("puts the web inbox on a hostname of the owner's", async () => {
    const workersDev = await call("/v1/onboarding/hostname-check?hostname=mail.acme.workers.dev");
    expect(((await workersDev.json()) as { problems: string[] }).problems[0]).toContain("workers.dev");
    const res = await json<OnboardingStepResult>(
      call("/v1/onboarding/web-address", { method: "POST", body: { hostname: "Mail.Example.com" } }),
    );
    expect(res.done).toBe(true);
    const attach = calls.find((c) => c.method === "PUT" && c.path === `/accounts/${ACCOUNT}/workers/domains`);
    // The Worker's own name, from its workers.dev address: a Worker called "flaremail" may not exist.
    expect(attach?.body).toEqual({ hostname: "mail.example.com", service: "flaremail-demo", zone_id: "zone_1" });
  });

  it("refuses to finish before sign-in is set up", async () => {
    expect((await call("/v1/onboarding/finish", { method: "POST", body: {} })).status).toBe(400);
  });

  it("sets up Access with a policy listing every person, and turns on one-time PIN", async () => {
    await json<User>(call("/v1/users", { method: "POST", body: { email: "ann@outside.test", role: "member" } }));
    const res = await json<OnboardingStepResult>(call("/v1/onboarding/access", { method: "POST", body: {} }));
    expect(res.detail).toContain("acme.cloudflareaccess.com");
    expect(res.detail).toContain("One-time PIN is now on");
    const policy = calls.find((c) => c.method === "POST" && c.path.endsWith("/access/policies"));
    const include = (policy?.body as { decision: string; include: { email: { email: string } }[] }).include;
    expect(policy?.body).toMatchObject({ decision: "allow" });
    expect(include.map((r) => r.email.email).sort()).toEqual(["ann@outside.test", "boss@outside.test"]);
    const accessApp = calls.find((c) => c.method === "POST" && c.path.endsWith("/access/apps"));
    expect(accessApp?.body).toMatchObject({
      type: "self_hosted",
      domain: "mail.example.com",
      same_site_cookie_attribute: "lax",
      http_only_cookie_attribute: true,
      policies: [{ id: "pol_1", precedence: 1 }],
    });
  });

  it("keeps the policy in step when people are added", async () => {
    const before = calls.length;
    await json<User>(call("/v1/users", { method: "POST", body: { email: "bob@outside.test", role: "member" } }));
    const sync = calls.slice(before).find((c) => c.method === "PUT" && c.path.endsWith("/access/policies/pol_1"));
    expect((sync?.body as { include: unknown[] }).include).toHaveLength(3);
  });
});

describe("finishing", () => {
  it("closes onboarding and hands over to the web inbox", async () => {
    const res = await call("/v1/onboarding/finish", { method: "POST", body: {} });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ web_url: "https://mail.example.com/" });
    expect(res.headers.get("Set-Cookie")).toMatch(/^flaremail_setup=; Path=\/; Max-Age=0;/);
  });

  it("serves only the API on workers.dev afterwards", async () => {
    expect(await json(call("/", { cookie: null }))).toEqual({ name: "flaremail", api: "/v1" });
    expect((await call("/onboarding", { cookie: null })).status).toBe(404);
    // Only the brand, for setup's last page.
    expect((await call("/flaremail-mark.png", { cookie: null })).status).toBe(200);
    expect((await call("/v1/domains")).status).toBe(401);
    const s = await json<OnboardingStatus>(call("/v1/onboarding", { cookie: null }));
    expect(s).toMatchObject({ complete: true, connected: false, web_url: "https://mail.example.com/" });
    const again = await call("/v1/onboarding/session", { method: "POST", body: { token: TOKEN }, cookie: null });
    expect(again.status).toBe(409);
  });

  it("asks for Access on the web hostname", async () => {
    const res = await call("/v1/me", { host: "https://mail.example.com", cookie: null, origin: null });
    expect(res.status).toBe(401);
  });
});
