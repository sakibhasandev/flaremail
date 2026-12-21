// A stand-in for the Cloudflare API, for trying setup on your own machine
// without a Cloudflare account: `pnpm dev:setup` starts it and points the local
// Worker at it (FLAREMAIL_CF_API_URL). It answers the calls flaremail makes,
// keeps what they create in memory, and logs each one, so you can see what
// setup would do in a real account. Nothing leaves your machine.
//
// The account has one zone, flaremail.localhost. Browsers send every name
// under .localhost to your own machine, so the web inbox that setup puts at
// webmail.flaremail.localhost opens on the local Worker.
//
//   node scripts/dev-cloudflare.mjs [port]    (default 8790)

import { createServer } from "node:http";
import { randomUUID } from "node:crypto";

const PORT = Number(process.argv[2] ?? process.env.PORT ?? 8790);
const ACCOUNT = { id: "local-account", name: "Local test account" };
const ZONES = [{ id: "zone-flaremail-localhost", name: "flaremail.localhost", status: "active", account: ACCOUNT }];

/** Everything setup creates, by kind. */
const state = {
  dns: [], // { id, zone_id, type, name, content, proxied, comment }
  workerDomains: [], // { id, hostname, service, zone_id }
  routing: new Set(), // zone IDs with Email Routing on
  rules: [], // { id, zone_id, ... }
  sending: [], // { id, zone_id, name, settings }
  subscriptions: [],
  org: null, // { name, auth_domain }
  idps: [],
  policies: new Map(),
  apps: new Map(),
  indexes: new Map(), // Vectorize: name → { config, vectors: Map<id, number[]> }
};

const id = () => randomUUID().replaceAll("-", "").slice(0, 24);
const ok = (result, extra = {}) => ({ status: 200, body: { success: true, errors: [], messages: [], result, ...extra } });
const fail = (status, code, message) => ({ status, body: { success: false, errors: [{ code, message }], messages: [], result: null } });

const color = process.stdout.isTTY ? (c, s) => `\x1b[${c}m${s}\x1b[0m` : (_c, s) => s;

/** One route: method, path pattern with :params, and a handler of (params, query, body). */
const routes = [];
const on = (method, pattern, handler) => {
  const names = [];
  const re = new RegExp(`^${pattern.replace(/:([a-z_]+)/g, (_m, n) => (names.push(n), "([^/]+)"))}$`);
  routes.push({ method, re, names, handler });
};

// ---------------------------------------------------------------- accounts and zones

on("GET", "/accounts", () => ok([ACCOUNT]));
on("GET", "/accounts/:a/workers/subdomain", () => ok({ subdomain: "local" }));
on("GET", "/zones", (_p, q) => {
  const list = q.get("name") ? ZONES.filter((z) => z.name === q.get("name")) : ZONES;
  const page = Number(q.get("page") ?? 1);
  return ok(page === 1 ? list : [], { result_info: { page, count: list.length, total_pages: 1 } });
});
on("GET", "/zones/:z", (p) => {
  const zone = ZONES.find((z) => z.id === p.z);
  return zone ? ok(zone) : fail(404, 1001, "Invalid zone identifier");
});

// ---------------------------------------------------------------- DNS

on("GET", "/zones/:z/dns_records", (p, q) =>
  ok(
    state.dns.filter(
      (r) => r.zone_id === p.z && (!q.get("name") || r.name === q.get("name")) && (!q.get("type") || r.type === q.get("type")),
    ),
  ),
);
on("POST", "/zones/:z/dns_records", (p, _q, b) => {
  const conflict = state.dns.find((r) => r.zone_id === p.z && r.name === b.name && (r.type === "CNAME") !== (b.type === "CNAME"));
  if (conflict) return fail(400, 81053, "An A, AAAA, or CNAME record with that host already exists.");
  const record = { id: id(), zone_id: p.z, proxied: false, comment: null, ...b };
  state.dns.push(record);
  return ok(record);
});
on("PATCH", "/zones/:z/dns_records/:r", (p, _q, b) => {
  const record = state.dns.find((r) => r.id === p.r);
  if (!record) return fail(404, 81044, "Record does not exist.");
  Object.assign(record, b);
  return ok(record);
});
on("DELETE", "/zones/:z/dns_records/:r", (p) => {
  state.dns = state.dns.filter((r) => r.id !== p.r);
  return ok({ id: p.r });
});

// ---------------------------------------------------------------- Email Routing and Email Sending

