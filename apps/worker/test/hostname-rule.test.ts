// The hostname rule (docs/system-design.md, 8.1): the web hostname takes only the Access token,
// for its files as for the API, and refuses cross-site changes; every other hostname takes only
// `Authorization: Bearer`, with the few routes that need no credential, and serves the API.
// Storage is shared by the tests in this file.

import { beforeAll, describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import type { CreateApiKeyResponse, Mailbox } from "@flaremail/api";
import type { Bindings } from "../src/cloudflare/bindings";
import { invalidateConfig } from "@flaremail/core/config";
import { aliceMailbox, API, fetchApp, json, WEB, web } from "./helpers";
import { personTag } from "@flaremail/core/lib/person";

const appEnv = env as unknown as Bindings;

let alice: Mailbox;
let apiKey: string;
let agentKey: string;

beforeAll(async () => {
  // The owner's first sign-in finishes setup, so API hostnames stop offering onboarding.
  ({ mailbox: alice } = await aliceMailbox());
  const key = async (kind: "api" | "mcp") =>
    (
      await json<CreateApiKeyResponse>(
        web("/v1/api-keys", { method: "POST", body: { label: kind, kind, scope_type: "mailbox", scope_id: alice.id, permissions: ["read"] } }),
      )
    ).key;
  apiKey = await key("api");
  agentKey = await key("mcp");
});

/** A request with these headers, to the web hostname (WEB) or an API hostname (API). */
function request(url: string, init: { method?: string; headers?: Record<string, string>; bindings?: Partial<Bindings> } = {}) {
  return fetchApp(new Request(url, { method: init.method ?? "GET", headers: init.headers, redirect: "manual" }), {
    ...appEnv,
    ...init.bindings,
  });
}

const errorText = async (res: Response) => ((await res.json()) as { error: { message: string } }).error.message;

describe("the web hostname", () => {
  /** Access is configured, and there is no signing in as DEV_AUTH_EMAIL. */
  const withAccess = { DEV_AUTH_EMAIL: undefined, ACCESS_TEAM_DOMAIN: "team.cloudflareaccess.com", ACCESS_AUD: "aud" };

  it("refuses everything, its files included, without an Access token", async () => {
    invalidateConfig();
    try {
      for (const path of ["/", "/favicon.svg", "/mbx_1/inbox", "/v1/me", "/mcp", "/v1/sessions", "/v1/onboarding/session"]) {
        const res = await request(`${WEB}${path}`, { bindings: withAccess });
        expect(res.status, path).toBe(401);
        expect(await errorText(res)).toBe("Sign in through Cloudflare Access.");
      }
      // A bearer credential counts for nothing here.
      for (const token of [apiKey, agentKey]) {
        const res = await request(`${WEB}/v1/me`, { headers: { Authorization: `Bearer ${token}` }, bindings: withAccess });
        expect(res.status).toBe(401);
      }
      // Nor does a token that is not Access's.
      const forged = await request(`${WEB}/v1/me`, { headers: { "Cf-Access-Jwt-Assertion": apiKey }, bindings: withAccess });
      expect(forged.status).toBe(401);
      expect(await errorText(forged)).toBe("Malformed Access token.");
    } finally {
      invalidateConfig();
    }
  });

  it("refuses everything while Access is not configured", async () => {
    invalidateConfig();
    try {
      const res = await request(`${WEB}/`, { bindings: { DEV_AUTH_EMAIL: undefined } });
      expect(res.status).toBe(503);
    } finally {
      invalidateConfig();
    }
  });

  it("refuses changes and WebSocket upgrades that do not come from its own pages", async () => {
    const post = (origin?: string) => request(`${WEB}/v1/folders-nowhere`, { method: "POST", headers: origin ? { Origin: origin } : {} });
    for (const res of [await post("https://evil.test"), await post(), await post("http://localhost:5173")]) {
      expect(res.status).toBe(403);
      expect(await errorText(res)).toBe("Cross-site request refused.");
    }
    // The page's own changes reach the API, which knows no such endpoint.
    expect((await post(WEB)).status).toBe(404);
    // Reading needs no Origin, but opening live updates does.
    expect((await request(`${WEB}/v1/me`, { headers: { Origin: "https://evil.test" } })).status).toBe(200);
    const upgrade = await request(`${WEB}/v1/mailboxes/${alice.id}/live`, { headers: { Upgrade: "websocket", Origin: "https://evil.test" } });
    expect(upgrade.status).toBe(403);
    expect(await errorText(upgrade)).toBe("Cross-site request refused.");
    const noOrigin = await request(`${WEB}/v1/mailboxes/${alice.id}/live`, { headers: { Upgrade: "WebSocket" } });
    expect(noOrigin.status).toBe(403);
    // Checked before the MCP endpoint and the routes kept for other hostnames.
    expect((await request(`${WEB}/mcp`, { method: "POST", headers: { Origin: "https://evil.test" } })).status).toBe(403);
    expect((await request(`${WEB}/v1/sessions`, { method: "POST" })).status).toBe(403);
    expect(await errorText(await request(`${WEB}/v1/sessions`, { method: "POST" }))).toBe("Cross-site request refused.");
  });

  it("sends AI agents, the proxy's sessions and setup to the hostnames they belong on", async () => {
    const mcp = await request(`${WEB}/mcp`, { method: "POST", headers: { Origin: WEB, Authorization: `Bearer ${agentKey}` } });
    expect(mcp.status).toBe(404);
    expect(await errorText(mcp)).toBe("AI agents connect at /mcp on the API hostname, not on the web inbox's.");
    for (const method of ["GET", "POST"]) {
      const sessions = await request(`${WEB}/v1/sessions`, { method, headers: { Origin: WEB } });
      expect(sessions.status).toBe(403);
      expect(await errorText(sessions)).toBe("Sessions are for the API hostname.");
    }
    for (const path of ["/v1/onboarding/session", "/v1/onboarding/setup", "/v1/onboarding/finish"]) {
      const res = await request(`${WEB}${path}`, { method: "POST", headers: { Origin: WEB } });
      expect(res.status, path).toBe(403);
      expect(await errorText(res)).toBe("Setup happens on the Worker's workers.dev address.");
    }
  });

  it("serves the inbox's files and the API to the person Access signed in", async () => {
    const page = await request(`${WEB}/`);
    expect(page.status).toBe(200);
    expect(page.headers.get("Content-Security-Policy")).toContain("frame-ancestors 'none'");
    expect(page.headers.get("X-Frame-Options")).toBe("DENY");
    await page.body?.cancel();
    const moved = await request(`${WEB}/mail/${alice.id}/inbox?q=1`);
    expect(moved.status).toBe(301);
    expect(moved.headers.get("Location")).toBe(`${WEB}/${alice.id}/inbox?q=1`);
    expect(await json<{ credential: string }>(request(`${WEB}/v1/me`))).toMatchObject({ credential: "access" });
  });

  it("names the person signed in to the page, which the browser never reuses for someone else", async () => {
    const pageFor = async (email: string, headers: Record<string, string> = {}) => {
      const res = await request(`${WEB}/${alice.id}/inbox`, { headers: { Accept: "text/html", ...headers }, bindings: { DEV_AUTH_EMAIL: email } });
      return { res, text: await res.text() };
    };
    const owner = await pageFor(appEnv.DEV_AUTH_EMAIL!);
    expect(owner.res.status).toBe(200);
    const tag = await personTag(appEnv.DEV_AUTH_EMAIL!);
    expect(tag).toMatch(/^[0-9a-f]{32}$/);
    expect(owner.text).toContain(`<meta name="flaremail-person" content="${tag}" />`);
    expect(owner.text).toContain('<div id="root">');
    expect(owner.res.headers.get("Cache-Control")).toBe("private, no-cache");
    expect(owner.res.headers.get("ETag")).toBeNull();
    // The address's case does not make another person.
    expect(await personTag(appEnv.DEV_AUTH_EMAIL!.toUpperCase())).toBe(tag);
    const other = await pageFor("bob@example.com");
    expect(other.text).toContain(`content="${await personTag("bob@example.com")}"`);
    expect(other.text).not.toContain(tag);
    // A copy the browser kept does not stand in for the page.
    const kept = await pageFor(appEnv.DEV_AUTH_EMAIL!, { "If-None-Match": '"anything"', "If-Modified-Since": new Date().toUTCString() });
    expect(kept.res.status).toBe(200);
    expect(kept.text).toContain(tag);
    // Files are served as they are.
    const icon = await request(`${WEB}/flaremail-mark.png`);
    expect(icon.status).toBe(200);
    expect(icon.headers.get("Cache-Control")).not.toBe("private, no-cache");
    await icon.body?.cancel();
  });
});

describe("API hostnames", () => {
  it("take only a bearer credential on the API", async () => {
    const none = await request(`${API}/v1/me`);
    expect(none.status).toBe(401);
    expect(await errorText(none)).toBe("Send an API key or proxy token as `Authorization: Bearer …`.");
    // The web inbox's sign-in counts for nothing here, even where DEV_AUTH_EMAIL would sign in.
    expect((await request(`${API}/v1/me`, { headers: { "Cf-Access-Jwt-Assertion": "a.b.c" } })).status).toBe(401);
    expect((await request("http://localhost.test/v1/me")).status).toBe(401);
    expect((await request(`${API}/v1/me`, { headers: { Authorization: `Bearer ${apiKey}` } })).status).toBe(200);
    expect((await request(`${API}/v1/me`, { headers: { Authorization: `Basic ${apiKey}` } })).status).toBe(401);
    // Changes need no Origin: a cookie is not a credential here.
    expect((await request(`${API}/v1/me`, { method: "POST", headers: { Authorization: `Bearer ${apiKey}` } })).status).toBe(404);
  });

  it("refuse an AI agent's key everywhere but /mcp", async () => {
    for (const path of ["/v1/me", `/v1/mailboxes/${alice.id}/folders`]) {
      const res = await request(`${API}${path}`, { headers: { Authorization: `Bearer ${agentKey}` } });
      expect(res.status).toBe(403);
      expect(await errorText(res)).toBe("This key is for an AI agent, and works only at /mcp.");
    }
  });

  it("let the proxy log in, and anyone ask where setup stands, without a credential", async () => {
    const login = await request(`${API}/v1/sessions`, { method: "POST" });
    expect(login.status).toBe(400);
    // Only logging in is open.
    expect((await request(`${API}/v1/sessions`)).status).toBe(401);
    expect((await request(`${API}/v1/onboarding`)).status).toBe(200);
    // Starting a setup session must come from the onboarding page itself.
    const session = await request(`${API}/v1/onboarding/session`, { method: "POST", headers: { Origin: "https://evil.test" } });
    expect(session.status).toBe(403);
    expect(await errorText(session)).toBe("Cross-site request refused.");
    // Once setup is over, a setup cookie counts for nothing.
    const cookie = await request(`${API}/v1/domains`, { headers: { Cookie: "flaremail_setup=anything" } });
    expect(cookie.status).toBe(401);
  });

  it("serve the API's description, the brand and the proxy's files, and nothing else, outside /v1", async () => {
    expect(await json(request(`${API}/`))).toEqual({ name: "flaremail", api: "/v1", docs: "/docs/" });
    const docs = await request(`${API}/docs`);
    expect(docs.status).toBe(301);
    expect(docs.headers.get("Location")).toBe(`${API}/docs/`);
    const install = await request(`${API}/proxy/install.sh`);
    expect(install.status).toBe(200);
    expect(install.headers.get("Content-Type")).toContain("text/plain");
    await install.body?.cancel();
    const brand = await request(`${API}/favicon.svg`);
    expect(brand.status).toBe(200);
    await brand.body?.cancel();
    for (const [method, path] of [
      ["POST", "/favicon.svg"],
      ["GET", "/inbox"],
      ["GET", `/${alice.id}/inbox`],
      ["GET", "/index.html"],
      ["POST", "/"],
    ] as const) {
      const res = await request(`${API}${path}`, { method });
      expect(res.status, `${method} ${path}`).toBe(path === "/" ? 200 : 404);
      if (path !== "/") expect(await errorText(res)).toBe("No such endpoint.");
      else await res.body?.cancel();
    }
  });
});
