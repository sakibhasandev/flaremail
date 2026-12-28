// flaremail's install counter (README.md).
//
//   PUT    /v1/installs/:id   {"version": "1.2.0"}   a deployment says it exists, once a day
//   DELETE /v1/installs/:id                         its owner turned counting off
//   GET    /v1/count                                how many installs, public
//   GET    /v1/badge                                the same, for a shields.io badge
//
// The ID is a random UUID the deployment made. The counter stores it with the
// version and when it was first and last heard from, and nothing else: the
// request comes from the deployment's Worker, so the address it arrives from
// is Cloudflare's, not the owner's.

/** An install counts while it has been heard from in this long. Deployments send once a day. */
export const ACTIVE_MS = 7 * 24 * 60 * 60_000;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const VERSION = /^[0-9A-Za-z.+-]{1,32}$/;
const MAX_BODY = 1024;

const json = (body: unknown, status = 200, headers: HeadersInit = {}) =>
  Response.json(body, { status, headers: { "Cache-Control": "no-store", ...headers } });
const error = (status: number, message: string) => json({ error: message }, status);

/** Public, and fine to cache for a while: the numbers move once a day. */
const PUBLIC = { "Access-Control-Allow-Origin": "*", "Cache-Control": "public, max-age=3600" };

export interface Count {
  /** Installs heard from in the last 7 days. */
  active: number;
  /** Every install that has sent its count and not turned counting off since. */
  total: number;
  /** Active installs by the release they run. */
  versions: Record<string, number>;
}

async function count(env: Env, now: number): Promise<Count> {
  const since = now - ACTIVE_MS;
  const [totals, versions] = await env.DB.batch<{ active?: number; total?: number; version?: string; n?: number }>([
    env.DB.prepare("SELECT COUNT(*) AS total, COALESCE(SUM(last_seen >= ?1), 0) AS active FROM installs").bind(since),
    env.DB.prepare("SELECT version, COUNT(*) AS n FROM installs WHERE last_seen >= ?1 GROUP BY version ORDER BY n DESC").bind(since),
  ]);
  const t = totals!.results[0]!;
  return {
    active: t.active ?? 0,
    total: t.total ?? 0,
    versions: Object.fromEntries(versions!.results.map((r) => [r.version!, r.n!])),
  };
}

/**
 * The request's body as text, or null when it is longer than MAX_BODY bytes. Anyone can send
 * here, so a body is refused by the length it declares, and one that declares none, or less
 * than it sends, is read no further than the limit.
 */
async function readBody(request: Request): Promise<string | null> {
  if (Number(request.headers.get("Content-Length") ?? 0) > MAX_BODY) return null;
  if (!request.body) return "";
  const reader = request.body.getReader();
  const bytes = new Uint8Array(MAX_BODY);
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (size + value.byteLength > MAX_BODY) {
      await reader.cancel();
      return null;
    }
    bytes.set(value, size);
    size += value.byteLength;
  }
  return new TextDecoder().decode(bytes.subarray(0, size));
}

async function readVersion(request: Request): Promise<string | null> {
  const text = await readBody(request);
  if (text === null) return null;
  try {
    const body = JSON.parse(text) as { version?: unknown };
    return typeof body.version === "string" && VERSION.test(body.version) ? body.version : null;
  } catch {
    return null;
  }
}

/** PUT and DELETE on one install: its send, and turning counting off. */
async function installRequest(request: Request, env: Env, id: string, now: number): Promise<Response> {
  if (!UUID.test(id)) return error(400, "The ID must be a random (version 4) UUID, in lowercase.");
  if (request.method === "PUT") return saveInstall(request, env, id, now);
  if (request.method === "DELETE") {
    await env.DB.prepare("DELETE FROM installs WHERE id = ?1").bind(id).run();
    return new Response(null, { status: 204 });
  }
  return error(405, "Use PUT or DELETE.");
}

/** Stores a deployment's send: its version, and when it was first and last heard from. */
async function saveInstall(request: Request, env: Env, id: string, now: number): Promise<Response> {
  const version = await readVersion(request);
  if (!version) return error(400, 'Send {"version": "1.2.0"}.');
  await env.DB.prepare(
    `INSERT INTO installs (id, version, first_seen, last_seen) VALUES (?1, ?2, ?3, ?3)
     ON CONFLICT (id) DO UPDATE SET version = excluded.version, last_seen = excluded.last_seen`,
  )
    .bind(id, version, now)
    .run();
  return new Response(null, { status: 204 });
}

/** GET /v1/count and /v1/badge. */
async function countRequest(request: Request, env: Env, pathname: string, now: number): Promise<Response> {
  if (request.method !== "GET" && request.method !== "HEAD") return error(405, "Use GET.");
  const c = await count(env, now);
  if (pathname === "/v1/count") return json(c, 200, PUBLIC);
  // https://shields.io/badges/endpoint-badge. Installs send once a day, so shields.io may keep it an hour.
  return json({ schemaVersion: 1, label: "installs", message: String(c.active), color: "f38020", cacheSeconds: 3600 }, 200, PUBLIC);
}

export default {
  async fetch(request, env): Promise<Response> {
    const url = new URL(request.url);
    const now = Date.now();

    const install = /^\/v1\/installs\/([^/]+)$/.exec(url.pathname);
    if (install) return installRequest(request, env, install[1]!, now);
    if (url.pathname === "/v1/count" || url.pathname === "/v1/badge") return countRequest(request, env, url.pathname, now);

    if (url.pathname === "/" && request.method === "GET") {
      return new Response(
        "flaremail's install counter. GET /v1/count for the numbers; what it stores: https://github.com/sakibhasandev/flaremail/tree/main/apps/counter\n",
        { headers: { "Content-Type": "text/plain; charset=utf-8" } },
      );
    }
    return error(404, "Not found.");
  },
} satisfies ExportedHandler<Env>;
