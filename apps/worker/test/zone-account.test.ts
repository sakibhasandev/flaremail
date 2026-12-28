// An API token can reach more Cloudflare accounts than the one flaremail is deployed to. A
// domain is set up only in a zone of the deployment's account: a routing rule or a Custom Domain
// in another account would name a Worker that account does not have, or has under the same name.

import { beforeEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import type { DomainRow } from "@flaremail/core/directory/directory";
import type { Bindings } from "../src/cloudflare/bindings";
import { listZones, lookupZone } from "../src/cloudflare/api";
import { cloudflarePlatform } from "../src/cloudflare/platform";
import { checkDomain, runDomainSetup } from "../src/cloudflare/setup";
import { ACCOUNT, EXAMPLE_ZONE, ok, stubCloudflare, type CloudflareCall } from "./helpers";

const base = env as unknown as Bindings;
const withToken = { ...base, FLAREMAIL_CF_API_TOKEN: "cf-token" };
const inAccount = { ...withToken, CF_ACCOUNT_ID: ACCOUNT };

const active = (id: string, name: string) => ({ id, name, status: "active", account: { id: "acc_2", name: "Other" } });
const OTHER_ZONE = active("zone_2", "other.test");
/** A subdomain with a zone of its own, in the other account. Its parent, example.com, is in this one. */
const DELEGATED_ZONE = active("zone_3", "team.example.com");

const calls: CloudflareCall[] = [];
stubCloudflare(calls, (method, path) => {
  if (method !== "GET") return undefined;
  if (path.startsWith("/zones?per_page=")) return ok([EXAMPLE_ZONE, OTHER_ZONE, DELEGATED_ZONE]);
  if (path === "/zones?name=other.test") return ok([OTHER_ZONE]);
  if (path === "/zones?name=team.example.com") return ok([DELEGATED_ZONE]);
  if (path.includes("/dns_records")) return ok([]);
  return undefined;
});

beforeEach(() => {
  calls.length = 0;
});

/** The calls made about a zone, as against looking one up. */
const zoneCalls = (zoneId: string) => calls.filter((c) => c.path.startsWith(`/zones/${zoneId}/`));

const domain = (name: string): DomainRow => ({
  id: "dom_1",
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

describe("zones in another account the token reaches", () => {
  // First, while nothing has stored the account: these tests share their storage.
  it("are all found while the account is not known, as the account is told from them", async () => {
    const platform = cloudflarePlatform(withToken);
    expect((await listZones(platform)).map((z) => z.name)).toEqual(["example.com", "other.test", "team.example.com"]);
    expect(await lookupZone(platform, "other.test")).toEqual({ zone: OTHER_ZONE, elsewhere: null });
  });

  it("are left out of the zones to pick a domain from", async () => {
    expect((await listZones(cloudflarePlatform(inAccount))).map((z) => z.name)).toEqual(["example.com"]);
  });

  it("are named when a domain is checked, and nothing is asked about them", async () => {
    const check = await checkDomain(cloudflarePlatform(inAccount), "other.test");
    expect(check.zone_name).toBeNull();
    expect(check.problems).toEqual([
      'The zone other.test is in another Cloudflare account ("Other") that the API token also reaches. flaremail sets up only names in the account it is deployed to.',
    ]);
    expect(zoneCalls("zone_2")).toEqual([]);
  });

  it("stop a domain's setup at its first step, before anything is changed", async () => {
    const out = await runDomainSetup(cloudflarePlatform(inAccount), domain("other.test"));
    expect(out.setup).toEqual([{ step: "check_zone", status: "failed", detail: expect.stringContaining("is in another Cloudflare account") }]);
    expect(out.zone_id).toBeNull();
    expect(calls.filter((c) => c.method !== "GET")).toEqual([]);
    expect(zoneCalls("zone_2")).toEqual([]);
  });

  it("are not passed over for a parent zone in this account, which does not hold the name's DNS", async () => {
    const platform = cloudflarePlatform(inAccount);
    expect(await lookupZone(platform, "mail.team.example.com")).toEqual({ zone: null, elsewhere: DELEGATED_ZONE });
    expect(await lookupZone(platform, "mail.example.com")).toEqual({ zone: EXAMPLE_ZONE, elsewhere: null });
  });
});
