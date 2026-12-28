// The Access policy that lists flaremail's people (src/cloudflare/web.ts): kept as soon as it is
// made, so setup run again does not make another, and made again when it was deleted in the
// dashboard, so people added afterwards can still sign in.

import { beforeEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import { getSetting, setSetting } from "@flaremail/core/directory/directory";
import { users } from "@flaremail/core/directory/schema";
import { invalidateConfig } from "@flaremail/core/config";
import type { Bindings } from "../src/cloudflare/bindings";
import { cloudflarePlatform } from "../src/cloudflare/platform";
import { setupAccess, syncAccessPolicy } from "../src/cloudflare/web";
import { ACCOUNT, cfError, ok, stubCloudflare, type CloudflareCall } from "./helpers";

const bindings = { ...(env as unknown as Bindings), FLAREMAIL_CF_API_TOKEN: "cf-token", CF_ACCOUNT_ID: ACCOUNT, WEB_HOSTNAME: "" };
const platform = cloudflarePlatform(bindings);
const A = `/accounts/${ACCOUNT}/access`;

/** What the account's Zero Trust holds, as the stand-in answers for it. */
let policies: string[];
let appPolicies: string[];
let appCallsFail: boolean;
let made: number;

const calls: CloudflareCall[] = [];
stubCloudflare(calls, (method, path) => {
  if (method === "GET" && path === `${A}/organizations`) return ok({ auth_domain: "acme.cloudflareaccess.com", name: "acme" });
  if (method === "GET" && path === `${A}/identity_providers`) return ok([{ type: "onetimepin" }]);
  if (method === "POST" && path === `${A}/policies`) {
    policies.push(`pol_${++made}`);
    return ok({ id: `pol_${made}` });
  }
  if ((method === "PUT" || method === "DELETE") && path.startsWith(`${A}/policies/`)) {
    const id = path.split("/").at(-1)!;
    if (!policies.includes(id)) return cfError(404, { code: 12130, message: "access.api.error.not_found" });
    if (method === "DELETE") policies = policies.filter((p) => p !== id);
    return ok({ id });
  }
  if (path === `${A}/apps` || path === `${A}/apps/app_1`) {
    if (appCallsFail) return cfError(500, { message: "Internal error" });
    if (method === "GET") return ok({ id: "app_1", aud: "aud-123", policies: appPolicies.map((id) => ({ id })) });
    return ok({ id: "app_1", aud: "aud-123" });
  }
  return undefined;
});

const stored = (key: string) => getSetting(platform.db, key);
const callsTo = (method: string, path: string) => calls.filter((c) => c.method === method && c.path === path);

beforeEach(async () => {
  calls.length = 0;
  policies = [];
  appPolicies = [];
  appCallsFail = false;
  made = 0;
  await platform.db.delete(users);
  await platform.db.insert(users).values({ id: "usr_owner", email: "owner@example.com", role: "owner", created_at: 1 });
  for (const key of ["access_policy_id", "access_app_id", "access_aud", "access_team_domain"]) await setSetting(platform.db, key, "");
  await setSetting(platform.db, "web_hostname", "webmail.example.com");
  invalidateConfig();
});

describe("setting up sign-in", () => {
  it("keeps the policy it made when the application's call fails, and uses it the next time", async () => {
    appCallsFail = true;
    await expect(setupAccess(platform)).rejects.toThrow(/Internal error/);
    expect(await stored("access_policy_id")).toBe("pol_1");
    expect(await stored("access_app_id")).toBeFalsy();

    appCallsFail = false;
    const outcome = await setupAccess(platform);
    expect(outcome).toMatchObject({ team_domain: "acme.cloudflareaccess.com", aud: "aud-123" });
    // One policy in all: the second run brought the first one up to date.
    expect(callsTo("POST", `${A}/policies`)).toHaveLength(1);
    expect(callsTo("PUT", `${A}/policies/pol_1`)).toHaveLength(1);
    expect(await stored("access_policy_id")).toBe("pol_1");
    expect(await stored("access_app_id")).toBe("app_1");
  });
});

describe("keeping the policy in step with flaremail's people", () => {
  beforeEach(async () => {
    await setupAccess(platform);
    calls.length = 0;
  });

  it("brings the policy up to date, and leaves the application alone", async () => {
    await platform.db.insert(users).values({ id: "usr_bob", email: "bob@example.com", role: "member", created_at: 2 });
    await syncAccessPolicy(platform);
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([`PUT ${A}/policies/pol_1`]);
    expect((calls[0]!.body as { include: unknown }).include).toEqual([
      { email: { email: "bob@example.com" } },
      { email: { email: "owner@example.com" } },
    ]);
  });

  it("makes the policy again when it was deleted, and puts it on an application left without one", async () => {
    policies = [];
    await syncAccessPolicy(platform);
    expect(await stored("access_policy_id")).toBe("pol_2");
    const put = callsTo("PUT", `${A}/apps/app_1`);
    expect(put).toHaveLength(1);
    expect(put[0]!.body).toMatchObject({ domain: "webmail.example.com", policies: [{ id: "pol_2", precedence: 1 }] });

    // From then on it is an ordinary update of the new policy.
    calls.length = 0;
    await syncAccessPolicy(platform);
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([`PUT ${A}/policies/pol_2`]);
  });

  it("does not touch an application that has policies of the owner's own", async () => {
    policies = [];
    appPolicies = ["pol_owner"];
    await syncAccessPolicy(platform);
    expect(await stored("access_policy_id")).toBe("pol_2");
    expect(callsTo("PUT", `${A}/apps/app_1`)).toEqual([]);
  });

  it("tries again from the start after the application could not be read, without leaving a policy behind each time", async () => {
    policies = [];
    appCallsFail = true;
    await expect(syncAccessPolicy(platform)).rejects.toThrow(/Internal error/);
    // The policy made for nothing is deleted, and the next change of people starts over.
    expect(callsTo("DELETE", `${A}/policies/pol_2`)).toHaveLength(1);
    expect(policies).toEqual([]);
    expect(await stored("access_policy_id")).toBe("pol_1");

    appCallsFail = false;
    await syncAccessPolicy(platform);
    expect(policies).toEqual(["pol_3"]);
    expect(await stored("access_policy_id")).toBe("pol_3");
    expect(callsTo("PUT", `${A}/apps/app_1`).at(-1)?.body).toMatchObject({ policies: [{ id: "pol_3", precedence: 1 }] });
  });
});
