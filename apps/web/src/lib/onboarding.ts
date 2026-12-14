// Setting up a new deployment: the answers the setup pages collect (the plan),
// kept in this tab so a reload loses nothing, and the tasks that carry it out
// through the API once the owner confirms. Every task can run again: it finds
// what an earlier run already made and finishes the rest.

import {
  DEFAULT_DEPLOYMENT_DEFAULTS,
  type CreateMailboxRequest,
  type CreateUserRequest,
  type DeploymentDefaults,
  type Domain,
  type Mailbox,
  type OnboardingFinishResponse,
  type OnboardingSetup,
  type OnboardingStepResult,
  type Page,
  type Role,
  type User,
} from "@flaremail/api";
import { api } from "./api";

export type MailboxChoice = "own" | "shared" | "none";

export interface PersonPlan {
  /** For React lists only. */
  key: string;
  /** The address they sign in with, outside flaremail's domains. */
  email: string;
  name: string;
  role: Role;
  /** Their own mailbox at `local@domain`, a share of the owner's, or none. */
  mailbox: MailboxChoice;
  local: string;
}

export interface Plan {
  ownerEmail: string;
  ownerName: string;
  /** The owner's mailbox is `ownerLocal@domain`. */
  ownerLocal: string;
  domain: string;
  people: PersonPlan[];
  defaults: DeploymentDefaults;
  webHostname: string;
  /** For a new Zero Trust team, when the account has none. */
  teamName: string;
  /** The proxy for mail apps: the name mail apps use, and the server it runs on. Optional. */
  proxyHostname: string;
  proxyIpv4: string;
  proxyIpv6: string;
  /** The furthest step reached, so the step list can go back to any before it. */
  reached: number;
}

export const EMPTY_PLAN: Plan = {
  ownerEmail: "",
  ownerName: "",
  ownerLocal: "",
  domain: "",
  people: [],
  defaults: DEFAULT_DEPLOYMENT_DEFAULTS,
  webHostname: "",
  teamName: "",
  proxyHostname: "",
  proxyIpv4: "",
  proxyIpv6: "",
  reached: 0,
};

const KEY = "flaremail:onboarding";

export function loadPlan(): Plan {
  try {
    const raw = sessionStorage.getItem(KEY);
    if (raw) return { ...EMPTY_PLAN, ...(JSON.parse(raw) as Partial<Plan>) };
  } catch {
    // Unreadable or unavailable: start over.
  }
  return EMPTY_PLAN;
}

export function savePlan(plan: Plan) {
  try {
    sessionStorage.setItem(KEY, JSON.stringify(plan));
  } catch {
    // Optional.
  }
}

export function forgetPlan() {
  try {
    sessionStorage.removeItem(KEY);
  } catch {
    // Optional.
  }
}

export function newPerson(): PersonPlan {
  return { key: crypto.randomUUID(), email: "", name: "", role: "member", mailbox: "own", local: "" };
}

export const isEmail = (s: string) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s.trim());
export const isLocalPart = (s: string) => /^[a-z0-9!#$%&'*/=?^_`{|}~.-]+$/i.test(s) && !s.startsWith(".") && !s.endsWith(".");

/** A name for a mailbox's address: "Ann Lee" or "ann.lee@gmail.com" become "ann.lee". */
export function suggestLocal(name: string, email: string): string {
  const fromName = name
    .trim()
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]+/g, ".")
    .replace(/^\.+|\.+$/g, "");
  if (fromName) return fromName;
  return email.split("@")[0]?.toLowerCase().replace(/[^a-z0-9._-]/g, "") ?? "";
}

// ---------------------------------------------------------------- the API token

/**
 * flaremail's permissions, by the short keys the dashboard's token page fills in. A key is the permission
 * group's label without its `_read` or `_write` ending (`email_routing_rule_write` → `email_routing_rule`).
 * The page drops a key it does not know without saying so.
 */
const TOKEN_PERMISSIONS = [
  { key: "zone", type: "read" },
  { key: "dns", type: "edit" },
  { key: "zone_settings", type: "edit" },
  { key: "email_routing_rule", type: "edit" },
  { key: "email_sending", type: "edit" },
  { key: "workers_routes", type: "edit" },
  { key: "workers_scripts", type: "edit" },
  { key: "queues", type: "edit" },
  { key: "access", type: "edit" },
  { key: "access_acct", type: "edit" },
  { key: "vectorize", type: "edit" },
];

/** Opens Cloudflare's "Create API token" page with flaremail's permissions ticked. */
export const TOKEN_URL =
  "https://dash.cloudflare.com/profile/api-tokens?permissionGroupKeys=" +
  encodeURIComponent(JSON.stringify(TOKEN_PERMISSIONS)) +
  "&accountId=*&zoneId=all&name=flaremail";

// ---------------------------------------------------------------- the tasks

export type TaskState = "waiting" | "running" | "done" | "warning" | "failed";

export interface Task {
  id: string;
  label: string;
  /** Returns a note to show under the task, and whether it needs attention without stopping the rest. */
  run: () => Promise<{ detail?: string | null; warning?: boolean } | void>;
}

const list = async <T>(path: string, query?: Record<string, string>) => (await api<Page<T>>(path, { query })).items;

