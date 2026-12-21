// Setting a domain up through the Cloudflare API, answered by a stub: what
// flaremail asks Cloudflare for, for a zone's own domain and for a subdomain.

import { describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import type { Bindings } from "../src/cloudflare/bindings";
import type { DomainRow } from "@flaremail/core/directory/directory";
import { invalidateConfig } from "@flaremail/core/config";
import { checkDomain, runDomainSetup } from "../src/cloudflare/setup";
import { cloudflarePlatform } from "../src/cloudflare/platform";
import { cfError, ok, stubCloudflare, type CloudflareCall } from "./helpers";

const withToken = { ...(env as unknown as Bindings), FLAREMAIL_CF_API_TOKEN: "cf-token", CF_ACCOUNT_ID: "acc_1" };
const calls: CloudflareCall[] = [];

interface Subscription {
  id: string;
  name: string;
  enabled: boolean;
  source: { type: string; zone_id: string; domain: string };
  destination: { type: string; queue_id: string };
  events: string[];
}
let subscriptions: Subscription[] = [];
const ALL_EVENTS = [
  "message.delivered",
  "message.deferred",
  "message.bounced",
  "message.failed",
  "message.rejected",
  "message.complained",
];
const subscription = (over: Partial<Subscription>): Subscription => ({
  id: "sub_old",
  name: "flaremail example.com",
  enabled: true,
  source: { type: "email.sending", zone_id: "zone_1", domain: "example.com" },
  destination: { type: "queues.queue", queue_id: "q_events" },
  events: ALL_EVENTS,
  ...over,
});

interface Rule {
  id: string;
  name: string;
  enabled: boolean;
  matchers: { type: string; field?: string; value?: string }[];
  actions: { type: string; value?: string[] }[];
  source?: string;
}
let rules: Rule[] = [];
const rule = (id: string, to: string, action: Rule["actions"][number], over: Partial<Rule> = {}): Rule => ({
  id,
  name: id,
  enabled: true,
  matchers: [{ type: "literal", field: "to", value: to }],
  actions: [action],
  ...over,
});

/** The zone has no DNS records. */
function dnsRecords(method: string, path: string): Response | undefined {
  return method === "GET" && path.includes("/dns_records") ? ok([]) : undefined;
}

/** The zone's routing rules: listed from `rules`, and deleted from it, but for one the token may not delete. */
function routingRules(method: string, path: string): Response | undefined {
  if (method === "GET" && path.startsWith("/zones/zone_1/email/routing/rules?")) return ok(path.includes("page=1&") ? rules : []);
  if (method !== "DELETE" || !path.startsWith("/zones/zone_1/email/routing/rules/")) return undefined;
  const id = path.split("/").at(-1);
  if (id === "rule_locked") return cfError(403, { code: 10000, message: "Authentication error" });
  rules = rules.filter((r) => r.id !== id);
  return ok({ id });
}

/** Turning Email Routing on, and the catch-all rule, refused as Cloudflare refuses them. */
function routing(method: string, path: string, body: unknown): Response | undefined {
  if (method === "POST" && path === "/zones/zone_1/email/routing/dns") {
    // As Cloudflare answers: `name` may only name a subdomain.
    const name = (body as { name?: string } | undefined)?.name;
    if (name !== undefined && !name.endsWith(".example.com")) {
      return cfError(400, { code: 2007, message: "Invalid Input: must be a subdomains of example.com" });
    }
    return ok([]);
  }
  if (method === "PUT" && path === "/zones/zone_1/email/routing/rules/catch_all") {
    // The account's only Worker is "flaremail".
    const worker = (body as { actions: { value: string[] }[] }).actions[0]!.value[0];
    if (worker === "flaremail") return ok({});
    return cfError(400, { code: 2020, message: "Invalid rule operation" });
  }
  return undefined;
}

/** The account's Workers: only "flaremail". */
function workers(method: string, path: string): Response | undefined {
  if (method !== "GET") return undefined;
  if (path === "/accounts/acc_1/workers/scripts/flaremail/settings") return ok({ bindings: [] });
  if (path.startsWith("/accounts/acc_1/workers/scripts/")) return cfError(404, { code: 10007, message: "This Worker does not exist on your account." });
  return undefined;
}

/** Email Sending for the domain, and its settings. */
function sending(method: string, path: string): Response | undefined {
  if (method === "POST" && path === "/zones/zone_1/email/sending/subdomains") return ok({ id: "sub_1" });
  if (method === "PATCH" && path === "/zones/zone_1/email/sending/subdomains/sub_1") return ok({});
  return undefined;
}

/** The account's queues: the events queue and q_other. Any other is gone. */
function queues(method: string, path: string): Response | undefined {
  if (method !== "GET") return undefined;
  if (path.startsWith("/accounts/acc_1/queues?name=")) return ok([{ queue_id: "q_events", queue_name: "flaremail-email-events" }]);
  if (path === "/accounts/acc_1/queues/q_other") return ok({ queue_id: "q_other" });
  if (path.startsWith("/accounts/acc_1/queues/")) return cfError(404, { code: 11000, message: "Queue does not exist" });
  return undefined;
}

/** Event subscriptions, kept in `subscriptions`, one per domain as Cloudflare allows. */
function eventSubscriptions(method: string, path: string, body: unknown): Response | undefined {
  if (!path.startsWith("/accounts/acc_1/event_subscriptions/subscriptions")) return undefined;
  if (method === "GET") return ok(path.includes("page=1&") ? subscriptions : []);
  if (method === "POST") {
    // As Cloudflare answers: one subscription per domain.
    const domain = (body as { source: { domain: string } }).source.domain;
    if (subscriptions.some((s) => s.source.domain === domain)) {
      return cfError(400, { message: "We currently do not support multiple subscriptions on the same resource." });
    }
    return ok({ id: "sub_new" });
  }
  const id = path.split("/").at(-1);
  if (method === "DELETE") {
    subscriptions = subscriptions.filter((s) => s.id !== id);
    return ok(null);
  }
  if (method === "PATCH") return ok({});
  return undefined;
}

stubCloudflare(
  calls,
  (method, path, body) =>
    dnsRecords(method, path) ??
    routingRules(method, path) ??
    routing(method, path, body) ??
    workers(method, path) ??
    sending(method, path) ??
    queues(method, path) ??
    eventSubscriptions(method, path, body),
);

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

const routingCall = () => calls.filter((c) => c.method === "POST" && c.path === "/zones/zone_1/email/routing/dns").at(-1);

describe("domain setup", () => {
  it("turns Email Routing on for the zone's own domain without naming it", async () => {
    const out = await runDomainSetup(cloudflarePlatform(withToken), domain("example.com"));
    expect(out.setup.find((s) => s.step === "enable_routing")).toMatchObject({ status: "done" });
    expect(routingCall()?.body).toEqual({});
    expect(out.status).toBe("active");
  });

  it("names a subdomain when turning Email Routing on for it", async () => {
    const out = await runDomainSetup(cloudflarePlatform(withToken), domain("mail.example.com"));
    expect(out.setup.find((s) => s.step === "enable_routing")).toMatchObject({ status: "done" });
    expect(routingCall()?.body).toEqual({ name: "mail.example.com" });
  });

  it("says when no Worker has the name it routes mail to, and how to fix it", async () => {
    invalidateConfig();
    const out = await runDomainSetup(cloudflarePlatform({ ...withToken, WORKER_NAME: "renamed" }), domain("example.com"));
    invalidateConfig();
    const rule = out.setup.find((s) => s.step === "routing_rule");
    expect(rule?.status).toBe("failed");
    expect(rule?.detail).toBe(
      `There is no Worker named "renamed" on this Cloudflare account. If this Worker has another name, set the WORKER_NAME variable to it under the Worker's Settings → Variables and Secrets, then try again.`,
    );
  });
});

describe("routing rules from before flaremail", () => {
  const deleted = () =>
    calls.filter((c) => c.method === "DELETE" && c.path.startsWith("/zones/zone_1/email/routing/rules/")).map((c) => c.path.split("/").at(-1));
  const zoneRules = () => [
    rule("rule_fwd", "Info@Example.com", { type: "forward", value: ["me@gmail.test"] }),
    rule("rule_drop", "spam@example.com", { type: "drop" }, { enabled: false }),
    rule("rule_other", "billing@example.com", { type: "worker", value: ["billing"] }, { source: "wrangler" }),
    rule("rule_ours", "team@example.com", { type: "worker", value: ["flaremail"] }),
    rule("rule_sub", "info@mail.example.com", { type: "forward", value: ["me@gmail.test"] }),
    rule("rule_catch_all", "", { type: "forward", value: ["me@gmail.test"] }, { matchers: [{ type: "all" }] }),
  ];

  it("deletes the domain's rules that send its mail anywhere but this Worker, and says which", async () => {
    rules = zoneRules();
    calls.length = 0;
    const out = await runDomainSetup(cloudflarePlatform(withToken), domain("example.com"));
    expect(deleted()).toEqual(["rule_fwd", "rule_drop", "rule_other"]);
    expect(out.setup.find((s) => s.step === "remove_old_rules")).toEqual({
      step: "remove_old_rules",
      status: "done",
      detail: "Removed Info@Example.com → me@gmail.test; spam@example.com → dropped (turned off); billing@example.com → the billing Worker.",
    });
    // Removed only once the catch-all sends mail to the Worker.
    const catchAll = calls.findIndex((c) => c.method === "PUT" && c.path.endsWith("/rules/catch_all"));
    const firstDelete = calls.findIndex((c) => c.method === "DELETE" && c.path.includes("/email/routing/rules/"));
    expect(catchAll).toBeGreaterThanOrEqual(0);
    expect(firstDelete).toBeGreaterThan(catchAll);
    expect(out.warnings.some((w) => w.includes("billing@example.com") && w.includes("wrangler config"))).toBe(true);
    expect(out.status).toBe("active");
  });

  it("deletes only a subdomain's own rules when setting the subdomain up", async () => {
    rules = zoneRules();
    calls.length = 0;
    const out = await runDomainSetup(cloudflarePlatform(withToken), domain("mail.example.com"));
    expect(deleted()).toEqual(["rule_sub"]);
    expect(out.setup.find((s) => s.step === "remove_old_rules")?.status).toBe("done");
  });

  it("says when there were none", async () => {
    rules = [rule("rule_ours", "team@example.com", { type: "worker", value: ["flaremail"] })];
    calls.length = 0;
    const out = await runDomainSetup(cloudflarePlatform(withToken), domain("example.com"));
    expect(deleted()).toEqual([]);
    expect(out.setup.find((s) => s.step === "remove_old_rules")).toMatchObject({ status: "done", detail: "There were none." });
  });

  it("names a rule it could not delete, and still deletes the others", async () => {
    rules = [
      rule("rule_locked", "locked@example.com", { type: "forward", value: ["me@gmail.test"] }),
      rule("rule_fwd", "info@example.com", { type: "forward", value: ["me@gmail.test"] }),
    ];
    calls.length = 0;
    const out = await runDomainSetup(cloudflarePlatform(withToken), domain("example.com"));
    const step = out.setup.find((s) => s.step === "remove_old_rules");
    expect(step?.status).toBe("failed");
    expect(step?.detail).toContain("Removed info@example.com → me@gmail.test.");
    expect(step?.detail).toContain("Could not remove locked@example.com → me@gmail.test");
    expect(out.status).toBe("active");
  });

  it("leaves them alone when the catch-all cannot be set", async () => {
    rules = zoneRules();
    calls.length = 0;
    invalidateConfig();
    const out = await runDomainSetup(cloudflarePlatform({ ...withToken, WORKER_NAME: "renamed" }), domain("example.com"));
    invalidateConfig();
    expect(out.setup.find((s) => s.step === "routing_rule")?.status).toBe("failed");
    expect(deleted()).toEqual([]);
  });

  it("lists them in the check before setup", async () => {
    rules = zoneRules();
    const check = await checkDomain(cloudflarePlatform(withToken), "example.com");
    const warning = check.warnings.find((w) => w.startsWith("Email Routing sends some of example.com's mail elsewhere"));
    expect(warning).toContain("Info@Example.com → me@gmail.test");
    expect(warning).not.toContain("team@example.com");
    expect(warning).not.toContain("mail.example.com");
    expect(warning).toContain("Setup deletes those rules");
  });
});

describe("delivery events subscription", () => {
  const eventCalls = (method: string) =>
    calls.filter((c) => c.method === method && c.path.startsWith("/accounts/acc_1/event_subscriptions/subscriptions"));
  const run = async () => {
    calls.length = 0;
    const out = await runDomainSetup(cloudflarePlatform(withToken), domain("example.com"));
    return out.setup.find((s) => s.step === "event_subscription");
  };

  it("subscribes the events queue when the domain has no subscription", async () => {
    subscriptions = [];
    expect(await run()).toEqual({ step: "event_subscription", status: "done" });
    expect(eventCalls("POST")[0]?.body).toMatchObject({
      source: { type: "email.sending", zone_id: "zone_1", domain: "example.com" },
      destination: { type: "queues.queue", queue_id: "q_events" },
      events: ALL_EVENTS,
    });
  });

  it("keeps a subscription that already reaches the events queue", async () => {
    subscriptions = [subscription({})];
    expect(await run()).toMatchObject({ status: "done", detail: "Already subscribed." });
    expect(eventCalls("POST")).toHaveLength(0);
    expect(eventCalls("DELETE")).toHaveLength(0);
  });

  it("turns a disabled subscription back on, with every event", async () => {
    subscriptions = [subscription({ enabled: false, events: ["message.delivered"] })];
    expect(await run()).toMatchObject({ status: "done" });
    expect(eventCalls("PATCH")[0]).toMatchObject({
      path: "/accounts/acc_1/event_subscriptions/subscriptions/sub_old",
      body: { enabled: true, events: ALL_EVENTS },
    });
  });

  it("replaces its own subscription to a queue that no longer exists", async () => {
    subscriptions = [subscription({ destination: { type: "queues.queue", queue_id: "q_deleted" } })];
    const step = await run();
    expect(step).toMatchObject({ status: "done" });
    expect(step?.detail).toContain("a queue that no longer exists");
    expect(eventCalls("DELETE")[0]?.path).toBe("/accounts/acc_1/event_subscriptions/subscriptions/sub_old");
    expect(eventCalls("POST")[0]?.body).toMatchObject({ destination: { queue_id: "q_events" } });
  });

  it("leaves another app's subscription alone and says how to hand the events over", async () => {
    subscriptions = [subscription({ name: "billing", destination: { type: "queues.queue", queue_id: "q_other" } })];
    const step = await run();
    expect(step?.status).toBe("manual");
    expect(step?.detail).toContain(`the subscription "billing" (sub_old)`);
    expect(eventCalls("DELETE")).toHaveLength(0);
    expect(eventCalls("POST")).toHaveLength(0);
  });
});
