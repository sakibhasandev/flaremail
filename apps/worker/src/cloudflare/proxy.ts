// Points the proxy's name, such as mail.example.com, at the server it runs on,
// through the Cloudflare API, so the owner does not have to in the dashboard.
// The records are DNS only: Cloudflare's HTTP proxy does not carry mail ports,
// and the proxy needs the name to reach it for its Let's Encrypt certificate.

import type { ProxyHostnameCheck } from "@flaremail/api";
import { getConfig } from "@flaremail/core/config";
import { badRequest } from "@flaremail/core/lib/errors";
import { canonicalIpv6, isIpv4, privateIpv4, privateIpv6 } from "@flaremail/core/lib/ip";
import type { ProxyDns, ProxyServer } from "@flaremail/core/platform";
import { cf, findZone, hasApiToken, workerName, type Zone } from "./api";
import type { CloudflarePlatform } from "./platform";
import { hostnameZone, requireAccount } from "./web";

interface DnsRecord {
  id: string;
  type: string;
  name: string;
  content: string;
  proxied?: boolean;
  comment?: string | null;
}

/** Marks the records flaremail made, so a later change of name can remove them. */
const COMMENT = "flaremail proxy for mail apps";

interface ProxyHostnameState extends ProxyHostnameCheck {
  zone_id: string | null;
  /** The records already at the name. */
  records: DnsRecord[];
}

/** What is wrong with the server's addresses: one that is not an address, or that the internet cannot reach. */
function addressProblems(ipv4: string | null, ipv6: string | null): string[] {
  const problems: string[] = [];
  if (ipv4 !== null && !isIpv4(ipv4)) problems.push(`${ipv4} is not an IPv4 address.`);
  else if (ipv4 !== null && privateIpv4(ipv4)) {
    problems.push(`${ipv4} is a private address. Use the server's public IPv4 address.`);
  }
  if (ipv6 !== null) {
    const v6 = canonicalIpv6(ipv6);
    if (!v6) problems.push(`${ipv6} is not an IPv6 address.`);
    else if (privateIpv6(v6)) problems.push(`${ipv6} is a private address. Use the server's public IPv6 address, or none.`);
  }
  return problems;
}

/**
 * The zone the proxy's name is in, noted in `out`. Null, with the reason in `out.problems`, when
 * the name cannot be the mail server's: it is the web inbox's, on workers.dev, in no zone of the
 * account, or serves a Worker.
 */
async function proxyZone(env: CloudflarePlatform, hostname: string, out: ProxyHostnameState): Promise<Zone | null> {
  const config = await getConfig(env);
  if (hostname === config.webHostname) {
    out.problems.push(`${hostname} is the web inbox's address. Pick another name for the mail server.`);
    return null;
  }
  if (hostname.endsWith(".workers.dev")) {
    out.problems.push("Use a name on one of your own domains.");
    return null;
  }
  const found = await hostnameZone(env, hostname, out);
  if (!found) return null;
  const { zone, served } = found;
  if (served) {
    const mine = served.service === (await workerName(env));
    out.problems.push(
      mine
        ? `${hostname} serves this flaremail Worker. Pick another name for the mail server.`
        : `${hostname} serves the ${served.service} Worker. Pick another name.`,
    );
    return null;
  }
  return zone;
}

/** What pointing the name at the server changes in its A and AAAA records, for the owner to know first. */
function recordWarnings(records: DnsRecord[], ipv4: string | null, v6: string | null): string[] {
  const warnings: string[] = [];
  for (const [type, wanted] of [
    ["A", ipv4],
    ["AAAA", v6],
  ] as const) {
    const existing = records.filter((r) => r.type === type);
    const others = existing.filter((r) => r.content !== wanted);
    if (wanted === null && type === "AAAA" && existing.length) {
      warnings.push(
        `flaremail removes its AAAA record (${existing.map((r) => r.content).join(", ")}), so mail apps on IPv6 do not reach another server. Enter the server's IPv6 address to keep one.`,
      );
    } else if (wanted !== null && others.length) {
      warnings.push(
        `Its ${type} record (${others.map((r) => r.content).join(", ")}) will point at ${wanted} instead.`,
      );
    }
    if (existing.some((r) => r.content === wanted && r.proxied)) {
      warnings.push(`Its ${type} record goes through Cloudflare's proxy; flaremail makes it DNS only, which mail needs.`);
    }
  }
  return warnings;
}

