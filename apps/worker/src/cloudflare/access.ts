// Signing in through Cloudflare Access.
//
// Verifies the token that Access adds to requests for the web hostname. The Worker does not assume that Access is in front of it: a
// request without a valid token is refused.

import { base64UrlDecode } from "../lib/crypto";
import { notConfigured, unauthorized } from "../lib/errors";
import { getConfig } from "../config";
import type { SignIn } from "../platform";
import { cloudflareConfig } from "./config";
import type { CloudflarePlatform } from "./platform";
import { syncAccessPolicy } from "./web";

interface Jwk {
  kid: string;
  kty: string;
  n: string;
  e: string;
  alg?: string;
}

interface KeySet {
  keys: Map<string, CryptoKey>;
  fetchedAt: number;
}

/** The header Access adds to each request it lets through. */
const TOKEN_HEADER = "Cf-Access-Jwt-Assertion";

const keySets = new Map<string, KeySet>();
const REFETCH_INTERVAL = 30_000;
const CLOCK_SKEW = 60;

export function normalizeTeamDomain(team: string): string {
  return team
    .trim()
    .replace(/^https?:\/\//, "")
    .replace(/\/.*$/, "")
    .toLowerCase();
}

async function fetchKeys(team: string): Promise<KeySet> {
  const res = await fetch(`https://${team}/cdn-cgi/access/certs`);
  if (!res.ok) throw unauthorized("Could not fetch the Access signing keys.");
  const body = (await res.json()) as { keys?: Jwk[] };
  const keys = new Map<string, CryptoKey>();
  for (const jwk of body.keys ?? []) {
    if (jwk.kty !== "RSA") continue;
    const key = await crypto.subtle.importKey(
      "jwk",
      { kty: "RSA", n: jwk.n, e: jwk.e, alg: "RS256", ext: true },
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["verify"],
    );
    keys.set(jwk.kid, key);
  }
  const set = { keys, fetchedAt: Date.now() };
  keySets.set(team, set);
  return set;
}

async function signingKey(team: string, kid: string): Promise<CryptoKey | null> {
  let set = keySets.get(team);
  if (!set) set = await fetchKeys(team);
  let key = set.keys.get(kid);
  // Access rotates its key every six weeks: fetch again for a key we do not have.
  if (!key && Date.now() - set.fetchedAt > REFETCH_INTERVAL) {
    set = await fetchKeys(team);
    key = set.keys.get(kid);
  }
  return key ?? null;
}

const decoder = new TextDecoder();

interface AccessIdentity {
  email: string;
}

type TokenHeader = { alg?: unknown; kid?: unknown };
type TokenPayload = { iss?: unknown; aud?: unknown; exp?: unknown; nbf?: unknown; email?: unknown };

/** Decodes a token's three base64url parts, the first two of which must be JSON objects. */
function decodeToken(token: string): { header: TokenHeader; payload: TokenPayload; signature: Uint8Array; signed: string } {
  const parts = token.split(".");
  if (parts.length !== 3) throw unauthorized("Malformed Access token.");
  const [h, p, s] = parts as [string, string, string];
  let header: TokenHeader;
  let payload: TokenPayload;
  let signature: Uint8Array;
  try {
    header = JSON.parse(decoder.decode(base64UrlDecode(h)));
    payload = JSON.parse(decoder.decode(base64UrlDecode(p)));
    signature = base64UrlDecode(s);
  } catch {
    throw unauthorized("Malformed Access token.");
  }
  // Valid JSON such as `null` or `1` is not a token either.
  const isObject = (v: unknown) => typeof v === "object" && v !== null && !Array.isArray(v);
  if (!isObject(header) || !isObject(payload)) throw unauthorized("Malformed Access token.");
  return { header, payload, signature, signed: `${h}.${p}` };
}

/** Checks a signed token's claims: the team's issuer, this application's audience, the time, and an email address. */
function checkClaims(payload: TokenPayload, team: string, audience: string): AccessIdentity {
  const now = Math.floor(Date.now() / 1000);
  if (payload.iss !== `https://${team}`) throw unauthorized("Access token issuer does not match.");
  const auds = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  if (!auds.includes(audience)) throw unauthorized("Access token audience does not match.");
  if (typeof payload.exp !== "number" || payload.exp < now - CLOCK_SKEW) throw unauthorized("Access token expired.");
  if (typeof payload.nbf === "number" && payload.nbf > now + CLOCK_SKEW) throw unauthorized("Access token not yet valid.");
  if (typeof payload.email !== "string" || !payload.email) throw unauthorized("The Access identity has no email address.");
  return { email: payload.email.toLowerCase() };
}

export async function verifyAccessToken(token: string, teamDomain: string, audience: string): Promise<AccessIdentity> {
  const team = normalizeTeamDomain(teamDomain);
  const { header, payload, signature, signed } = decodeToken(token);
  if (header.alg !== "RS256" || typeof header.kid !== "string" || !header.kid) {
    throw unauthorized("Unexpected Access token algorithm.");
  }
  const key = await signingKey(team, header.kid);
  if (!key) throw unauthorized("Unknown Access signing key.");
  const valid = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, signature, new TextEncoder().encode(signed));
  if (!valid) throw unauthorized("Invalid Access token signature.");
  return checkClaims(payload, team, audience);
}

/** Reads and verifies the Access identity of a request to the web hostname. */
export async function accessIdentity(
  config: { webHostname: string | null; accessTeamDomain: string | null; accessAud: string | null },
  devAuthEmail: string | undefined,
  request: Request,
): Promise<AccessIdentity> {
  const url = new URL(request.url);
  // Local development: `wrangler dev` serves the web inbox on localhost, or a name under it, without Access.
  const local = url.hostname === "localhost" || url.hostname.endsWith(".localhost");
  if (devAuthEmail && local && config.webHostname === url.hostname) {
    return { email: devAuthEmail.toLowerCase() };
  }
  if (!config.accessTeamDomain || !config.accessAud) {
    throw notConfigured(
      "Cloudflare Access is not configured for the web inbox. Finish setup on the Worker's workers.dev address, or set ACCESS_TEAM_DOMAIN and ACCESS_AUD.",
    );
  }
  const token = request.headers.get(TOKEN_HEADER);
  if (!token) throw unauthorized("Sign in through Cloudflare Access.");
  return verifyAccessToken(token, config.accessTeamDomain, config.accessAud);
}

export function accessSignIn(env: CloudflarePlatform): SignIn {
  return {
    async identify(request) {
      const [{ webHostname }, { accessTeamDomain, accessAud }] = [await getConfig(env), await cloudflareConfig(env)];
      return accessIdentity({ webHostname, accessTeamDomain, accessAud }, env.bindings.DEV_AUTH_EMAIL, request);
    },
    credential(request): Record<string, string> {
      const token = request.headers.get(TOKEN_HEADER);
      return token ? { [TOKEN_HEADER]: token } : {};
    },
    async peopleChanged() {
      await syncAccessPolicy(env).catch((err) => console.error("access policy sync failed", err));
    },
  };
}
