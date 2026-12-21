// Points the proxy's name, such as mail.example.com, at the server it runs on,
// through the Cloudflare API, so the owner does not have to in the dashboard.
// The records are DNS only: Cloudflare's HTTP proxy does not carry mail ports,
// and the proxy needs the name to reach it for its Let's Encrypt certificate.

import type { ProxyHostnameCheck, ProxyServerRequest } from "@flaremail/api";
import type { Platform } from "../platform";
import { getConfig, saveSettings, SETTING } from "../config";
import { badRequest } from "../lib/errors";
import { cf, findZone, workerName, type Zone } from "./api";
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

const OCTET = "(25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)";
const IPV4 = new RegExp(`^${OCTET}(\\.${OCTET}){3}$`);

const isIpv4 = (s: string) => IPV4.test(s);

/** The address in its usual short form, or null when it is not an IPv6 address. */
function canonicalIpv6(s: string): string | null {
  if (!s.includes(":") || !/^[0-9a-f:.]+$/i.test(s)) return null;
  try {
    return new URL(`http://[${s}]/`).hostname.slice(1, -1);
  } catch {
    return null;
  }
}

/** The eight groups of an IPv6 address in canonicalIpv6's form, with what `::` stands for filled in. */
function ipv6Groups(canonical: string): string[] {
  const [head = "", tail] = canonical.split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  return [...left, ...Array<string>(Math.max(8 - left.length - right.length, 0)).fill("0"), ...right];
}

/**
 * Whether a request comes from the proxy's server, by the addresses the owner gave for it: its
 * IPv4 address, or any address in its IPv6 address's /64, since a server can reach out from
 * another address in its block than the one its name points at.
 */
export function isProxyServer(config: { proxyIpv4: string | null; proxyIpv6: string | null }, ip: string): boolean {
  if (config.proxyIpv4 && ip === config.proxyIpv4) return true;
  return Boolean(config.proxyIpv6 && canonicalIpv6(ip) && clientBlock(ip) === clientBlock(config.proxyIpv6));
}

/**
 * The block that one client's failed logins count against: an IPv4 address on its own, an IPv6
 * address by its /64, the block that one subscriber or server usually gets whole. Anything else,
 * as given.
 */
export function clientBlock(ip: string): string {
  if (isIpv4(ip)) return ip;
  const v6 = canonicalIpv6(ip);
  if (!v6) return ip.slice(0, 64);
  const groups = ipv6Groups(v6);
  // An IPv4 address written as IPv6 (::ffff:a.b.c.d) is that IPv4 address.
  if (groups.slice(0, 5).every((g) => g === "0") && groups[5] === "ffff") {
    const [hi, lo] = [parseInt(groups[6]!, 16), parseInt(groups[7]!, 16)];
    return `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
  }
  return `${groups.slice(0, 4).join(":")}::/64`;
}

/** Addresses that the internet cannot reach the server at. */
function privateIpv4(ip: string): boolean {
  const [a, b] = ip.split(".").map(Number) as [number, number];
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    a >= 224
  );
}

function privateIpv6(ip: string): boolean {
  const first = ip.split(":")[0]!.toLowerCase();
  return ip === "::1" || ip === "::" || /^f[cd]/.test(first) || /^fe[89ab]/.test(first);
}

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
async function proxyZone(env: Platform, hostname: string, out: ProxyHostnameState): Promise<Zone | null> {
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
export async function checkProxyHostname(
  env: Platform,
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
async function placeRecords(env: Platform, zoneId: string, hostname: string, type: "A" | "AAAA", wanted: string | null, existing: DnsRecord[]) {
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
async function removeOldRecords(env: Platform, hostname: string): Promise<void> {
  const zone = await findZone(env, hostname);
  if (!zone) return;
  const records = await cf<DnsRecord[]>(env, "GET", `/zones/${zone.id}/dns_records?name=${encodeURIComponent(hostname)}&per_page=50`);
  for (const r of records) {
    if (r.comment === COMMENT && (r.type === "A" || r.type === "AAAA")) {
      await cf(env, "DELETE", `/zones/${zone.id}/dns_records/${r.id}`);
    }
  }
}

/** Points the proxy's name at the server and remembers it. */
export async function setProxyServer(env: Platform, req: ProxyServerRequest): Promise<{ hostname: string; ipv4: string; ipv6: string | null }> {
  const hostname = req.hostname;
  const ipv4 = req.ipv4;
  const ipv6 = req.ipv6 ? canonicalIpv6(req.ipv6) ?? req.ipv6 : null;
  const check = await checkProxyHostname(env, hostname, ipv4, ipv6);
  if (check.problems.length) throw badRequest(check.problems.join(" "));
  await placeRecords(env, check.zone_id!, hostname, "A", ipv4, check.records);
  await placeRecords(env, check.zone_id!, hostname, "AAAA", ipv6, check.records);

  const previous = (await getConfig(env)).proxyHostname;
  if (previous && previous !== hostname) {
    try {
      await removeOldRecords(env, previous);
    } catch (err) {
      console.error("removing the proxy's old records failed", err);
    }
  }
  await saveSettings(env, {
    [SETTING.proxyHostname]: hostname,
    [SETTING.proxyIpv4]: ipv4,
    [SETTING.proxyIpv6]: ipv6,
  });
  return { hostname, ipv4, ipv6 };
}

/** The Worker's workers.dev address, which serves the API, found through the API token. */
/**
 * Where programs reach the API. On an API hostname it is that hostname. On the web hostname it
 * is the API hostname the owner last used (saved by GET /v1/proxy), or else the Worker's
 * workers.dev address, remembered once found so the Cloudflare API is asked only once.
 */
export async function apiOrigin(env: Platform, requestUrl: string, web: boolean): Promise<string | null> {
  if (!web) return new URL(requestUrl).origin;
  const config = await getConfig(env);
  if (config.apiUrl) return config.apiUrl;
  if (!config.apiToken) return null;
  const url = await workersDevUrl(env);
  if (url) await saveSettings(env, { [SETTING.apiUrl]: url });
  return url;
}

async function workersDevUrl(env: Platform): Promise<string | null> {
  try {
    const account = await requireAccount(env);
    const sub = await cf<{ subdomain: string }>(env, "GET", `/accounts/${account}/workers/subdomain`);
    return sub.subdomain ? `https://${await workerName(env)}.${sub.subdomain}.workers.dev` : null;
  } catch {
    return null;
  }
}