on("POST", "/zones/:z/email/routing/dns", (p, _q, b) => {
  if (state.routing.has(`${p.z}:${b.name}`)) return fail(400, 2008, "Email Routing is already enabled");
  state.routing.add(`${p.z}:${b.name}`);
  // Cloudflare adds and locks these.
  for (const [n, content] of [["route1", 34], ["route2", 98], ["route3", 1]]) {
    state.dns.push({ id: id(), zone_id: p.z, type: "MX", name: b.name, content: `${n}.mx.cloudflare.net`, priority: content, proxied: false });
  }
  state.dns.push({ id: id(), zone_id: p.z, type: "TXT", name: b.name, content: "v=spf1 include:_spf.mx.cloudflare.net ~all", proxied: false });
  return ok({ name: b.name, enabled: true });
});
on("PUT", "/zones/:z/email/routing/rules/catch_all", (p, _q, b) => ok({ id: "catch-all", zone_id: p.z, ...b }));
on("POST", "/zones/:z/email/routing/rules", (p, _q, b) => {
  const rule = { id: id(), zone_id: p.z, ...b };
  state.rules.push(rule);
  return ok(rule);
});
on("DELETE", "/zones/:z/email/routing/rules/:r", (p) => {
  state.rules = state.rules.filter((r) => r.id !== p.r);
  return ok({ id: p.r });
});
on("GET", "/zones/:z/email/sending/subdomains", (p) => ok(state.sending.filter((s) => s.zone_id === p.z)));
on("POST", "/zones/:z/email/sending/subdomains", (p, _q, b) => {
  if (state.sending.some((s) => s.zone_id === p.z && s.name === b.name)) return fail(400, 2008, "Domain already exists");
  const sub = { id: id(), zone_id: p.z, name: b.name };
  state.sending.push(sub);
  return ok(sub);
});
on("PATCH", "/zones/:z/email/sending/subdomains/:s", (p, _q, b) => ok({ id: p.s, ...b }));
on("POST", "/accounts/:a/email/sending/send_raw", (_p, _q, b) => {
  console.log(color(33, `  (not sent: this stand-in only pretends to send, to ${b.recipients.join(", ")})`));
  return ok({ message_id: `<${id()}@local>`, delivered: b.recipients, queued: [], permanent_bounces: [] });
});

// ---------------------------------------------------------------- queues and event subscriptions

on("GET", "/accounts/:a/queues", () =>
  ok([
    { queue_id: "queue-events", queue_name: "flaremail-events" },
    { queue_id: "queue-email-events", queue_name: "flaremail-email-events" },
  ]),
);
on("POST", "/accounts/:a/event_subscriptions/subscriptions", (_p, _q, b) => {
  const sub = { id: id(), ...b };
  state.subscriptions.push(sub);
  return ok(sub);
});

// ---------------------------------------------------------------- Workers Custom Domains

on("GET", "/accounts/:a/workers/domains", (_p, q) =>
  ok(state.workerDomains.filter((d) => !q.get("hostname") || d.hostname === q.get("hostname"))),
);
on("PUT", "/accounts/:a/workers/domains", (_p, _q, b) => {
  const existing = state.workerDomains.find((d) => d.hostname === b.hostname);
  const domain = { id: existing?.id ?? id(), hostname: b.hostname, service: b.service, zone_id: b.zone_id };
  if (!existing) state.workerDomains.push(domain);
  return ok(domain);
});

// ---------------------------------------------------------------- Zero Trust and Access

on("GET", "/accounts/:a/access/organizations", () =>
  state.org ? ok(state.org) : fail(404, 12130, "access.api.error.not_found: organization not found"),
);
on("POST", "/accounts/:a/access/organizations", (_p, _q, b) => {
  state.org = { name: b.name, auth_domain: b.auth_domain };
  return ok(state.org);
});
on("GET", "/accounts/:a/access/identity_providers", () => ok(state.idps));
on("POST", "/accounts/:a/access/identity_providers", (_p, _q, b) => {
  const idp = { id: id(), ...b };
  state.idps.push(idp);
  return ok(idp);
});
on("POST", "/accounts/:a/access/policies", (_p, _q, b) => {
  const policy = { id: id(), ...b };
  state.policies.set(policy.id, policy);
  return ok(policy);
});
on("PUT", "/accounts/:a/access/policies/:pid", (p, _q, b) => {
  if (!state.policies.has(p.pid)) return fail(404, 12130, "policy not found");
  state.policies.set(p.pid, { id: p.pid, ...b });
  console.log(color(2, `  policy lets in: ${b.include.map((i) => i.email?.email).join(", ")}`));
  return ok(state.policies.get(p.pid));
});
on("POST", "/accounts/:a/access/apps", (_p, _q, b) => {
  const app = { id: id(), aud: id() + id(), ...b };
  state.apps.set(app.id, app);
  return ok(app);
});
on("PUT", "/accounts/:a/access/apps/:app", (p, _q, b) => {
  const app = state.apps.get(p.app);
  if (!app) return fail(404, 12130, "application not found");
  Object.assign(app, b);
  return ok(app);
});