/** What the Set up page runs, in order. */
export function buildTasks(plan: Plan, setup: OnboardingSetup, onFinished: (url: string) => void): Task[] {
  const domain = plan.domain;
  const ownerAddress = `${plan.ownerLocal}@${domain}`;
  // Filled in as the tasks run.
  let ownerId = "";
  let domainId = "";
  const personIds = new Map<string, string>();

  const findUser = async (email: string) => (await list<User>("/v1/users")).find((u) => u.email === email.toLowerCase());

  const tasks: Task[] = [
    {
      id: "owner",
      label: `Make ${plan.ownerEmail} the owner`,
      run: async () => {
        const owner = await api<User>("/v1/onboarding/owner", { method: "PUT", body: { email: plan.ownerEmail.trim() } });
        ownerId = owner.id;
      },
    },
    {
      id: "domain",
      label: `Turn on Email Routing and Email Sending for ${domain}`,
      run: async () => {
        const existing = (await list<Domain>("/v1/domains")).find((d) => d.name === domain);
        const d = existing
          ? await api<Domain>(`/v1/domains/${existing.id}/setup`, { method: "POST", body: {} })
          : await api<Domain>("/v1/domains", { method: "POST", body: { name: domain, mode: "api" } });
        domainId = d.id;
        const failed = d.setup.filter((s) => s.status === "failed" || s.status === "manual");
        if (d.status !== "active" || failed.length) {
          return {
            warning: true,
            detail: `${failed.map((s) => s.detail ?? s.step).join(" ")} You can run it again under Admin → Domains.`,
          };
        }
        return { detail: d.warnings.join(" ") || null };
      },
    },
  ];

  if (plan.people.length) {
    tasks.push({
      id: "people",
      label: `Add ${plan.people.length === 1 ? "1 person" : `${plan.people.length} people`}`,
      run: async () => {
        for (const p of plan.people) {
          const email = p.email.trim().toLowerCase();
          const domainIds = p.role === "domain_admin" ? [domainId] : [];
          const found = await findUser(email);
          if (found) {
            const u = await api<User>(`/v1/users/${found.id}`, { method: "PATCH", body: { role: p.role, domain_ids: domainIds } });
            personIds.set(p.key, u.id);
          } else {
            const body: CreateUserRequest = { email, role: p.role, domain_ids: domainIds };
            const u = await api<User>("/v1/users", { method: "POST", body });
            personIds.set(p.key, u.id);
          }
        }
      },
    });
  }

  tasks.push({
    id: "mailboxes",
    label: "Create mailboxes",
    run: async () => {
      const mailboxes = await list<Mailbox>("/v1/mailboxes", { scope: "admin" });
      const ensure = async (address: string, displayName: string, userIds: string[]) => {
        const found = mailboxes.find((m) => m.addresses.includes(address));
        if (found) {
          const detail = await api<{ user_ids: string[] }>(`/v1/mailboxes/${found.id}`);
          const all = [...new Set([...detail.user_ids, ...userIds])];
          await api(`/v1/mailboxes/${found.id}`, { method: "PATCH", body: { user_ids: all } });
        } else {
          const body: CreateMailboxRequest = { display_name: displayName, address, user_ids: userIds };
          mailboxes.push(await api<Mailbox>("/v1/mailboxes", { method: "POST", body }));
        }
      };
      const sharers = plan.people.filter((p) => p.mailbox === "shared").map((p) => personIds.get(p.key)!);
      await ensure(ownerAddress, plan.ownerName.trim() || plan.ownerLocal, [ownerId, ...sharers]);
      for (const p of plan.people.filter((p) => p.mailbox === "own")) {
        await ensure(`${p.local}@${domain}`, p.name.trim() || p.local, [personIds.get(p.key)!]);
      }
      const count = 1 + plan.people.filter((p) => p.mailbox === "own").length;
      return { detail: count === 1 ? ownerAddress : `${ownerAddress} and ${count - 1} more` };
    },
  });

  tasks.push({
    id: "defaults",
    label: "Save the default settings and theme",
    run: async () => {
      await api("/v1/defaults", { method: "PUT", body: plan.defaults });
    },
  });

  if (!setup.sign_in.from_vars) {
    if (!setup.zero_trust) {
      tasks.push({
        id: "team",
        label: `Create the Zero Trust team ${plan.teamName}.cloudflareaccess.com`,
        run: async () => {
          await api("/v1/onboarding/team", { method: "POST", body: { name: plan.teamName } });
        },
      });
    }
    tasks.push({
      id: "web",
      label: `Serve the web inbox at ${plan.webHostname}`,
      run: async () => {
        const r = await api<OnboardingStepResult>("/v1/onboarding/web-address", { method: "POST", body: { hostname: plan.webHostname } });
        return { detail: r.detail };
      },
    });
    tasks.push({
      id: "access",
      label: "Protect it with Cloudflare Access",
      run: async () => {
        const r = await api<OnboardingStepResult>("/v1/onboarding/access", { method: "POST", body: {} });
        return { detail: r.detail };
      },
    });
  }

  tasks.push({
    id: "finish",
    label: "Finish",
    run: async () => {
      const r = await api<OnboardingFinishResponse>("/v1/onboarding/finish", { method: "POST", body: {} });
      onFinished(r.web_url);
    },
  });
  return tasks;
}
