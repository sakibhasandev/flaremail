// Sets up a domain for flaremail with the Cloudflare API: Email Routing to
// the Worker, with the domain's earlier routing rules removed, Email Sending,
// its settings and its delivery events.

import type { DomainCheck, DomainSetupStep } from "@flaremail/api";
import type { AppEnv } from "../env";
import type { DomainRow } from "../directory/directory";
import { ApiError } from "../lib/errors";
import { accountId, cf, CloudflareApiError, findZone, hasApiToken, withWorkerName, workerName, type Zone } from "./api";

export const EMAIL_EVENTS_QUEUE = "flaremail-email-events";

const SENDING_EVENTS = [
  "message.delivered",
  "message.deferred",
  "message.bounced",
  "message.failed",
  "message.rejected",
  "message.complained",
];

interface DnsRecord {
  id: string;
  type: string;
  name: string;
  content: string;
}

export interface SetupOutcome {
  zone_id: string | null;
  zone_name: string | null;
  status: DomainRow["status"];
  setup: DomainSetupStep[];
  warnings: string[];
  sending_subdomain_id: string | null;
}

// A step's detail is shown to the owner: an ApiError's text, without its "[code:status]" prefix.
const message = (err: unknown) => (err instanceof ApiError ? err.text : err instanceof Error ? err.message : String(err));

async function dnsRecords(env: AppEnv, zoneId: string, type: string, name: string): Promise<DnsRecord[]> {
  return cf<DnsRecord[]>(
    env,
    "GET",
    `/zones/${zoneId}/dns_records?type=${type}&name=${encodeURIComponent(name)}&per_page=100`,
  );
}

/** Cloudflare's own words for a thing that is already there: "already exists", "already enabled". */
const ALREADY = /\balready (been )?(exists?|enabled|configured|added|created)\b/i;

/**
 * Whether an error says that what a step turns on or creates is there already, so the step is
 * done: a conflict, or a refusal in those words, with any 4xx status or a 2xx one whose body says
 * it failed. Never a missing thing ("does not exist") or Cloudflare failing (5xx).
 */
function alreadyDone(err: unknown): boolean {
  if (!(err instanceof CloudflareApiError)) return false;
  if (err.httpStatus === 409) return true;
  return err.httpStatus < 500 && err.errors.some((e) => ALREADY.test(e.message ?? ""));
}

interface RoutingRule {
  id: string;
  name?: string;
  enabled: boolean;
  matchers: { type: string; field?: string; value?: string }[];
  actions: { type: string; value?: string[] }[];
  /** "wrangler" when a Worker's wrangler config manages the rule. */
  source?: string;
}

async function listRoutingRules(env: AppEnv, zoneId: string): Promise<RoutingRule[]> {
  const all: RoutingRule[] = [];
  for (let page = 1; page <= 20; page++) {
    const batch = await cf<RoutingRule[]>(env, "GET", `/zones/${zoneId}/email/routing/rules?page=${page}&per_page=50`);
    all.push(...(batch ?? []));
    if (!batch || batch.length < 50) break;
  }
  return all;
}

/**
 * The zone's routing rules for addresses on the domain that send their mail anywhere but this
 * Worker: forwarding, dropping or another Worker, left from before flaremail. Cloudflare runs
 * them ahead of the catch-all, so they would keep that mail from flaremail. Rules for the zone's
 * other domains, and the catch-all itself, are not among them.
 */
async function earlierRules(env: AppEnv, zoneId: string, domainName: string): Promise<RoutingRule[]> {
  const worker = await workerName(env);
  const suffix = `@${domainName.toLowerCase()}`;
  return (await listRoutingRules(env, zoneId)).filter(
    (r) =>
      (r.matchers ?? []).some((m) => m.type === "literal" && m.value?.toLowerCase().endsWith(suffix)) &&
      !(r.actions ?? []).some((a) => a.type === "worker" && a.value?.includes(worker)),
  );
}

function describeRule(rule: RoutingRule): string {
  const to = rule.matchers.find((m) => m.type === "literal")?.value ?? rule.name ?? rule.id;
  const action = rule.actions?.[0];
  const where =
    action?.type === "forward"
      ? (action.value ?? []).join(", ")
      : action?.type === "worker"
        ? `the ${(action.value ?? []).join(", ")} Worker`
        : "dropped";
  return `${to} → ${where}${rule.enabled ? "" : " (turned off)"}`;
}

function describeRules(rules: RoutingRule[]): string {
  const shown = rules.slice(0, 5).map(describeRule);
  if (rules.length > 5) shown.push(`${rules.length - 5} more`);
  return shown.join("; ");
}

