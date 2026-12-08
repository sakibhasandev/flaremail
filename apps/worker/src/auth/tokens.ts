// Short-lived tokens that the proxy gets in exchange for an app password.
// Each one opens one mailbox. Format: fmp_<payload>.<HMAC-SHA256>, both
// base64url. The signing key is generated once and kept in D1.

import { base64UrlDecode, base64UrlEncode, hmacSha256, randomToken, timingSafeEqual } from "../lib/crypto";
import type { Db } from "../directory/db";
import { getOrInitSetting } from "../directory/directory";

export const PROXY_TOKEN_PREFIX = "fmp_";
export const PROXY_TOKEN_TTL = 10 * 60 * 1000;

export interface ProxyTokenClaims {
  /** Mailbox ID. */
  m: string;
  /** App password ID. */
  p: string;
  /** User ID. */
  u: string;
  /** Expiry, ms since epoch. */
  exp: number;
}

let cachedKey: string | null = null;

async function signingKey(db: Db): Promise<string> {
  cachedKey ??= await getOrInitSetting(db, "proxy_token_key", () => randomToken(32));
  return cachedKey;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export async function issueProxyToken(db: Db, claims: Omit<ProxyTokenClaims, "exp">): Promise<{ token: string; expires_at: number }> {
  const exp = Date.now() + PROXY_TOKEN_TTL;
  const payload = base64UrlEncode(encoder.encode(JSON.stringify({ ...claims, exp })));
  const sig = base64UrlEncode(await hmacSha256(await signingKey(db), payload));
  return { token: `${PROXY_TOKEN_PREFIX}${payload}.${sig}`, expires_at: exp };
}

export async function verifyProxyToken(db: Db, token: string): Promise<ProxyTokenClaims | null> {
  if (!token.startsWith(PROXY_TOKEN_PREFIX)) return null;
  const [payload, sig] = token.slice(PROXY_TOKEN_PREFIX.length).split(".");
  if (!payload || !sig) return null;
  const expected = base64UrlEncode(await hmacSha256(await signingKey(db), payload));
  if (!timingSafeEqual(expected, sig)) return null;
  try {
    const claims = JSON.parse(decoder.decode(base64UrlDecode(payload))) as ProxyTokenClaims;
    return claims.exp > Date.now() ? claims : null;
  } catch {
    return null;
  }
}
