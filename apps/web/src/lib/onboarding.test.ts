import { afterEach, describe, expect, it, vi } from "vitest";
import type { Domain, DomainSetupStep, OnboardingSetup } from "@flaremail/api";
import { buildTasks, EMPTY_PLAN, type PersonPlan, type Plan } from "./onboarding";

const plan = (p: Partial<Plan> = {}): Plan => ({
  ...EMPTY_PLAN,
  ownerEmail: "owner@gmail.com",
  ownerName: "Olive Owner",
  ownerLocal: "olive",
  domain: "example.com",
  webHostname: "mail.example.com",
  teamName: "acme",
  ...p,
});
const person = (key: string, p: Partial<PersonPlan> = {}): PersonPlan => ({
  key,
  email: `${key}@gmail.com`,
  name: "",
  role: "member",
  mailbox: "own",
  local: key,
  ...p,
});
const setup = (fromVars: boolean, zeroTrust: boolean) =>
  ({ sign_in: { from_vars: fromVars }, zero_trust: zeroTrust ? { team_domain: "acme.cloudflareaccess.com", name: "acme" } : null }) as OnboardingSetup;
const domain = (d: Partial<Domain> = {}) => ({ id: "d1", name: "example.com", status: "active", setup: [], warnings: [], ...d }) as Domain;

type Handler = (body: unknown, call: number) => unknown;

/**
 * A stand-in for the Worker's API: answers each request from `routes`, by method and path
 * ("GET /v1/users"), and records it. Mailboxes and users made are given IDs in turn.
 */
function fakeApi(routes: Record<string, Handler>) {
  const calls: { route: string; body: unknown }[] = [];
  const counts = new Map<string, number>();
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit) => {
      const route = `${init.method} ${url}`;
      const body = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
      calls.push({ route, body });
      const handler = routes[route];
      if (!handler) return Response.json({ error: { code: "not_found", message: `No route for ${route}` } }, { status: 404 });
      const n = (counts.get(route) ?? 0) + 1;
      counts.set(route, n);
      return Response.json(handler(body, n));
    }),
  );
  return calls;
}

/** Runs the tasks in order, as the Set up page does, and gives what each returned. */
async function runAll(tasks: { id: string; run: () => Promise<unknown> }[]) {
  const results: Record<string, unknown> = {};
  for (const t of tasks) results[t.id] = await t.run();
  return results;
}

const page = (items: unknown[]) => () => ({ items, next_cursor: null });

/** The routes a fresh deployment's setup calls, with nothing made before. */
const freshRoutes = (more: Record<string, Handler> = {}): Record<string, Handler> => ({
  "PUT /v1/onboarding/owner": () => ({ id: "u-owner" }),
  "GET /v1/domains": page([]),
  "POST /v1/domains": () => domain(),
  "GET /v1/users": page([]),
  "POST /v1/users": (_body, n) => ({ id: `u${n}` }),
  "GET /v1/mailboxes?scope=admin": page([]),
  "POST /v1/mailboxes": (body, n) => ({ id: `mb${n}`, addresses: [(body as { address: string }).address] }),
  "PUT /v1/defaults": () => ({}),
  "POST /v1/onboarding/team": () => ({}),
  "POST /v1/onboarding/web-address": () => ({ done: true, detail: "DNS record added." }),
  "POST /v1/onboarding/access": () => ({ done: true, detail: null }),
  "POST /v1/onboarding/finish": () => ({ web_url: "https://mail.example.com" }),
  ...more,
});

