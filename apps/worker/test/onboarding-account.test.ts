// Onboarding with a token that reaches several Cloudflare accounts: the account that runs the
// Worker is the one whose workers.dev subdomain the setup page is on. The Cloudflare API is
// answered by a stub. Storage is shared by the tests in this file, so they run in order.

import { describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import type { OnboardingStatus } from "@flaremail/api";
import type { Bindings } from "../src/cloudflare/bindings";
import { cloudflareConfig } from "../src/cloudflare/config";
import { cloudflarePlatform } from "../src/cloudflare/platform";
import { cfError, fetchApp, json, ok, stubCloudflare, type CloudflareCall } from "./helpers";

const TOKEN = "cf-token-for-tests";
const withToken = { ...(env as unknown as Bindings), FLAREMAIL_CF_API_TOKEN: TOKEN, WEB_HOSTNAME: "", DEV_AUTH_EMAIL: undefined };

/** Starts a setup session on `origin`, which answers with where setup stands. */
function connect(origin: string): Promise<OnboardingStatus> {
  const request = new Request(`${origin}/v1/onboarding/session`, {
    method: "POST",
    headers: { Origin: origin, "Content-Type": "application/json" },
    body: JSON.stringify({ token: TOKEN }),
  });
  return json<OnboardingStatus>(fetchApp(request, withToken));
}

const calls: CloudflareCall[] = [];

// Two accounts, and no zones that would name one: acc_b's workers.dev subdomain is acme, and
// acc_a's cannot be read with this token.
stubCloudflare(calls, (method, path) => {
  if (method !== "GET") return undefined;
  if (path === "/accounts?per_page=50") return ok([{ id: "acc_a", name: "Other" }, { id: "acc_b", name: "Acme" }]);
  if (path === "/zones?per_page=50") return ok([]);
  if (path === "/accounts/acc_a/workers/subdomain") return cfError(403, { code: 10000, message: "Authentication error" });
  if (path === "/accounts/acc_b/workers/subdomain") return ok({ subdomain: "acme" });
  return undefined;
});

const subdomainReads = () => calls.filter((c) => c.path.endsWith("/workers/subdomain")).map((c) => c.path);

describe("the account behind a token that reaches several", () => {
  it("is not looked for away from workers.dev", async () => {
    for (const origin of ["https://mail.example.com", "https://acme.workers.dev", "https://flaremail.acme.workers.dev.example.com"]) {
      calls.length = 0;
      const status = await connect(origin);
      expect(status.setup?.account.id).toBe("");
      expect(subdomainReads()).toEqual([]);
    }
  });

  it("is not guessed when no account has the subdomain", async () => {
    calls.length = 0;
    const status = await connect("https://flaremail.elsewhere.workers.dev");
    expect(status.setup?.account.id).toBe("");
    // Each account is asked, and one that refuses is passed over.
    expect(subdomainReads()).toEqual(["/accounts/acc_a/workers/subdomain", "/accounts/acc_b/workers/subdomain"]);
    expect((await cloudflareConfig(cloudflarePlatform(withToken))).accountId).toBeNull();
  });

  it("is the one whose workers.dev subdomain this is, and is remembered", async () => {
    calls.length = 0;
    const status = await connect("https://flaremail.acme.workers.dev");
    expect(status.setup?.account).toEqual({ id: "acc_b", name: "Acme" });
    expect(subdomainReads()).toEqual(["/accounts/acc_a/workers/subdomain", "/accounts/acc_b/workers/subdomain"]);
    expect((await cloudflareConfig(cloudflarePlatform(withToken))).accountId).toBe("acc_b");
    // Remembered, it is not looked for again.
    calls.length = 0;
    expect((await connect("https://flaremail.acme.workers.dev")).setup?.account.id).toBe("acc_b");
    expect(subdomainReads()).toEqual([]);
  });
});