// ---------------------------------------------------------------- Vectorize (search by meaning)

const index = (name) => state.indexes.get(name);
const noIndex = (name) => fail(404, 3000, `vectorize.index.not_found - Index name "${name}"`);
on("GET", "/accounts/:a/vectorize/v2/indexes", () => ok([...state.indexes.entries()].map(([name, i]) => ({ name, config: i.config }))));
on("POST", "/accounts/:a/vectorize/v2/indexes", (_p, _q, b) => {
  if (state.indexes.has(b.name)) return fail(409, 3002, `vectorize.index.duplicate_name - Index name "${b.name}"`);
  state.indexes.set(b.name, { config: b.config, vectors: new Map() });
  return ok({ name: b.name, config: b.config });
});
on("DELETE", "/accounts/:a/vectorize/v2/indexes/:name", (p) => (state.indexes.delete(p.name) ? ok(null) : noIndex(p.name)));
on("POST", "/accounts/:a/vectorize/v2/indexes/:name/upsert", (p, _q, _b, raw) => {
  const i = index(p.name);
  if (!i) return noIndex(p.name);
  let n = 0;
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    const v = JSON.parse(line);
    i.vectors.set(v.id, v.values);
    n++;
  }
  console.log(color(2, `  ${p.name} now holds ${i.vectors.size} vectors (+${n})`));
  return ok({ mutationId: id() });
});
on("POST", "/accounts/:a/vectorize/v2/indexes/:name/delete_by_ids", (p, _q, b) => {
  const i = index(p.name);
  if (!i) return noIndex(p.name);
  for (const v of b.ids ?? []) i.vectors.delete(v);
  return ok({ mutationId: id() });
});
on("POST", "/accounts/:a/vectorize/v2/indexes/:name/query", (p, _q, b) => {
  const i = index(p.name);
  if (!i) return noIndex(p.name);
  const norm = (v) => Math.sqrt(v.reduce((s, x) => s + x * x, 0)) || 1;
  const q = b.vector;
  const matches = [...i.vectors.entries()]
    .map(([vid, v]) => ({ id: vid, score: v.reduce((s, x, k) => s + x * q[k], 0) / (norm(v) * norm(q)) }))
    .sort((x, y) => y.score - x.score)
    .slice(0, b.topK ?? 5);
  return ok({ count: matches.length, matches });
});

// ---------------------------------------------------------------- server

/** A request's body as text, and that read as JSON, or {} when it is not JSON. */
async function readBody(req) {
  let raw = "";
  for await (const chunk of req) raw += chunk;
  try {
    return { raw, body: raw ? JSON.parse(raw) : {} };
  } catch {
    // Not JSON.
    return { raw, body: {} };
  }
}

/** The answer of the first route for the method that matches the path, or null when none does. */
function answer(method, path, query, body, raw) {
  for (const r of routes) {
    const m = r.method === method ? r.re.exec(path) : null;
    if (!m) continue;
    const params = Object.fromEntries(r.names.map((n, i) => [n, decodeURIComponent(m[i + 1])]));
    return r.handler(params, query, body, raw);
  }
  return null;
}

/** Logs a call that was answered: dim when it only read, red with the error when it failed. */
function logAnswered(method, target, out) {
  const shown = `${method.padEnd(6)} ${target}`;
  console.log(out.status < 300 ? (method === "GET" ? color(2, shown) : shown) : color(31, `${shown}  → ${out.body.errors[0].message}`));
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const path = url.pathname.replace(/^\/client\/v4/, "").replace(/\/$/, "");
  const { raw, body } = await readBody(req);
  let out = req.headers.authorization?.startsWith("Bearer ")
    ? answer(req.method, path, url.searchParams, body, raw)
    : fail(400, 9106, "Missing Authorization header");
  if (!out) {
    out = fail(404, 7003, `The local stand-in for the Cloudflare API has no ${req.method} ${path}`);
    console.log(color(31, `${req.method} ${path}${url.search}  → not handled`));
  } else {
    logAnswered(req.method, `${path}${url.search}`, out);
  }
  res.writeHead(out.status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(out.body));
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(color(1, `Stand-in Cloudflare API on http://127.0.0.1:${PORT}/client/v4 (zone: flaremail.localhost)`));
});
