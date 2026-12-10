// Counting installs, so flaremail's maintainer knows how many people use it.
//
// Once a day (the cron in index.ts), a deployment that has finished setup
// tells flaremail's install counter (apps/counter) that it exists: a PUT to
// COUNTER_URL/v1/installs/<id> with {"version": "1.2.0"}. The ID is a random
// UUID made at the first send, and has nothing to do with the deployment's
// domains, people or mail; the request leaves from Cloudflare's network, so the
// counter does not see the owner's IP address either.
//
// It is on unless the owner turns it off in Admin → Overview. Turning it off
// asks the counter to delete this install's row, and forgets the ID, so turning
// it on again counts the deployment as a new install.

import type { InstallCountStatus } from "@flaremail/api";
import type { AppEnv } from "./env";
import { getConfig, SETTING } from "./config";
import { db } from "./directory/db";
import { getSetting, setSetting } from "./directory/directory";
import { VERSION } from "./version";

export const COUNTER_URL = "https://flaremail.sakibhasan.dev";

const TIMEOUT_MS = 15_000;
/** How long the owner's page waits for the counter. */
const PAGE_TIMEOUT_MS = 5_000;
const HEADERS = { "User-Agent": "flaremail" };

/** The install_count setting. */
interface State {
  enabled: boolean;
  /** This deployment's random ID, made at the first send. */
  id: string | null;
  /** The last send, and why it failed. */
  at: number | null;
  error: string | null;
}

const OFF: State = { enabled: false, id: null, at: null, error: null };

async function readState(env: AppEnv): Promise<State> {
  const raw = await getSetting(db(env), SETTING.installCount);
  if (raw) {
    try {
      const s = JSON.parse(raw) as Partial<State>;
      return {
        enabled: s.enabled !== false,
        id: typeof s.id === "string" ? s.id : null,
        at: typeof s.at === "number" ? s.at : null,
        error: typeof s.error === "string" ? s.error : null,
      };
    } catch {
      // Unreadable: start over, on.
    }
  }
  return { enabled: true, id: null, at: null, error: null };
}

const writeState = (env: AppEnv, s: State) => setSetting(db(env), SETTING.installCount, JSON.stringify(s));

const installUrl = (id: string) => `${COUNTER_URL}/v1/installs/${id}`;

async function call(url: string, init: RequestInit, timeoutMs: number): Promise<void> {
  let res: Response;
  try {
    res = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  } catch (err) {
    const timedOut = err instanceof Error && err.name === "TimeoutError";
    throw new Error(timedOut ? "The counter did not answer in time." : "Could not reach the counter.");
  }
  await res.body?.cancel();
  if (!res.ok) throw new Error(`The counter answered ${res.status}.`);
}

/**
 * Tells the counter this deployment exists, once setup is finished and unless the owner turned it
 * off. Never throws: a failed send is stored for Admin, and tomorrow's tries again.
 */
export async function sendInstallCount(env: AppEnv, timeoutMs = TIMEOUT_MS): Promise<void> {
  const [config, state] = await Promise.all([getConfig(env), readState(env)]);
  if (!config.setupComplete || !state.enabled) return;
  const id = state.id ?? crypto.randomUUID();
  let error: string | null = null;
  try {
    await call(
      installUrl(id),
      { method: "PUT", headers: { ...HEADERS, "Content-Type": "application/json" }, body: JSON.stringify({ version: VERSION }) },
      timeoutMs,
    );
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
  }
  // The owner may have turned counting off while this was on its way.
  if (!(await readState(env)).enabled) return;
  await writeState(env, { enabled: true, id, at: Date.now(), error });
}

/** What Admin shows. */
export async function installCountStatus(env: AppEnv): Promise<InstallCountStatus> {
  const s = await readState(env);
  return {
    enabled: s.enabled,
    counter_url: COUNTER_URL,
    install_id: s.id,
    version: VERSION,
    sent_at: s.at,
    send_error: s.error,
  };
}

/**
 * Turns counting on, sending at once when setup is finished, or off, asking the counter to delete
 * this install. The deletion is best effort: an install the counter no longer hears from drops out
 * of its count within a week anyway.
 */
export async function setInstallCount(env: AppEnv, enabled: boolean): Promise<InstallCountStatus> {
  const s = await readState(env);
  if (enabled && !s.enabled) {
    await writeState(env, { enabled: true, id: null, at: null, error: null });
    await sendInstallCount(env, PAGE_TIMEOUT_MS);
  } else if (!enabled && s.enabled) {
    await writeState(env, OFF);
    if (s.id) await call(installUrl(s.id), { method: "DELETE", headers: HEADERS }, PAGE_TIMEOUT_MS).catch(() => {});
  }
  return installCountStatus(env);
}
