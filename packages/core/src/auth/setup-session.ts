// The setup session: until a new deployment is set up, the browser that proves
// it belongs to the person who deployed gets a cookie that acts as the owner on
// every hostname but the web inbox's.
//
// The proof is a secret that only they and the deployment have: on Cloudflare,
// the API token that the Deploy button stored as FLAREMAIL_CF_API_TOKEN. The
// setup address is public, so without it anyone who opened the address first
// could take the deployment over. The secret is compared and never stored
// again. One session exists at a time.

import type { Platform } from "../platform";
import { getConfig, saveSettings, SETTING } from "../config";
import { getSetting, recordFailure, throttledKeys } from "../directory/directory";
import { randomToken, sha256Hex, timingSafeEqual } from "../lib/crypto";
import { ApiError, conflict, forbidden, notConfigured } from "../lib/errors";

const SETUP_COOKIE = "flaremail_setup";
const SESSION_MS = 24 * 60 * 60 * 1000;
const THROTTLE_WINDOW = 15 * 60 * 1000;

interface StoredSession {
  hash: string;
  expires_at: number;
}

function readCookie(header: string | null | undefined, name: string): string | null {
  for (const part of (header ?? "").split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return v.join("=") || null;
  }
  return null;
}

/** Whether a request carries the live setup session. False once setup is finished. */
export async function hasSetupSession(env: Platform, cookieHeader: string | null | undefined): Promise<boolean> {
  const token = readCookie(cookieHeader, SETUP_COOKIE);
  if (!token) return false;
  const raw = await getSetting(env.db, SETTING.setupSession);
  if (!raw) return false;
  let stored: StoredSession;
  try {
    stored = JSON.parse(raw) as StoredSession;
  } catch {
    return false;
  }
  if (stored.expires_at < Date.now()) return false;
  if (!timingSafeEqual(await sha256Hex(token), stored.hash)) return false;
  return !(await getConfig(env)).setupComplete;
}

/** What proves that a browser belongs to the person who deployed. */
interface SetupProof {
  /** The secret the deployment was made with, or null when it has none. */
  secret: string | null;
  /** What to say when there is no secret to compare with, and when the one given is not it. */
  missing: string;
  wrong: string;
}

/** Checks what was given against the deployment's secret and starts a session. Returns the Set-Cookie value. */
export async function startSetupSession(env: Platform, given: string, proof: SetupProof, clientIp: string, secure: boolean): Promise<string> {
  const config = await getConfig(env);
  if (config.setupComplete) throw conflict("This flaremail is already set up. Sign in at its web inbox.");
  if (!proof.secret) throw notConfigured(proof.missing);
  const perClient = `setup:ip:${clientIp}`;
  const keys: [string, number][] = [
    [perClient, 10],
    ["setup:all", 100],
  ];
  const tooMany = () => new ApiError(429, "rate_limited", "Too many wrong tokens. Try again in 15 minutes.");
  const reached = await throttledKeys(env.db, keys, THROTTLE_WINDOW);
  if (reached.has(perClient)) throw tooMany();
  const [hash, expected] = await Promise.all([sha256Hex(given.trim()), sha256Hex(proof.secret)]);
  if (!timingSafeEqual(hash, expected)) {
    await recordFailure(
      env.db,
      keys.map(([k]) => k),
      THROTTLE_WINDOW,
    );
    // The count of all clients together never refuses the right token: anyone could fill it,
    // and keep the person who deployed out of their own setup. It only turns wrong tokens away.
    throw reached.size ? tooMany() : forbidden(proof.wrong);
  }
  const session = randomToken(32);
  const stored: StoredSession = { hash: await sha256Hex(session), expires_at: Date.now() + SESSION_MS };
  await saveSettings(env, { [SETTING.setupSession]: JSON.stringify(stored) });
  return cookie(session, SESSION_MS / 1000, secure);
}

/** Ends the session, for when setup is finished. Returns the Set-Cookie value that clears it. */
export async function endSetupSession(env: Platform, secure: boolean): Promise<string> {
  await saveSettings(env, { [SETTING.setupSession]: null });
  return cookie("", 0, secure);
}

function cookie(value: string, maxAge: number, secure: boolean): string {
  return `${SETUP_COOKIE}=${value}; Path=/; Max-Age=${maxAge}; HttpOnly; SameSite=Strict${secure ? "; Secure" : ""}`;
}
