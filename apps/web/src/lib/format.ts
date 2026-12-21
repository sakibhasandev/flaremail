import { labelSearchName, type Category, type EmailAddress, type Folder, type FolderRole } from "@flaremail/api";

const timeFmt = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
const dayFmt = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });
const yearFmt = new Intl.DateTimeFormat(undefined, { year: "numeric", month: "short", day: "numeric" });
const fullFmt = new Intl.DateTimeFormat(undefined, { dateStyle: "full", timeStyle: "short" });
const relFmt = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" });

/** A short date for lists: the time today, the day this year, the full date before. */
export function listDate(ms: number): string {
  const d = new Date(ms);
  const now = new Date();
  if (d.toDateString() === now.toDateString()) return timeFmt.format(d);
  if (d.getFullYear() === now.getFullYear()) return dayFmt.format(d);
  return yearFmt.format(d);
}

export function fullDate(ms: number): string {
  return fullFmt.format(new Date(ms));
}

export function relativeTime(ms: number | null): string {
  if (!ms) return "never";
  const diff = ms - Date.now();
  const abs = Math.abs(diff);
  if (abs < 60_000) return "just now";
  if (abs < 3_600_000) return relFmt.format(Math.round(diff / 60_000), "minute");
  if (abs < 86_400_000) return relFmt.format(Math.round(diff / 3_600_000), "hour");
  if (abs < 30 * 86_400_000) return relFmt.format(Math.round(diff / 86_400_000), "day");
  return yearFmt.format(new Date(ms));
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v < 10 ? v.toFixed(1) : Math.round(v)} ${units[i]}`;
}

/** The share of a quota used, as "32%", or "Less than 1%" for a sliver. */
function formatShare(used: number, quota: number): string {
  const share = Math.min(1, used / quota);
  return share > 0 && share < 0.01 ? "Less than 1%" : `${Math.round(share * 100)}%`;
}

/** Storage used, as "32% of 15 GB used", or "1.2 GB used" with no quota. */
export function formatUsage(used: number, quota: number | null): string {
  return quota ? `${formatShare(used, quota)} of ${formatBytes(quota)} used` : `${formatBytes(used)} used`;
}

export function displayName(a: EmailAddress | null | undefined): string {
  if (!a) return "(unknown sender)";
  return a.name?.trim() || a.address;
}

export function formatAddress(a: EmailAddress): string {
  if (!a.name) return a.address;
  const name = /[",<>@()[\]:;\\]/.test(a.name) ? `"${a.name.replace(/(["\\])/g, "\\$1")}"` : a.name;
  return `${name} <${a.address}>`;
}

export function formatAddressList(list: EmailAddress[]): string {
  return list.map(formatAddress).join(", ");
}

const ADDRESS_RE = /^[^\s@<>(),;:"]+@[^\s@<>(),;:"]+\.[^\s@<>(),;:"]+$/;

function isValidAddress(s: string): boolean {
  return ADDRESS_RE.test(s);
}

const SEPARATORS = new Set([",", ";", "\n"]);

/**
 * Where a recipient field splits: the separators that are not inside quotes or angle
 * brackets. Inside quotes a backslash escapes the next character, as `formatAddress`
 * writes a name's own quotes, so a sender's name cannot end the quote and add recipients.
 */
export function recipientSeparators(input: string): number[] {
  const at: number[] = [];
  let quoted = false;
  let angle = false;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    if (quoted) {
      if (ch === "\\") i++;
      else if (ch === '"') quoted = false;
    } else if (ch === '"') quoted = true;
    else if (ch === "<") angle = true;
    else if (ch === ">") angle = false;
    else if (!angle && SEPARATORS.has(ch)) at.push(i);
  }
  return at;
}

/** Splits a recipient field at its separators (see `recipientSeparators`). */
function splitRecipients(input: string): string[] {
  const parts: string[] = [];
  let start = 0;
  for (const at of recipientSeparators(input)) {
    parts.push(input.slice(start, at));
    start = at + 1;
  }
  parts.push(input.slice(start));
  return parts;
}

/** A display name without its quotes and their backslash escapes: `"Lee, Bob \"B\""` is `Lee, Bob "B"`. */
function unquoteName(name: string): string {
  let out = "";
  let quoted = false;
  for (let i = 0; i < name.length; i++) {
    const ch = name[i]!;
    if (quoted && ch === "\\" && i + 1 < name.length) out += name[++i];
    else if (ch === '"') quoted = !quoted;
    else out += ch;
  }
  return out.trim();
}

