// Updating the proxy for mail apps from Admin, Mail apps, without signing in
// to its server.
//
// The install script leaves an updater on the server (proxy/install.ts) that
// asks GET /proxy/update once a minute whether the owner asked for an update.
// Like the install script beside it, that endpoint takes no credential. So it
// tells the updater nothing secret (the proxy's name, which DNS shows, and when
// the owner last asked), and what the updater says (that it asked, and how its
// last update went) only ever changes which fixed message the owner sees.
// Which version runs, the Worker reads from the proxy itself, on port 80.

import type { ProxyUpdateState, ProxyUpdateStatus } from "@flaremail/api";
import type { AppEnv } from "../env";
import { SETTING } from "../config";

/** Where the proxy says which version it runs (apps/proxy/cmd/flaremail-proxy). */
export const VERSION_PATH = "/flaremail-proxy/version";

/** A version as the proxy reports it: this deployment's are 12 hex digits, a build by hand says "dev". */
const VERSION = /^[0-9a-z][0-9a-z._-]{0,63}$/i;

/** A check-in is written down at most this often, unless it is the first since the owner asked. */
const CHECK_IN_WRITE_MS = 20_000;

let latest: string | null | undefined;

/** This deployment's version of the proxy, which the web build wrote beside its source. */
export async function latestProxyVersion(env: AppEnv): Promise<string | null> {
  if (latest !== undefined) return latest;
  const res = await env.ASSETS.fetch(new Request("https://assets.invalid/proxy/version.txt"));
  // A build without it would get the inbox's page from the single-page fallback.
  if (!res.ok || res.headers.get("Content-Type")?.startsWith("text/html")) {
    await res.body?.cancel();
    latest = null;
  } else {
    const v = (await res.text()).trim();
    latest = /^[0-9a-f]{12}$/.test(v) ? v : null;
  }
  return latest;
}

export interface RunningProxy {
  version: string | null;
  error: string | null;
  /** Whether a flaremail proxy answered, even one too old to say its version. */
  installed: boolean;
}

/** The version the proxy at `hostname` says it runs. */
export async function runningProxyVersion(hostname: string): Promise<RunningProxy> {
  let res: Response;
  try {
    res = await fetch(`http://${hostname}${VERSION_PATH}`, { redirect: "manual", signal: AbortSignal.timeout(8_000) });
  } catch {
    return {
      version: null,
      installed: false,
      error: `Could not reach ${hostname} on port 80, where the proxy says which version it runs. Check that it is running (docker ps).`,
    };
  }
  const text = (await res.text().catch(() => "")).slice(0, 4096);
  if (res.ok) {
    try {
      const v = (JSON.parse(text) as { version?: unknown }).version;
      if (typeof v === "string" && VERSION.test(v)) return { version: v, error: null, installed: true };
    } catch {
      // Not the proxy's answer.
    }
    return { version: null, installed: false, error: `Something other than flaremail's proxy answers on port 80 at ${hostname}.` };
  }
  // Proxies from before versions answer everything but certificate checks with this.
  if (res.status === 404 && text.includes("flaremail proxy")) {
    return { version: null, installed: true, error: "This proxy is from before flaremail could update it, and does not say which version it runs." };
  }
  return { version: null, installed: false, error: `${hostname} answers HTTP ${res.status} on port 80, not as flaremail's proxy does.` };
}

interface Stored {
  /** When the owner last asked for an update; it also names that request to the updater. */
  request: number | null;
  result: { request: number; ok: boolean } | null;
  checkedAt: number | null;
}

const millis = (v: string | null | undefined) => {
  const n = Number(v);
  return v && Number.isSafeInteger(n) && n > 0 ? n : null;
};

async function readStored(env: AppEnv): Promise<Stored> {
  const rows = await env.DB.prepare("SELECT key, value FROM settings WHERE key IN (?, ?, ?)")
    .bind(SETTING.proxyUpdateRequest, SETTING.proxyUpdateResult, SETTING.proxyUpdaterCheckedAt)
    .all<{ key: string; value: string }>();
  const get = (key: string) => rows.results.find((r) => r.key === key)?.value;
  const [resultRequest, outcome] = (get(SETTING.proxyUpdateResult) ?? "").split(" ");
  const request = millis(resultRequest);
  return {
    request: millis(get(SETTING.proxyUpdateRequest)),
    result: request && (outcome === "ok" || outcome === "failed") ? { request, ok: outcome === "ok" } : null,
    checkedAt: millis(get(SETTING.proxyUpdaterCheckedAt)),
  };
}

const put = (env: AppEnv, key: string, value: string) =>
  env.DB.prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").bind(
    key,
    value,
  );

/** The owner asks for an update, which the updater picks up within a minute. */
export async function requestProxyUpdate(env: AppEnv): Promise<void> {
  await put(env, SETTING.proxyUpdateRequest, String(Date.now())).run();
}

/**
 * `GET /proxy/update?request=&result=`, from the updater: notes that it asked, and how the update
 * it last handled went. Answers with the proxy's name and the last update the owner asked for,
 * as `key=value` lines that a shell script reads.
 */
export async function updaterCheckIn(env: AppEnv, hostname: string | null, url: URL): Promise<Response> {
  const now = Date.now();
  const stored = await readStored(env);
  const writes: D1PreparedStatement[] = [];
  const firstSinceRequest = stored.request !== null && (stored.checkedAt ?? 0) < stored.request;
  if (firstSinceRequest || stored.checkedAt === null || now - stored.checkedAt >= CHECK_IN_WRITE_MS) {
    writes.push(put(env, SETTING.proxyUpdaterCheckedAt, String(now)));
  }
  const handled = url.searchParams.get("request");
  const result = url.searchParams.get("result");
  if (stored.request !== null && handled === String(stored.request) && (result === "ok" || result === "failed")) {
    const ok = result === "ok";
    if (stored.result?.request !== stored.request || stored.result.ok !== ok) {
      writes.push(put(env, SETTING.proxyUpdateResult, `${stored.request} ${result}`));
    }
  }
  if (writes.length) await env.DB.batch(writes);
  return new Response(`hostname=${hostname ?? ""}\nrequest=${stored.request ?? ""}\n`, {
    headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
  });
}

/** Which version runs at `hostname`, against this deployment's, and where an update stands. */
export async function proxyUpdateStatus(env: AppEnv, hostname: string): Promise<ProxyUpdateStatus> {
  const [latest, running, stored] = await Promise.all([latestProxyVersion(env), runningProxyVersion(hostname), readStored(env)]);
  const result = stored.result && stored.result.request === stored.request ? stored.result : null;
  let state: ProxyUpdateState;
  if (latest === null) state = "unavailable";
  else if (running.version === latest) state = "current";
  else if (stored.request !== null && !result) state = (stored.checkedAt ?? 0) >= stored.request ? "updating" : "waiting";
  else if (result && !result.ok) state = "failed";
  else state = "outdated";
  return {
    state,
    latest,
    running: running.version,
    running_error: running.error,
    installed: running.installed || stored.checkedAt !== null,
    checked_at: stored.checkedAt,
    requested_at: stored.request,
  };
}
