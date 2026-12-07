// Setting a domain up through the Cloudflare API, answered by a stub: what
// flaremail asks Cloudflare for, for a zone's own domain and for a subdomain.

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:workers";
import type { AppEnv } from "../src/env";
import type { DomainRow } from "../src/directory/directory";
import { invalidateConfig } from "../src/config";
import { runDomainSetup } from "../src/cloudflare/setup";

const withToken = { ...(env as unknown as AppEnv), FLAREMAIL_CF_API_TOKEN: "cf-token", CF_ACCOUNT_ID: "acc_1" };
const calls: { method: string; path: string; body: unknown }[] = [];
const ok = (result: unknown) => Response.json({ success: true, errors: [], result });

function cloudflare(method: string, path: string, body: unknown): Response {
  if (method === "GET" && path === "/zones?name=example.com") {
    return ok([{ id: "zone_1", name: "example.com", status: "active", account: { id: "acc_1", name: "Acme" } }]);
  }
  if (method === "GET" && path.startsWith("/zones?name=")) return ok([]);
  if (method === "GET" && path.includes("/dns_records")) return ok([]);
  if (method === "POST" && path === "/zones/zone_1/email/routing/dns") {
    // As Cloudflare answers: `name` may only name a subdomain.
    const name = (body as { name?: string } | undefined)?.name;
    if (name !== undefined && !name.endsWith(".example.com")) {
      return Response.json(
        { success: false, errors: [{ code: 2007, message: "Invalid Input: must be a subdomains of example.com" }], result: null },
        { status: 400 },
      );
    }
    return ok([]);
  }
  if (method === "PUT" && path === "/zones/zone_1/email/routing/rules/catch_all") {
    // The account's only Worker is "flaremail".
    const worker = (body as { actions: { value: string[] }[] }).actions[0]!.value[0];
    if (worker === "flaremail") return ok({});
    return Response.json({ success: false, errors: [{ code: 2020, message: "Invalid rule operation" }], result: null }, { status: 400 });
  }
  if (method === "GET" && path === "/accounts/acc_1/workers/scripts/flaremail/settings") return ok({ bindings: [] });
  if (method === "GET" && path.startsWith("/accounts/acc_1/workers/scripts/")) {
    return Response.json({ success: false, errors: [{ code: 10007, message: "This Worker does not exist on your account." }], result: null }, { status: 404 });
  }
  if (method === "POST" && path === "/zones/zone_1/email/sending/subdomains") return ok({ id: "sub_1" });
  if (method === "PATCH" && path === "/zones/zone_1/email/sending/subdomains/sub_1") return ok({});
  if (method === "GET" && path.startsWith("/accounts/acc_1/queues")) return ok([]);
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
    const body = text ? JSON.parse(text) : undefined;
    calls.push({ method: req.method, path, body });
    return cloudflare(req.method, path, body);
  });
});

afterAll(() => {
  vi.restoreAllMocks();
  invalidateConfig();
});

const domain = (name: string): DomainRow => ({
  id: `dom_${name}`,
  name,
  zone_id: null,
  zone_name: null,
  status: "pending",
  catch_all_mailbox_id: null,
  setup: "[]",
  warnings: "[]",
  sending_subdomain_id: null,
  created_at: Date.now(),
});

const routingCall = () => calls.filter((c) => c.method === "POST" && c.path === "/zones/zone_1/email/routing/dns").at(-1);

describe("domain setup", () => {
  it("turns Email Routing on for the zone's own domain without naming it", async () => {
    const out = await runDomainSetup(withToken, domain("example.com"));
    expect(out.setup.find((s) => s.step === "enable_routing")).toMatchObject({ status: "done" });
    expect(routingCall()?.body).toEqual({});
    expect(out.status).toBe("active");
  });

  it("names a subdomain when turning Email Routing on for it", async () => {
    const out = await runDomainSetup(withToken, domain("mail.example.com"));
    expect(out.setup.find((s) => s.step === "enable_routing")).toMatchObject({ status: "done" });
    expect(routingCall()?.body).toEqual({ name: "mail.example.com" });
  });

  it("says when no Worker has the name it routes mail to, and how to fix it", async () => {
    invalidateConfig();
    const out = await runDomainSetup({ ...withToken, WORKER_NAME: "renamed" }, domain("example.com"));
    invalidateConfig();
    const rule = out.setup.find((s) => s.step === "routing_rule");
    expect(rule?.status).toBe("failed");
    expect(rule?.detail).toBe(
      `There is no Worker named "renamed" on this Cloudflare account. If this Worker has another name, set the WORKER_NAME variable to it under the Worker's Settings → Variables and Secrets, then try again.`,
    );
  });
});