/** Whether the proxy's name can point at the server, and what that replaces. */
async function checkProxyHostname(
  env: CloudflarePlatform,
  hostname: string,
  ipv4: string | null,
  ipv6: string | null,
): Promise<ProxyHostnameState> {
  const out: ProxyHostnameState = { hostname, zone_name: null, zone_id: null, problems: [], warnings: [], records: [] };
  out.problems.push(...addressProblems(ipv4, ipv6));
  const zone = await proxyZone(env, hostname, out);
  if (!zone) return out;

  out.records = await cf<DnsRecord[]>(env, "GET", `/zones/${zone.id}/dns_records?name=${encodeURIComponent(hostname)}&per_page=50`);
  const cname = out.records.find((r) => r.type === "CNAME");
  if (cname) {
    out.problems.push(`${hostname} has a CNAME record (${cname.content}). Remove it in the dashboard, or pick another name.`);
    return out;
  }
  out.warnings.push(...recordWarnings(out.records, ipv4, ipv6 === null ? null : canonicalIpv6(ipv6)));
  return out;
}

/** Makes the name's A record, and AAAA record when given, the only ones and DNS only. */
async function placeRecords(env: CloudflarePlatform, zoneId: string, hostname: string, type: "A" | "AAAA", wanted: string | null, existing: DnsRecord[]) {
  const ofType = existing.filter((r) => r.type === type);
  let keep = wanted === null ? undefined : ofType.find((r) => r.content === wanted);
  if (wanted !== null) {
    if (keep) {
      if (keep.proxied) await cf(env, "PATCH", `/zones/${zoneId}/dns_records/${keep.id}`, { proxied: false });
    } else if (ofType[0]) {
      keep = ofType[0];
      await cf(env, "PATCH", `/zones/${zoneId}/dns_records/${keep.id}`, { content: wanted, proxied: false, comment: COMMENT });
    } else {
      await cf(env, "POST", `/zones/${zoneId}/dns_records`, {
        type,
        name: hostname,
        content: wanted,
        ttl: 1,
        proxied: false,
        comment: COMMENT,
      });
    }
  }
  for (const r of ofType) {
    if (r !== keep) await cf(env, "DELETE", `/zones/${zoneId}/dns_records/${r.id}`);
  }
}

/** Removes the records flaremail made for a name the proxy no longer uses. */
async function removeOldRecords(env: CloudflarePlatform, hostname: string): Promise<void> {
  const zone = await findZone(env, hostname);
  if (!zone) return;
  const records = await cf<DnsRecord[]>(env, "GET", `/zones/${zone.id}/dns_records?name=${encodeURIComponent(hostname)}&per_page=50`);
  for (const r of records) {
    if (r.comment === COMMENT && (r.type === "A" || r.type === "AAAA")) {
      await cf(env, "DELETE", `/zones/${zone.id}/dns_records/${r.id}`);
    }
  }
}

/** Points the proxy's name at the server. */
async function pointAtServer(env: CloudflarePlatform, { hostname, ipv4, ipv6 }: ProxyServer, previous: string | null): Promise<void> {
  const check = await checkProxyHostname(env, hostname, ipv4, ipv6);
  if (check.problems.length) throw badRequest(check.problems.join(" "));
  await placeRecords(env, check.zone_id!, hostname, "A", ipv4, check.records);
  await placeRecords(env, check.zone_id!, hostname, "AAAA", ipv6, check.records);
  if (previous && previous !== hostname) {
    try {
      await removeOldRecords(env, previous);
    } catch (err) {
      console.error("removing the proxy's old records failed", err);
    }
  }
}

/** The proxy's name, in one of the account's zones. */
export function cloudflareProxyDns(env: CloudflarePlatform): ProxyDns {
  return {
    async check(hostname, ipv4, ipv6) {
      const { records: _records, zone_id: _zone, ...check } = await checkProxyHostname(env, hostname, ipv4, ipv6);
      return check;
    },
    point: (server, previous) => pointAtServer(env, server, previous),
  };
}

/** The Worker's workers.dev address, which serves the API, found through the API token. */
export async function workersDevUrl(env: CloudflarePlatform): Promise<string | null> {
  if (!(await hasApiToken(env))) return null;
  try {
    const account = await requireAccount(env);
    const sub = await cf<{ subdomain: string }>(env, "GET", `/accounts/${account}/workers/subdomain`);
    return sub.subdomain ? `https://${await workerName(env)}.${sub.subdomain}.workers.dev` : null;
  } catch {
    return null;
  }
}