async function deleteRule(env: AppEnv, zoneId: string, ruleId: string): Promise<void> {
  try {
    await cf(env, "DELETE", `/zones/${zoneId}/email/routing/rules/${ruleId}`);
  } catch (err) {
    if (!(err instanceof CloudflareApiError && err.httpStatus === 404)) throw err;
  }
}

/** Deletes the domain's earlier routing rules, once its mail can reach the Worker without them. */
async function removeEarlierRules(
  env: AppEnv,
  zoneId: string,
  domainName: string,
  warnings: string[],
): Promise<DomainSetupStep> {
  const step = "remove_old_rules";
  let rules: RoutingRule[];
  try {
    rules = await earlierRules(env, zoneId, domainName);
  } catch (err) {
    return { step, status: "failed", detail: `Could not list the zone's routing rules: ${message(err)}` };
  }
  if (!rules.length) return { step, status: "done", detail: "There were none." };
  const removed: RoutingRule[] = [];
  const failed: string[] = [];
  for (const rule of rules) {
    try {
      await deleteRule(env, zoneId, rule.id);
      removed.push(rule);
    } catch (err) {
      failed.push(`${describeRule(rule)} (${message(err)})`);
    }
  }
  const fromWrangler = removed.filter((r) => r.source === "wrangler");
  if (fromWrangler.length) {
    warnings.push(
      `A Worker's wrangler config made the removed routing ${fromWrangler.length === 1 ? "rule" : "rules"} ${describeRules(fromWrangler)}. Deploying that Worker again brings ${fromWrangler.length === 1 ? "it" : "them"} back: take ${fromWrangler.length === 1 ? "it" : "them"} out of its config.`,
    );
  }
  const done = removed.length ? `Removed ${describeRules(removed)}.` : "";
  if (failed.length) {
    return {
      step,
      status: "failed",
      detail: `${done ? `${done} ` : ""}Could not remove ${failed.join("; ")}. Delete ${failed.length === 1 ? "it" : "them"} under Email Routing → Routing rules, or run setup again.`,
    };
  }
  return { step, status: "done", detail: done };
}

/**
 * What setting a domain up would run into, without changing anything: the checks of the
 * setup's first step, and the warnings it would give.
 */
export async function checkDomain(env: AppEnv, name: string): Promise<Omit<DomainCheck, "added">> {
  const out = { name, zone_name: null as string | null, problems: [] as string[], warnings: [] as string[] };
  const zone = await findZone(env, name);
  if (!zone) {
    out.problems.push(`No zone in this Cloudflare account contains ${name}.`);
    return out;
  }
  out.zone_name = zone.name;
  if (zone.status !== "active") {
    out.problems.push(`The zone ${zone.name} is ${zone.status}, not active. Finish adding it to Cloudflare first.`);
    return out;
  }
  const mx = await dnsRecords(env, zone.id, "MX", name);
  const foreign = mx.filter((r) => !/\.mx\.cloudflare\.net\.?$/i.test(r.content));
  if (foreign.length) {
    out.problems.push(
      `${name} receives mail elsewhere today (MX ${foreign.map((r) => r.content).join(", ")}). Email Routing needs to be its only mail server: remove those MX records in Cloudflare DNS first, once you are ready to move.`,
    );
  }
  const spf = (await dnsRecords(env, zone.id, "TXT", name)).filter((r) => /v=spf1/i.test(r.content));
  if (spf.length && !spf.some((r) => /_spf\.mx\.cloudflare\.net/i.test(r.content))) {
    out.warnings.push(`${name} already has an SPF record. You will need to add "include:_spf.mx.cloudflare.net" to it by hand.`);
  }
  if ((await dnsRecords(env, zone.id, "TXT", `_dmarc.${name}`)).length === 0) {
    out.warnings.push(
      "Cloudflare will add a DMARC record with p=reject. If another service also sends mail for this domain, make sure its mail passes DMARC.",
    );
  }
  if (zone.name !== name) {
    out.warnings.push(`${name} is a subdomain, so flaremail adds a routing rule for each address instead of a catch-all.`);
  }
  // Without Email Routing on yet, or with a token that cannot read rules, there is nothing to report.
  const rules = await earlierRules(env, zone.id, name).catch(() => []);
  if (rules.length) {
    out.warnings.push(
      `Email Routing sends some of ${name}'s mail elsewhere today: ${describeRules(rules)}. Setup deletes ${rules.length === 1 ? "that rule" : "those rules"}, so the mail comes to flaremail instead.`,
    );
  }
  return out;
}