/** One recipient, as `address` or `Name <address>`, or null when its address is not valid. */
function parseRecipient(part: string): EmailAddress | null {
  // The address is in the last <…>, which ends the part; a quoted name before it may hold < and > of its own.
  const open = part.lastIndexOf("<");
  const inner = part.slice(open + 1, -1);
  if (open < 0 || !part.endsWith(">") || !inner || inner.includes(">")) {
    return isValidAddress(part) ? { name: null, address: part } : null;
  }
  const address = inner.trim();
  const name = unquoteName(part.slice(0, open)) || null;
  return isValidAddress(address) ? { name, address } : null;
}

/**
 * Parses what a person types into a recipient field: addresses separated by
 * commas or semicolons, each optionally as `Name <address>`.
 */
export function parseAddressInput(input: string): { addresses: EmailAddress[]; invalid: string[] } {
  const addresses: EmailAddress[] = [];
  const invalid: string[] = [];
  for (const raw of splitRecipients(input)) {
    const part = raw.trim();
    if (!part) continue;
    const address = parseRecipient(part);
    if (address) addresses.push(address);
    else invalid.push(part);
  }
  return { addresses, invalid };
}

// ---------------------------------------------------------------- folders

const ROLE_ORDER: FolderRole[] = ["inbox", "drafts", "sent", "archive", "junk", "trash"];

const ROLE_LABELS: Record<FolderRole, string> = {
  inbox: "Inbox",
  drafts: "Drafts",
  sent: "Sent",
  archive: "Archive",
  junk: "Junk",
  trash: "Trash",
};

/**
 * Gmail's Starred: starred mail in every folder but Junk and Trash. It is a view, not a
 * folder, so it stands in as one with ID 0, which no real folder has.
 */
export const STARRED: Folder = {
  id: 0,
  name: "Starred",
  role: null,
  uid_validity: 0,
  uid_next: 0,
  total: 0,
  unseen: 0,
  size: 0,
  highest_modseq: 0,
  subscribed: true,
};

const LABEL = "label/";

/**
 * How a folder appears in URLs, as in Gmail: its role for system folders ("inbox"), and
 * "label/" and its name for the others ("label/Projects/2026"). The router keeps the slug
 * in one segment; router.tsx shows it in the address bar as /label/Projects%2F2026.
 */
export function folderSlug(f: Folder): string {
  if (f.id === STARRED.id) return "starred";
  return f.role ?? LABEL + f.name;
}

export function findFolder(folders: Folder[] | undefined, slug: string): Folder | undefined {
  if (slug === "starred") return STARRED;
  if (!folders) return undefined;
  if (slug.startsWith(LABEL)) {
    const name = slug.slice(LABEL.length);
    return folders.find((f) => !f.role && f.name === name);
  }
  return folders.find((f) => f.role === slug);
}

/**
 * What the search box shows for a view, as in Gmail: the query that lists it, with a space
 * to type more after. The inbox shows none; an inbox tab shows `category:social `.
 */
export function viewQuery(f: Folder | undefined, category?: Category): string {
  if (!f) return "";
  if (f.id === STARRED.id) return "is:starred ";
  if (f.role === "inbox") return category ? `category:${category} ` : "";
  if (f.role) return `in:${f.role} `;
  return `label:${labelSearchName(f.name)} `;
}

export function folderLabel(f: Folder): string {
  if (f.role) return ROLE_LABELS[f.role];
  const parts = f.name.split("/");
  return parts[parts.length - 1] ?? f.name;
}

export function folderPathLabel(f: Folder): string {
  return f.role ? ROLE_LABELS[f.role] : f.name;
}

/** Role folders in a fixed order, then the others sorted by path. */
export function sortFolders(folders: Folder[]): Folder[] {
  const roles = ROLE_ORDER.map((r) => folders.find((f) => f.role === r)).filter((f): f is Folder => Boolean(f));
  const others = folders.filter((f) => !f.role).sort((a, b) => a.name.localeCompare(b.name));
  return [...roles, ...others];
}

export function folderDepth(f: Folder): number {
  return f.role ? 0 : f.name.split("/").length - 1;
}

export function hasFlag(flags: string[], flag: string): boolean {
  return flags.some((f) => f.toLowerCase() === flag.toLowerCase());
}
