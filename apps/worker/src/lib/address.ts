// Email address normalization.

const LOCAL_PART = /^[a-z0-9!#$%&'*+/=?^_`{|}~.-]+$/;
const DOMAIN = /^(?=.{1,253}$)(?!-)[a-z0-9-]{1,63}(?<!-)(\.(?!-)[a-z0-9-]{1,63}(?<!-))+$/;

export function normalizeDomain(domain: string): string {
  return domain.trim().toLowerCase().replace(/\.$/, "");
}

export function isValidDomain(domain: string): boolean {
  return DOMAIN.test(domain);
}

/** Splits `name@domain` into lowercased parts, or returns null when it is not an address. */
export function splitAddress(address: string): { local: string; domain: string } | null {
  const trimmed = address.trim().toLowerCase();
  const at = trimmed.lastIndexOf("@");
  if (at <= 0 || at === trimmed.length - 1) return null;
  const local = trimmed.slice(0, at);
  const domain = normalizeDomain(trimmed.slice(at + 1));
  if (local.length > 64 || !LOCAL_PART.test(local) || local.startsWith(".") || local.endsWith(".")) {
    return null;
  }
  if (!isValidDomain(domain)) return null;
  return { local, domain };
}

export function normalizeAddress(address: string): string | null {
  const parts = splitAddress(address);
  return parts ? `${parts.local}@${parts.domain}` : null;
}

/** The address a message is delivered to: lowercased, with any `+tag` removed. */
export function deliveryAddress(address: string): { local: string; domain: string } | null {
  const parts = splitAddress(address);
  if (!parts) return null;
  const plus = parts.local.indexOf("+");
  return plus > 0 ? { local: parts.local.slice(0, plus), domain: parts.domain } : parts;
}

/** True when `domain` equals `parent` or is under it. */
export function isSameOrSubdomain(domain: string, parent: string): boolean {
  return domain === parent || domain.endsWith(`.${parent}`);
}
