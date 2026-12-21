// IP addresses: their usual forms, and which count as one client.

const OCTET = "(25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)";
const IPV4 = new RegExp(`^${OCTET}(\\.${OCTET}){3}$`);

export const isIpv4 = (s: string) => IPV4.test(s);

/** The address in its usual short form, or null when it is not an IPv6 address. */
export function canonicalIpv6(s: string): string | null {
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
export function privateIpv4(ip: string): boolean {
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

export function privateIpv6(ip: string): boolean {
  const first = ip.split(":")[0]!.toLowerCase();
  return ip === "::1" || ip === "::" || /^f[cd]/.test(first) || /^fe[89ab]/.test(first);
}
