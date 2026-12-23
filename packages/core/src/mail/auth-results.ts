// Reads the results of the receiving server's SPF, DKIM and DMARC checks.
//
// The server prepends an Authentication-Results field when it receives a
// message. A sender can add fake ones below it, so only the first field is
// read, and only when its authserv-id is that server's (InboundMail in
// platform/index.ts; mx.cloudflare.net for Email Routing).

import type { HeaderField } from "./mime";

export interface AuthResults {
  spf: string | null;
  dkim: string | null;
  dmarc: string | null;
  /** The envelope sender's domain, when SPF passed for it. */
  mailed_by: string | null;
  /** The domain of the DKIM signature that passed. */
  signed_by: string | null;
}

/** A property of one result, such as `smtp.mailfrom` or `header.d`. */
function property(segment: string, name: string): string | null {
  const m = new RegExp(`(?:^|\\s)${name.replace(".", "\\.")}\\s*=\\s*"?([^\\s";]+)`, "i").exec(segment);
  return m?.[1] ?? null;
}

/** The domain of an address or of a bare domain, such as `bounce@mail.example.com` or `@example.com`. */
function domainOf(value: string | null): string | null {
  if (!value) return null;
  return value.slice(value.lastIndexOf("@") + 1).toLowerCase() || null;
}

/** The checks' results, from the first field, if `authServId` wrote it. */
export function readAuthResults(fields: HeaderField[], authServId: string): AuthResults | null {
  const first = fields.find((f) => f.name.toLowerCase() === "authentication-results");
  if (!first) return null;
  const value = first.value.replace(/\([^()]*\)/g, " ");
  const [authserv = "", ...segments] = value.split(";");
  const id = authserv.trim().split(/\s+/)[0]?.toLowerCase();
  if (id !== authServId) return null;

  const results: AuthResults = { spf: null, dkim: null, dmarc: null, mailed_by: null, signed_by: null };
  for (const segment of segments) {
    const m = /^\s*(spf|dkim|dmarc)\s*=\s*([a-z]+)/i.exec(segment);
    if (!m) continue;
    const method = m[1]!.toLowerCase() as "spf" | "dkim" | "dmarc";
    const result = m[2]!.toLowerCase();
    // DKIM reports one result per signature: one pass is enough.
    if (method === "dkim" && results.dkim === "pass") continue;
    results[method] = result;
    if (result !== "pass") continue;
    if (method === "spf") results.mailed_by = domainOf(property(segment, "smtp.mailfrom"));
    if (method === "dkim") results.signed_by = domainOf(property(segment, "header.d") ?? property(segment, "header.i"));
  }
  return results;
}

/** Whether the checks prove that a message comes from the domain of its From address. No results prove nothing. */
export function provesSender(results: Pick<AuthResults, "dmarc" | "signed_by"> | null, from: string): boolean {
  if (!results || results.dmarc === "fail") return false;
  // Without a DMARC policy to pass, the domain's own signature proves as much.
  return results.dmarc === "pass" || (results.signed_by !== null && results.signed_by === domainOf(from));
}

export interface JunkVerdict {
  junk: boolean;
  reason: string | null;
  /** The From domain's own policy says the message is not from it. A sender list that allows that domain does not apply. */
  dmarc_failed: boolean;
}

/** Decides from those results alone whether a message belongs in Junk. */
export function junkFromAuthResults(results: Pick<AuthResults, "spf" | "dkim" | "dmarc"> | null): JunkVerdict {
  if (!results) return { junk: false, reason: null, dmarc_failed: false };
  if (results.dmarc === "fail") return { junk: true, reason: "DMARC failed", dmarc_failed: true };
  const spfFailed = results.spf === "fail" || results.spf === "softfail";
  if (spfFailed && results.dkim !== "pass") {
    return { junk: true, reason: "SPF failed and no valid DKIM signature", dmarc_failed: false };
  }
  return { junk: false, reason: null, dmarc_failed: false };
}