export async function runDomainSetup(env: AppEnv, domain: DomainRow): Promise<SetupOutcome> {
  const steps: DomainSetupStep[] = [];
  const warnings: string[] = [];
  const out: SetupOutcome = {
    zone_id: domain.zone_id,
    zone_name: domain.zone_name,
    status: "error",
    setup: steps,
    warnings,
    sending_subdomain_id: domain.sending_subdomain_id,
  };

  // 1. The domain must be in this account, on Cloudflare DNS, with no MX records pointing elsewhere.
  // A call that fails fails the step, so the domain is kept and setup can run again.
  const unchecked = (err: unknown) => {
    steps.push({ step: "check_zone", status: "failed", detail: message(err) });
    return out;
  };
  let zone: Zone | null;
  try {
    zone = await findZone(env, domain.name);
  } catch (err) {
    return unchecked(err);
  }
  if (!zone) {
    steps.push({ step: "check_zone", status: "failed", detail: "No zone in this account contains this domain." });
    return out;
  }
  out.zone_id = zone.id;
  out.zone_name = zone.name;
  if (zone.status !== "active") {
    steps.push({ step: "check_zone", status: "failed", detail: `The zone ${zone.name} is ${zone.status}, not active.` });
    return out;
  }
  let mx: DnsRecord[], txt: DnsRecord[], dmarcBefore: DnsRecord[];
  try {
    mx = await dnsRecords(env, zone.id, "MX", domain.name);
    txt = await dnsRecords(env, zone.id, "TXT", domain.name);
    dmarcBefore = await dnsRecords(env, zone.id, "TXT", `_dmarc.${domain.name}`);
  } catch (err) {
    return unchecked(err);
  }
  const foreign = mx.filter((r) => !/\.mx\.cloudflare\.net\.?$/i.test(r.content));
  if (foreign.length) {
    steps.push({
      step: "check_zone",
      status: "failed",
      detail: `MX records point elsewhere (${foreign.map((r) => r.content).join(", ")}). Email Routing needs sole control of MX records: remove them first.`,
    });
    return out;
  }
  steps.push({ step: "check_zone", status: "done", detail: `Zone ${zone.name}` });
  const spf = txt.filter((r) => /v=spf1/i.test(r.content));

  // 2. Email Routing: Cloudflare adds and locks the MX, SPF and DKIM records. `name` is only for
  // a subdomain: Cloudflare refuses the zone's own name there (2007, "must be a subdomain").
  const isSubdomain = zone.name !== domain.name;
  try {
    await cf(env, "POST", `/zones/${zone.id}/email/routing/dns`, isSubdomain ? { name: domain.name } : {});
    steps.push({ step: "enable_routing", status: "done" });
  } catch (err) {
    if (alreadyDone(err)) steps.push({ step: "enable_routing", status: "done", detail: "Already enabled." });
    else {
      steps.push({ step: "enable_routing", status: "failed", detail: message(err) });
      return out;
    }
  }
  if (spf.length && !spf.some((r) => /_spf\.mx\.cloudflare\.net/i.test(r.content))) {
    warnings.push(
      `${domain.name} already has an SPF record, and Cloudflare does not merge into it. Add "include:_spf.mx.cloudflare.net" to it by hand.`,
    );
  }

  // 3. Routing: a catch-all rule to the Worker on an apex domain; one rule per address on a subdomain.
  if (isSubdomain) {
    steps.push({
      step: "routing_rule",
      status: "skipped",
      detail: "Subdomains cannot have a catch-all rule. flaremail creates a rule for each address.",
    });
  } else {
    try {
      const worker = await withWorkerName(env, async (worker) => {
        await cf(env, "PUT", `/zones/${zone.id}/email/routing/rules/catch_all`, {
          name: "flaremail",
          enabled: true,
          matchers: [{ type: "all" }],
          actions: [{ type: "worker", value: [worker] }],
        });
        return worker;
      });
      steps.push({ step: "routing_rule", status: "done", detail: `Catch-all to the ${worker} Worker.` });
    } catch (err) {
      steps.push({ step: "routing_rule", status: "failed", detail: message(err) });
      return out;
    }
  }
  out.status = "active";

  // 4. Rules from before flaremail would still take their addresses' mail. They go only now that
  // the catch-all points at the Worker, so that mail is not left with nowhere to go.
  steps.push(await removeEarlierRules(env, zone.id, domain.name, warnings));

  // 5. Email Sending. Cloudflare adds bounce records, a DKIM key and, if there is none, a DMARC record.
  let subdomainId = domain.sending_subdomain_id;
  try {
    const created = await cf<{ id?: string; tag?: string }>(env, "POST", `/zones/${zone.id}/email/sending/subdomains`, {
      name: domain.name,
    });
    subdomainId = created.id ?? created.tag ?? null;
    steps.push({ step: "enable_sending", status: "done" });
  } catch (err) {
    if (alreadyDone(err)) {
      // Without the list the identifier is unknown, and the settings step says so.
      const list = await cf<{ id?: string; tag?: string; name: string }[]>(
        env,
        "GET",
        `/zones/${zone.id}/email/sending/subdomains`,
      ).catch(() => []);
      const found = list.find((s) => s.name === domain.name);
      subdomainId = found?.id ?? found?.tag ?? subdomainId;
      steps.push({ step: "enable_sending", status: "done", detail: "Already enabled." });
    } else {
      steps.push({ step: "enable_sending", status: "failed", detail: message(err) });
      warnings.push("Sending is not set up for this domain. Mail can be received but not sent from it.");
      return out;
    }
  }
  out.sending_subdomain_id = subdomainId;
  if (dmarcBefore.length === 0) {
    warnings.push(
      "Cloudflare added a DMARC record with p=reject. If another service also sends mail for this domain, make sure its mail passes DMARC.",
    );
  }

  // 6. Settings: deliver to the other recipients when one is suppressed, and keep no message previews.
  if (subdomainId) {
    try {
      await cf(env, "PATCH", `/zones/${zone.id}/email/sending/subdomains/${subdomainId}`, {
        drop_suppressed_recipients: true,
        preview_enabled: false,
      });
      steps.push({ step: "sending_settings", status: "done" });
    } catch (err) {
      steps.push({ step: "sending_settings", status: "failed", detail: message(err) });
    }
  } else {
    steps.push({ step: "sending_settings", status: "failed", detail: "Email Sending did not return the domain's identifier." });
  }

  // 7. Delivery events go to a queue that the Worker consumes.
  steps.push(await subscribeToEvents(env, zone.id, domain.name));
  return out;
}

