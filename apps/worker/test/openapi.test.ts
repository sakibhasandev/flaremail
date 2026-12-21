import { describe, expect, it } from "vitest";
import { exports } from "cloudflare:workers";
import { API_ROUTES, PATH_PARAMS, ROUTE_TAGS } from "@flaremail/api/routes";
import { app } from "../src/cloudflare/app";
import { API, WEB } from "./helpers";

// The API reference at /docs/ is built from API_ROUTES (packages/api/src/routes.ts),
// so it must list exactly the routes the Worker serves.

const key = (r: { method: string; path: string }) => `${r.method} ${r.path}`;
const served = app.routes.filter((r) => r.method !== "ALL").map(key);
const listed = API_ROUTES.map(key);

describe("API reference routes", () => {
  it("lists every route the Worker serves", () => {
    expect(served.filter((k) => !listed.includes(k))).toEqual([]);
  });

  it("lists only routes the Worker serves, each once", () => {
    expect(listed.filter((k) => !served.includes(k))).toEqual([]);
    expect(listed.filter((k, i) => listed.indexOf(k) !== i)).toEqual([]);
  });

  it("describes every path parameter and uses known sections", () => {
    const tags = new Set(ROUTE_TAGS.map((t) => t.name));
    for (const r of API_ROUTES) {
      for (const [, name] of r.path.matchAll(/:(\w+)/g)) {
        expect(r.params?.[name!] ?? PATH_PARAMS[name!], `${key(r)} :${name}`).toBeTruthy();
      }
      expect(tags.has(r.tag), `${key(r)} tag ${r.tag}`).toBe(true);
    }
  });
});

describe("API reference page", () => {
  const get = (url: string, init: RequestInit = {}) => exports.default.fetch(new Request(url, { redirect: "manual", ...init }));

  it("is served on the API hostname without a credential, limited to this hostname", async () => {
    const page = await get(`${API}/docs/`);
    expect(page.status).toBe(200);
    expect(page.headers.get("Content-Type")).toMatch(/^text\/html/);
    expect(page.headers.get("Content-Security-Policy")).toContain("connect-src 'self'");
    expect(await page.text()).toContain("flaremail API");

    const doc = await get(`${API}/docs/openapi.json`);
    expect(doc.status).toBe(200);
    const spec = (await doc.json()) as { openapi: string; paths: Record<string, unknown> };
    expect(spec.openapi).toBe("3.1.0");
    expect(spec.paths["/v1/me"]).toBeTruthy();
  });

  it("answers a browser's repeat visit with 304, not 404", async () => {
    for (const path of ["/docs/", "/docs/openapi.json"]) {
      const first = await get(`${API}${path}`);
      const etag = first.headers.get("ETag");
      expect(etag, path).toBeTruthy();
      const again = await get(`${API}${path}`, { headers: { "If-None-Match": etag! } });
      expect(again.status, path).toBe(304);
    }
  });

  it("redirects /docs and refuses files that do not exist", async () => {
    const bare = await get(`${API}/docs`);
    expect(bare.status).toBe(301);
    expect(bare.headers.get("Location")).toBe(`${API}/docs/`);
    expect((await get(`${API}/docs/assets/missing.js`)).status).toBe(404);
    expect((await get(`${API}/docs/openapi.json`, { method: "POST" })).status).not.toBe(200);
  });

  it("is one of the web inbox's files on the web hostname", async () => {
    const page = await get(`${WEB}/docs/`);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("flaremail API");
  });
});