describe("buildTasks", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("sets up a fresh deployment step by step, ending with Finish", async () => {
    const calls = fakeApi(freshRoutes());
    const onFinished = vi.fn();
    const tasks = buildTasks(plan({ people: [person("ann")] }), setup(false, false), onFinished);
    expect(tasks.map((t) => [t.id, t.label])).toEqual([
      ["owner", "Make owner@gmail.com the owner"],
      ["domain", "Turn on Email Routing and Email Sending for example.com"],
      ["people", "Add 1 person"],
      ["mailboxes", "Create mailboxes"],
      ["defaults", "Save the default settings and theme"],
      ["team", "Create the Zero Trust team acme.cloudflareaccess.com"],
      ["web", "Serve the web inbox at mail.example.com"],
      ["access", "Protect it with Cloudflare Access"],
      ["finish", "Finish"],
    ]);
    const results = await runAll(tasks);
    expect(results).toMatchObject({ domain: { detail: null }, web: { detail: "DNS record added." }, access: { detail: null } });
    expect(onFinished).toHaveBeenCalledWith("https://mail.example.com");
    expect(calls.find((c) => c.route === "PUT /v1/onboarding/owner")!.body).toEqual({ email: "owner@gmail.com" });
    expect(calls.find((c) => c.route === "POST /v1/domains")!.body).toEqual({ name: "example.com", mode: "api" });
    expect(calls.find((c) => c.route === "POST /v1/onboarding/team")!.body).toEqual({ name: "acme" });
    expect(calls.find((c) => c.route === "PUT /v1/defaults")!.body).toEqual(EMPTY_PLAN.defaults);
  });

  it("leaves out people, and the sign-in steps that Worker variables or an existing team already cover", () => {
    expect(buildTasks(plan(), setup(true, false), vi.fn()).map((t) => t.id)).toEqual(["owner", "domain", "mailboxes", "defaults", "finish"]);
    const ids = buildTasks(plan({ people: [person("ann"), person("bob")] }), setup(false, true), vi.fn()).map((t) => t.id);
    expect(ids).toEqual(["owner", "domain", "people", "mailboxes", "defaults", "web", "access", "finish"]);
  });

  it("counts the people it adds", () => {
    const tasks = buildTasks(plan({ people: [person("ann"), person("bob")] }), setup(true, false), vi.fn());
    expect(tasks.find((t) => t.id === "people")!.label).toBe("Add 2 people");
  });

  describe("domain", () => {
    const runDomain = async (routes: Record<string, Handler>) => {
      const calls = fakeApi(freshRoutes(routes));
      const tasks = buildTasks(plan(), setup(true, false), vi.fn());
      return { calls, result: await tasks.find((t) => t.id === "domain")!.run() };
    };

    it("runs setup again on a domain an earlier run added", async () => {
      const { calls, result } = await runDomain({
        "GET /v1/domains": page([domain({ id: "d7", name: "other.org" }), domain({ id: "d9" })]),
        "POST /v1/domains/d9/setup": () => domain({ id: "d9", warnings: ["Merge your SPF record.", "Check DMARC."] }),
      });
      expect(calls.map((c) => c.route)).toEqual(["GET /v1/domains", "POST /v1/domains/d9/setup"]);
      expect(result).toEqual({ detail: "Merge your SPF record. Check DMARC." });
    });

    it("warns, naming the steps left, when setup did not finish", async () => {
      const steps: DomainSetupStep[] = [
        { step: "check_zone", status: "done" },
        { step: "enable_routing", status: "failed", detail: "Email Routing is off." },
        { step: "routing_rule", status: "manual" },
      ];
      const { result } = await runDomain({ "POST /v1/domains": () => domain({ setup: steps }) });
      expect(result).toEqual({ warning: true, detail: "Email Routing is off. routing_rule You can run it again under Admin → Domains." });
    });

    it("warns when the domain is not active yet, though no step failed", async () => {
      const { result } = await runDomain({ "POST /v1/domains": () => domain({ status: "pending" as Domain["status"] }) });
      expect(result).toMatchObject({ warning: true, detail: expect.stringContaining("You can run it again under Admin → Domains.") });
    });
  });

  it("adds people, updating those who already exist, and gives domain admins the domain", async () => {
    const calls = fakeApi(
      freshRoutes({
        "GET /v1/users": page([{ id: "u-bob", email: "bob@gmail.com" }]),
        "PATCH /v1/users/u-bob": () => ({ id: "u-bob" }),
      }),
    );
    const people = [person("ann", { email: " Ann@Gmail.com ", role: "domain_admin" }), person("bob", { role: "member" })];
    await runAll(buildTasks(plan({ people }), setup(true, false), vi.fn()));
    expect(calls.filter((c) => c.route.includes("/v1/users/") || c.route === "POST /v1/users")).toEqual([
      { route: "POST /v1/users", body: { email: "ann@gmail.com", role: "domain_admin", domain_ids: ["d1"] } },
      { route: "PATCH /v1/users/u-bob", body: { role: "member", domain_ids: [] } },
    ]);
  });

  describe("mailboxes", () => {
    it("makes the owner's mailbox, shared with those who share it, and one for each who has their own", async () => {
      const calls = fakeApi(freshRoutes());
      const people = [
        person("ann", { name: " Ann Lee " }),
        person("bob", { mailbox: "shared" }),
        person("cat", { mailbox: "none" }),
        person("dan", { local: "dan.d" }),
      ];
      const results = await runAll(buildTasks(plan({ people }), setup(true, false), vi.fn()));
      expect(calls.filter((c) => c.route === "POST /v1/mailboxes").map((c) => c.body)).toEqual([
        { display_name: "Olive Owner", address: "olive@example.com", user_ids: ["u-owner", "u2"] },
        { display_name: "Ann Lee", address: "ann@example.com", user_ids: ["u1"] },
        { display_name: "dan.d", address: "dan.d@example.com", user_ids: ["u4"] },
      ]);
      expect(results.mailboxes).toEqual({ detail: "olive@example.com and 2 more" });
    });

    it("adds people to mailboxes an earlier run made, keeping who is there", async () => {
      const calls = fakeApi(
        freshRoutes({
          "GET /v1/mailboxes?scope=admin": page([{ id: "mb-olive", addresses: ["olive@example.com"] }]),
          "GET /v1/mailboxes/mb-olive": () => ({ user_ids: ["u-old", "u-owner"] }),
          "PATCH /v1/mailboxes/mb-olive": () => ({}),
        }),
      );
      const results = await runAll(buildTasks(plan({ ownerName: " " }), setup(true, false), vi.fn()));
      expect(calls.filter((c) => c.route.includes("/v1/mailboxes")).map((c) => c.route)).toEqual([
        "GET /v1/mailboxes?scope=admin",
        "GET /v1/mailboxes/mb-olive",
        "PATCH /v1/mailboxes/mb-olive",
      ]);
      expect(calls.find((c) => c.route === "PATCH /v1/mailboxes/mb-olive")!.body).toEqual({ user_ids: ["u-old", "u-owner"] });
      expect(results.mailboxes).toEqual({ detail: "olive@example.com" });
    });

    it("names the owner's mailbox by its address when the owner gave no name", async () => {
      const calls = fakeApi(freshRoutes());
      await runAll(buildTasks(plan({ ownerName: " " }), setup(true, false), vi.fn()));
      expect(calls.find((c) => c.route === "POST /v1/mailboxes")!.body).toMatchObject({ display_name: "olive" });
    });
  });
});