interface EventSubscription {
  id: string;
  name: string;
  enabled: boolean;
  source: { type: string; zone_id?: string; domain?: string };
  destination: { type: string; queue_id?: string };
  events: string[];
}

async function listEventSubscriptions(env: AppEnv, account: string): Promise<EventSubscription[]> {
  const all: EventSubscription[] = [];
  for (let page = 1; page <= 25; page++) {
    const batch = await cf<EventSubscription[]>(
      env,
      "GET",
      `/accounts/${account}/event_subscriptions/subscriptions?page=${page}&per_page=20`,
    );
    all.push(...(batch ?? []));
    if (!batch || batch.length < 20) break;
  }
  return all;
}

/** Whether the account still has a queue with this ID, or null when the API cannot tell. */
async function queueExists(env: AppEnv, account: string, queueId: string): Promise<boolean | null> {
  try {
    await cf(env, "GET", `/accounts/${account}/queues/${queueId}`);
    return true;
  } catch (err) {
    return err instanceof CloudflareApiError && err.httpStatus === 404 ? false : null;
  }
}

/**
 * Subscribes the events queue to the domain's Email Sending events. Cloudflare allows one
 * subscription per domain, so one that is already there is reused: kept if it reaches the
 * queue, or replaced if it is flaremail's own and reaches a queue that is gone or renamed.
 * One that belongs to something else is left alone, and the owner is told.
 */
