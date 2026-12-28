// Sets up a domain for flaremail with the Cloudflare API: Email Routing to
// the Worker, with the domain's earlier routing rules removed, Email Sending,
// its settings and its delivery events.

import type { DomainCheck, DomainSetupStep } from "@flaremail/api";
import type { DomainOutcome, DomainServices } from "@flaremail/core/platform";
import type { DomainRow } from "@flaremail/core/directory/directory";
import { ApiError } from "@flaremail/core/lib/errors";
import { accountId, cf, CloudflareApiError, hasApiToken, lookupZone, noZoneReason, withWorkerName, workerName, type Zone } from "./api";
import type { CloudflarePlatform } from "./platform";
import { EMAIL_EVENTS_QUEUE } from "./queues";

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

// A step's detail is shown to the owner: an ApiError's text, without its "[code:status]" prefix.
const message = (err: unknown) => (err instanceof ApiError ? err.text : err instanceof Error ? err.message : String(err));

async function dnsRecords(env: CloudflarePlatform, zoneId: string, type: string, name: string): Promise<DnsRecord[]> {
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

async function listRoutingRules(env: CloudflarePlatform, zoneId: string): Promise<RoutingRule[]> {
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
async function earlierRules(env: CloudflarePlatform, zoneId: string, domainName: string): Promise<RoutingRule[]> {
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

async function deleteRule(env: CloudflarePlatform, zoneId: string, ruleId: string): Promise<void> {
  try {
    await cf(env, "DELETE", `/zones/${zoneId}/email/routing/rules/${ruleId}`);
  } catch (err) {
    if (!(err instanceof CloudflareApiError && err.httpStatus === 404)) throw err;
  }
}

/** Deletes routing rules one at a time: the ones removed, and each one that could not be, with why. */
async function deleteRules(env: CloudflarePlatform, zoneId: string, rules: RoutingRule[]): Promise<{ removed: RoutingRule[]; failed: string[] }> {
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
  return { removed, failed };
}

/** Says that removed rules a Worker's wrangler config made come back when that Worker is deployed again. */
function wranglerWarning(rules: RoutingRule[]): string {
  const one = rules.length === 1;
  return `A Worker's wrangler config made the removed routing ${one ? "rule" : "rules"} ${describeRules(rules)}. Deploying that Worker again brings ${one ? "it" : "them"} back: take ${one ? "it" : "them"} out of its config.`;
}

/** Deletes the domain's earlier routing rules, once its mail can reach the Worker without them. */
async function removeEarlierRules(
  env: CloudflarePlatform,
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
  const { removed, failed } = await deleteRules(env, zoneId, rules);
  const fromWrangler = removed.filter((r) => r.source === "wrangler");
  if (fromWrangler.length) warnings.push(wranglerWarning(fromWrangler));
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
export async function checkDomain(env: CloudflarePlatform, name: string): Promise<Omit<DomainCheck, "added">> {
  const out = { name, zone_name: null as string | null, problems: [] as string[], warnings: [] as string[] };
  const { zone, elsewhere } = await lookupZone(env, name);
  if (!zone) {
    out.problems.push(noZoneReason(name, elsewhere));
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

/** What the first step found: the zone, and the domain's records that later steps warn about. */
interface CheckedZone {
  zone: Zone;
  spf: DnsRecord[];
  dmarcBefore: DnsRecord[];
}

/**
 * 1. The domain must be in this account, on Cloudflare DNS, with no MX records pointing elsewhere.
 * A call that fails fails the step, so the domain is kept and setup can run again. Notes the zone
 * in `out` and the step in its setup; null when the step failed.
 */
async function checkZone(env: CloudflarePlatform, domain: DomainRow, out: DomainOutcome): Promise<CheckedZone | null> {
  const failed = (detail: string) => {
    out.setup.push({ step: "check_zone", status: "failed", detail });
    return null;
  };
  let zone: Zone | null;
  let elsewhere: Zone | null;
  try {
    ({ zone, elsewhere } = await lookupZone(env, domain.name));
  } catch (err) {
    return failed(message(err));
  }
  if (!zone) return failed(noZoneReason(domain.name, elsewhere));
  out.zone_id = zone.id;
  out.zone_name = zone.name;
  if (zone.status !== "active") return failed(`The zone ${zone.name} is ${zone.status}, not active.`);
  let mx: DnsRecord[], txt: DnsRecord[], dmarcBefore: DnsRecord[];
  try {
    mx = await dnsRecords(env, zone.id, "MX", domain.name);
    txt = await dnsRecords(env, zone.id, "TXT", domain.name);
    dmarcBefore = await dnsRecords(env, zone.id, "TXT", `_dmarc.${domain.name}`);
  } catch (err) {
    return failed(message(err));
  }
  const foreign = mx.filter((r) => !/\.mx\.cloudflare\.net\.?$/i.test(r.content));
  if (foreign.length) {
    return failed(
      `MX records point elsewhere (${foreign.map((r) => r.content).join(", ")}). Email Routing needs sole control of MX records: remove them first.`,
    );
  }
  out.setup.push({ step: "check_zone", status: "done", detail: `Zone ${zone.name}` });
  return { zone, spf: txt.filter((r) => /v=spf1/i.test(r.content)), dmarcBefore };
}

/**
 * 2. Email Routing: Cloudflare adds and locks the MX, SPF and DKIM records. `name` is only for
 * a subdomain: Cloudflare refuses the zone's own name there (2007, "must be a subdomain").
 */
async function enableRouting(env: CloudflarePlatform, zoneId: string, domainName: string, isSubdomain: boolean): Promise<DomainSetupStep> {
  try {
    await cf(env, "POST", `/zones/${zoneId}/email/routing/dns`, isSubdomain ? { name: domainName } : {});
    return { step: "enable_routing", status: "done" };
  } catch (err) {
    if (alreadyDone(err)) return { step: "enable_routing", status: "done", detail: "Already enabled." };
    return { step: "enable_routing", status: "failed", detail: message(err) };
  }
}

/** 3. Routing: a catch-all rule to the Worker on an apex domain; one rule per address on a subdomain. */
async function routingRule(env: CloudflarePlatform, zoneId: string, isSubdomain: boolean): Promise<DomainSetupStep> {
  if (isSubdomain) {
    return {
      step: "routing_rule",
      status: "skipped",
      detail: "Subdomains cannot have a catch-all rule. flaremail creates a rule for each address.",
    };
  }
  try {
    const worker = await withWorkerName(env, async (worker) => {
      await cf(env, "PUT", `/zones/${zoneId}/email/routing/rules/catch_all`, {
        name: "flaremail",
        enabled: true,
        matchers: [{ type: "all" }],
        actions: [{ type: "worker", value: [worker] }],
      });
      return worker;
    });
    return { step: "routing_rule", status: "done", detail: `Catch-all to the ${worker} Worker.` };
  } catch (err) {
    return { step: "routing_rule", status: "failed", detail: message(err) };
  }
}

/**
 * 5. Email Sending. Cloudflare adds bounce records, a DKIM key and, if there is none, a DMARC
 * record. With the step, the domain's sending identifier: the one Cloudflare gives, or else
 * `known`, the one from an earlier setup.
 */
async function enableSending(
  env: CloudflarePlatform,
  zoneId: string,
  domainName: string,
  known: string | null,
): Promise<{ step: DomainSetupStep; subdomainId: string | null }> {
  try {
    const created = await cf<{ id?: string; tag?: string }>(env, "POST", `/zones/${zoneId}/email/sending/subdomains`, {
      name: domainName,
    });
    return { step: { step: "enable_sending", status: "done" }, subdomainId: created.id ?? created.tag ?? null };
  } catch (err) {
    if (!alreadyDone(err)) return { step: { step: "enable_sending", status: "failed", detail: message(err) }, subdomainId: known };
    // Without the list the identifier is unknown, and the settings step says so.
    const list = await cf<{ id?: string; tag?: string; name: string }[]>(
      env,
      "GET",
      `/zones/${zoneId}/email/sending/subdomains`,
    ).catch(() => []);
    const found = list.find((s) => s.name === domainName);
    return { step: { step: "enable_sending", status: "done", detail: "Already enabled." }, subdomainId: found?.id ?? found?.tag ?? known };
  }
}

/** 6. Settings: deliver to the other recipients when one is suppressed, and keep no message previews. */
async function sendingSettings(env: CloudflarePlatform, zoneId: string, subdomainId: string | null): Promise<DomainSetupStep> {
  if (!subdomainId) return { step: "sending_settings", status: "failed", detail: "Email Sending did not return the domain's identifier." };
  try {
    await cf(env, "PATCH", `/zones/${zoneId}/email/sending/subdomains/${subdomainId}`, {
      drop_suppressed_recipients: true,
      preview_enabled: false,
    });
    return { step: "sending_settings", status: "done" };
  } catch (err) {
    return { step: "sending_settings", status: "failed", detail: message(err) };
  }
}

/** Sets a domain up, in the steps below. A step that later ones need stops setup when it fails, and setup can run again. */
export async function runDomainSetup(env: CloudflarePlatform, domain: DomainRow): Promise<DomainOutcome> {
  const steps: DomainSetupStep[] = [];
  const warnings: string[] = [];
  const out: DomainOutcome = {
    zone_id: domain.zone_id,
    zone_name: domain.zone_name,
    status: "error",
    setup: steps,
    warnings,
    sending_subdomain_id: domain.sending_subdomain_id,
  };

  // 1. The domain's zone, and its DNS records.
  const checked = await checkZone(env, domain, out);
  if (!checked) return out;
  const { zone, spf, dmarcBefore } = checked;

  // 2. Email Routing. Cloudflare does not merge its SPF into one the domain already has.
  const isSubdomain = zone.name !== domain.name;
  const routing = await enableRouting(env, zone.id, domain.name, isSubdomain);
  steps.push(routing);
  if (routing.status === "failed") return out;
  if (spf.length && !spf.some((r) => /_spf\.mx\.cloudflare\.net/i.test(r.content))) {
    warnings.push(
      `${domain.name} already has an SPF record, and Cloudflare does not merge into it. Add "include:_spf.mx.cloudflare.net" to it by hand.`,
    );
  }

  // 3. The routing rule. Once it is there, the domain's mail reaches the Worker.
  const rule = await routingRule(env, zone.id, isSubdomain);
  steps.push(rule);
  if (rule.status === "failed") return out;
  out.status = "active";

  // 4. Rules from before flaremail would still take their addresses' mail. They go only now that
  // the catch-all points at the Worker, so that mail is not left with nowhere to go.
  steps.push(await removeEarlierRules(env, zone.id, domain.name, warnings));

  // 5. Email Sending, which adds a DMARC record when the domain had none.
  const sending = await enableSending(env, zone.id, domain.name, domain.sending_subdomain_id);
  steps.push(sending.step);
  if (sending.step.status === "failed") {
    warnings.push("Sending is not set up for this domain. Mail can be received but not sent from it.");
    return out;
  }
  out.sending_subdomain_id = sending.subdomainId;
  if (dmarcBefore.length === 0) {
    warnings.push(
      "Cloudflare added a DMARC record with p=reject. If another service also sends mail for this domain, make sure its mail passes DMARC.",
    );
  }

  // 6. Email Sending's settings for the domain.
  steps.push(await sendingSettings(env, zone.id, sending.subdomainId));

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

async function listEventSubscriptions(env: CloudflarePlatform, account: string): Promise<EventSubscription[]> {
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
async function queueExists(env: CloudflarePlatform, account: string, queueId: string): Promise<boolean | null> {
  try {
    await cf(env, "GET", `/accounts/${account}/queues/${queueId}`);
    return true;
  } catch (err) {
    return err instanceof CloudflareApiError && err.httpStatus === 404 ? false : null;
  }
}

/** The events queue's ID in the account. Throws when there is no such queue. */
async function eventsQueueId(env: CloudflarePlatform, account: string): Promise<string> {
  const queues = await cf<{ queue_id: string; queue_name: string }[]>(
    env,
    "GET",
    `/accounts/${account}/queues?name=${EMAIL_EVENTS_QUEUE}`,
  );
  const queue = queues.find((q) => q.queue_name === EMAIL_EVENTS_QUEUE);
  if (!queue) throw new Error(`The queue ${EMAIL_EVENTS_QUEUE} does not exist.`);
  return queue.queue_id;
}

/** The account's subscription to the domain's Email Sending events, if it has one. */
async function domainSubscription(env: CloudflarePlatform, account: string, zoneId: string, domainName: string): Promise<EventSubscription | undefined> {
  return (await listEventSubscriptions(env, account)).find(
    (s) =>
      s.source?.type === "email.sending" &&
      s.source.domain?.toLowerCase() === domainName.toLowerCase() &&
      (!s.source.zone_id || s.source.zone_id === zoneId),
  );
}

/** Keeps a subscription that reaches the queue, turned on and with every event. */
async function keepSubscription(env: CloudflarePlatform, base: string, existing: EventSubscription): Promise<DomainSetupStep> {
  const events = [...new Set([...(existing.events ?? []), ...SENDING_EVENTS])];
  if (!existing.enabled || events.length !== (existing.events ?? []).length) {
    await cf(env, "PATCH", `${base}/${existing.id}`, { enabled: true, events });
    return { step: "event_subscription", status: "done", detail: "Already subscribed. Turned on its missing events." };
  }
  return { step: "event_subscription", status: "done", detail: "Already subscribed." };
}

/**
 * Deletes a subscription that sends the domain's events to another queue, when it is flaremail's
 * own or its queue is gone, and says what it replaces. Null when it belongs to something else.
 */
async function deleteOtherSubscription(env: CloudflarePlatform, account: string, base: string, existing: EventSubscription): Promise<string | null> {
  const ours = /^flaremail/i.test(existing.name ?? "");
  const target = existing.destination?.queue_id;
  const gone = target ? (await queueExists(env, account, target)) === false : false;
  if (!ours && !gone) return null;
  await cf(env, "DELETE", `${base}/${existing.id}`);
  return `Replaced the subscription "${existing.name}", which sent events to ${gone ? "a queue that no longer exists" : "another queue"}.`;
}

/**
 * Subscribes the events queue to the domain's Email Sending events. Cloudflare allows one
 * subscription per domain, so one that is already there is reused: kept if it reaches the
 * queue, or replaced if it is flaremail's own and reaches a queue that is gone or renamed.
 * One that belongs to something else is left alone, and the owner is told.
 */
async function subscribeToEvents(env: CloudflarePlatform, zoneId: string, domainName: string): Promise<DomainSetupStep> {
  const step = "event_subscription";
  const createCommand = `wrangler queues subscription create ${EMAIL_EVENTS_QUEUE} --source email.sending --events ${SENDING_EVENTS.join(",")} --zone-id ${zoneId} --domain ${domainName}`;
  try {
    const account = await accountId(env);
    if (!account) throw new Error("The account ID is unknown. Set CF_ACCOUNT_ID.");
    const queueId = await eventsQueueId(env, account);
    const base = `/accounts/${account}/event_subscriptions/subscriptions`;

    const existing = await domainSubscription(env, account, zoneId, domainName);
    if (existing && existing.destination?.queue_id === queueId) return await keepSubscription(env, base, existing);
    let replaced: string | null = null;
    if (existing) {
      replaced = await deleteOtherSubscription(env, account, base, existing);
      if (!replaced) {
        return {
          step,
          status: "manual",
          detail: `${domainName}'s delivery events already go to another queue, through the subscription "${existing.name}" (${existing.id}). Cloudflare allows one per domain. If flaremail should have them, delete that subscription in the dashboard under Queues → Subscriptions, then run setup again, or run: ${createCommand}`,
        };
      }
    }
    await cf(env, "POST", base, {
      name: `flaremail ${domainName}`,
      enabled: true,
      source: { type: "email.sending", zone_id: zoneId, domain: domainName },
      destination: { type: "queues.queue", queue_id: queueId },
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
function manualSetup(domainName: string, zoneName: string | null): DomainOutcome {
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
async function teardownDomain(env: CloudflarePlatform, domain: DomainRow): Promise<void> {
  if (!(await hasApiToken(env)) || !domain.zone_id || domain.zone_name !== domain.name) return;
  await cf(env, "PUT", `/zones/${domain.zone_id}/email/routing/rules/catch_all`, {
    name: "flaremail",
    enabled: false,
    matchers: [{ type: "all" }],
    actions: [{ type: "drop" }],
  });
}

/**
 * Routes a new address to this Worker, when its domain is below its zone's apex. The zone's
 * catch-all covers the apex domain's addresses, so those need no rule of their own.
 */
async function createAddressRule(env: CloudflarePlatform, domain: DomainRow, address: string): Promise<string | null> {
  if (!domain.zone_name || domain.zone_name === domain.name) return null;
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

async function deleteAddressRule(env: CloudflarePlatform, domain: DomainRow, ruleId: string): Promise<void> {
  if (!(await hasApiToken(env)) || !domain.zone_id) return;
  await deleteRule(env, domain.zone_id, ruleId);
}

/** Email Routing and Email Sending, for a domain in one of the account's zones. */
export function cloudflareDomains(env: CloudflarePlatform): DomainServices {
  return {
    automatic: () => hasApiToken(env),
    setUp: (domain) => runDomainSetup(env, domain),
    manualSteps: (domain) => manualSetup(domain.name, domain.zone_name),
    tearDown: (domain) => teardownDomain(env, domain),
    addRoute: (domain, address) => createAddressRule(env, domain, address),
    removeRoute: (domain, ruleId) => deleteAddressRule(env, domain, ruleId),
  };
}
