// The setup session: until a new deployment is set up, the browser that proves
// it belongs to the person who deployed gets a cookie that acts as the owner on
// every hostname but the web inbox's.
//
// The proof is the Cloudflare API token that the Deploy button stored as the
// FLAREMAIL_CF_API_TOKEN secret. The workers.dev address is public, so without it anyone
// who opened the address first could take the deployment over. The token is
// compared and never stored again. One session exists at a time.

import type { AppEnv } from "../env";
import { getConfig, saveSettings, SETTING } from "../config";
import { getSetting, isThrottled, recordFailure } from "../directory/directory";
import { db } from "../directory/db";
import { randomToken, sha256Hex, timingSafeEqual } from "../lib/crypto";
import { ApiError, conflict, forbidden, notConfigured } from "../lib/errors";

export const SETUP_COOKIE = "flaremail_setup";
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
export async function hasSetupSession(env: AppEnv, cookieHeader: string | null | undefined): Promise<boolean> {
  const token = readCookie(cookieHeader, SETUP_COOKIE);
  if (!token) return false;
  const raw = await getSetting(db(env), SETTING.setupSession);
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

/** Checks the token given against the secret and starts a session. Returns the Set-Cookie value. */
export async function startSetupSession(env: AppEnv, givenToken: string, clientIp: string, secure: boolean): Promise<string> {
  const config = await getConfig(env);
  if (config.setupComplete) throw conflict("This flaremail is already set up. Sign in at its web inbox.");
  if (!config.apiToken) {
    throw notConfigured(
      "The Worker has no FLAREMAIL_CF_API_TOKEN secret. Add your Cloudflare API token as that secret in the Worker's settings, then reload this page.",
    );
  }
  const keys: [string, number][] = [
    [`setup:ip:${clientIp}`, 10],
    ["setup:all", 100],
  ];
  if (await isThrottled(db(env), keys, THROTTLE_WINDOW)) {
    throw new ApiError(429, "rate_limited", "Too many wrong tokens. Try again in 15 minutes.");
  }
  const [given, expected] = await Promise.all([sha256Hex(givenToken.trim()), sha256Hex(config.apiToken)]);
  if (!timingSafeEqual(given, expected)) {
    await recordFailure(
      db(env),
      keys.map(([k]) => k),
      THROTTLE_WINDOW,
    );
    throw forbidden("That is not the API token this Worker was deployed with.");
  }
  const session = randomToken(32);
  const stored: StoredSession = { hash: await sha256Hex(session), expires_at: Date.now() + SESSION_MS };
  await saveSettings(env, { [SETTING.setupSession]: JSON.stringify(stored) });
  return cookie(session, SESSION_MS / 1000, secure);
}

/** Ends the session, for when setup is finished. Returns the Set-Cookie value that clears it. */
export async function endSetupSession(env: AppEnv, secure: boolean): Promise<string> {
  await saveSettings(env, { [SETTING.setupSession]: null });
  return cookie("", 0, secure);
}

function cookie(value: string, maxAge: number, secure: boolean): string {
  return `${SETUP_COOKIE}=${value}; Path=/; Max-Age=${maxAge}; HttpOnly; SameSite=Strict${secure ? "; Secure" : ""}`;
}