async function subscribeToEvents(env: AppEnv, zoneId: string, domainName: string): Promise<DomainSetupStep> {
  const step = "event_subscription";
  const createCommand = `wrangler queues subscription create ${EMAIL_EVENTS_QUEUE} --source email.sending --events ${SENDING_EVENTS.join(",")} --zone-id ${zoneId} --domain ${domainName}`;
  try {
    const account = await accountId(env);
    if (!account) throw new Error("The account ID is unknown. Set CF_ACCOUNT_ID.");
    const queues = await cf<{ queue_id: string; queue_name: string }[]>(
      env,
      "GET",
      `/accounts/${account}/queues?name=${EMAIL_EVENTS_QUEUE}`,
    );
    const queue = queues.find((q) => q.queue_name === EMAIL_EVENTS_QUEUE);
    if (!queue) throw new Error(`The queue ${EMAIL_EVENTS_QUEUE} does not exist.`);
    const base = `/accounts/${account}/event_subscriptions/subscriptions`;

    const existing = (await listEventSubscriptions(env, account)).find(
      (s) =>
        s.source?.type === "email.sending" &&
        s.source.domain?.toLowerCase() === domainName.toLowerCase() &&
        (!s.source.zone_id || s.source.zone_id === zoneId),
    );
    if (existing && existing.destination?.queue_id === queue.queue_id) {
      const events = [...new Set([...(existing.events ?? []), ...SENDING_EVENTS])];
      if (!existing.enabled || events.length !== (existing.events ?? []).length) {
        await cf(env, "PATCH", `${base}/${existing.id}`, { enabled: true, events });
        return { step, status: "done", detail: "Already subscribed. Turned on its missing events." };
      }
      return { step, status: "done", detail: "Already subscribed." };
    }
    let replaced: string | null = null;
    if (existing) {
      const ours = /^flaremail/i.test(existing.name ?? "");
      const target = existing.destination?.queue_id;
      const gone = target ? (await queueExists(env, account, target)) === false : false;
      if (!ours && !gone) {
        return {
          step,
          status: "manual",
          detail: `${domainName}'s delivery events already go to another queue, through the subscription "${existing.name}" (${existing.id}). Cloudflare allows one per domain. If flaremail should have them, delete that subscription in the dashboard under Queues → Subscriptions, then run setup again, or run: ${createCommand}`,
        };
      }
      await cf(env, "DELETE", `${base}/${existing.id}`);
      replaced = `Replaced the subscription "${existing.name}", which sent events to ${gone ? "a queue that no longer exists" : "another queue"}.`;
    }
    await cf(env, "POST", base, {
      name: `flaremail ${domainName}`,
      enabled: true,
      source: { type: "email.sending", zone_id: zoneId, domain: domainName },
      destination: { type: "queues.queue", queue_id: queue.queue_id },
      events: SENDING_EVENTS,
    });
    return replaced ? { step, status: "done", detail: replaced } : { step, status: "done" };
  } catch (err) {
    return {
      step,
      status: "manual",
      detail: `Could not subscribe to delivery events (${message(err)}). Run: ${createCommand}`,
    };
  }
}

/** Steps for an owner who sets the domain up in the dashboard instead. */
export function manualSetup(domainName: string, zoneName: string | null): SetupOutcome {
  const isSubdomain = zoneName !== null && zoneName !== domainName;
  return {
    zone_id: null,
    zone_name: zoneName,
    status: "active",
    sending_subdomain_id: null,
    warnings: [],
    setup: [
      { step: "check_zone", status: "manual", detail: "Check that the domain uses Cloudflare DNS and has no other MX records." },
      { step: "enable_routing", status: "manual", detail: "Turn on Email Routing for the domain." },
      {
        step: "routing_rule",
        status: "manual",
        detail: isSubdomain
          ? "Create a routing rule to the Worker for each address."
          : "Set the catch-all rule to send to the Worker.",
      },
      {
        step: "remove_old_rules",
        status: "manual",
        detail: "Delete the domain's other routing rules. Mail to their addresses goes where they say, not to flaremail.",
      },
      { step: "enable_sending", status: "manual", detail: "Turn on Email Sending for the domain." },
      {
        step: "sending_settings",
        status: "manual",
        detail: "Turn on 'Drop suppressed recipients' and turn off 'Email preview'.",
      },
      {
        step: "event_subscription",
        status: "manual",
        detail: `Subscribe the ${EMAIL_EVENTS_QUEUE} queue to the domain's Email Sending events.`,
      },
    ],
  };
}

/** Turns off the domain's catch-all rule when the domain is removed. */
export async function teardownDomain(env: AppEnv, domain: DomainRow): Promise<void> {
  if (!(await hasApiToken(env)) || !domain.zone_id || domain.zone_name !== domain.name) return;
  await cf(env, "PUT", `/zones/${domain.zone_id}/email/routing/rules/catch_all`, {
    name: "flaremail",
    enabled: false,
    matchers: [{ type: "all" }],
    actions: [{ type: "drop" }],
  });
}

export async function createAddressRule(env: AppEnv, domain: DomainRow, address: string): Promise<string | null> {
  if (!(await hasApiToken(env)) || !domain.zone_id) return null;
  const rule = await withWorkerName(env, (worker) =>
    cf<{ id: string }>(env, "POST", `/zones/${domain.zone_id}/email/routing/rules`, {
      name: `flaremail ${address}`,
      enabled: true,
      matchers: [{ type: "literal", field: "to", value: address }],
      actions: [{ type: "worker", value: [worker] }],
    }),
  );
  return rule.id;
}

export async function deleteAddressRule(env: AppEnv, domain: DomainRow, ruleId: string): Promise<void> {
  if (!(await hasApiToken(env)) || !domain.zone_id) return;
  await deleteRule(env, domain.zone_id, ruleId);
}
