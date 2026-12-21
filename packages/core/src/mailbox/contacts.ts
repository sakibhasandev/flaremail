// Which people a stored message adds to the mailbox's contacts, the recipients
// the web inbox suggests (`Contact` in the API, `contacts` in schema.ts).

import type { Contact, EmailAddress, FolderRole } from "@flaremail/api";
import { normalizeAddress } from "../lib/address";

/**
 * The version of the rules below. A mailbox whose contacts were built under another
 * version builds them again from its mail when they are next read.
 */
export const CONTACTS_VERSION = 1;

/** Addresses that take no replies, by their local part; they are never suggested. */
const NO_REPLY = /^(?:no[-_.]?reply|do[-_.]?not[-_.]?reply|mailer[-_.]?daemon|postmaster|bounces?)[-_.+@]/;

/** Folders whose mail adds no one: unsent drafts, junk, and mail thrown away. */
const IGNORED: ReadonlySet<FolderRole> = new Set(["drafts", "junk", "trash"]);

/** Someone a message names, and whether the mailbox wrote to them or heard from them. */
export interface ContactSighting {
  address: string;
  name: string | null;
  sent: boolean;
}

/** A display name worth keeping: not empty, and not an address. */
function contactName(name: string | null): string | null {
  const n = name?.replace(/\s+/g, " ").trim();
  return n && !n.includes("@") ? n.slice(0, 200) : null;
}

/**
 * The people a message adds, for a message in a folder with `role`: everyone it went
 * to, for mail in Sent; its sender, for mail in any other folder but Drafts, Junk and
 * Trash. Each address once, without addresses that take no replies.
 */
export function contactSightings(
  role: FolderRole | null,
  m: { from: EmailAddress | null; to: EmailAddress[]; cc: EmailAddress[]; bcc: EmailAddress[] },
): ContactSighting[] {
  if (role && IGNORED.has(role)) return [];
  const sent = role === "sent";
  const named = sent ? [...m.to, ...m.cc, ...m.bcc] : m.from ? [m.from] : [];
  const seen = new Map<string, ContactSighting>();
  for (const a of named) {
    const address = normalizeAddress(a.address);
    if (!address || seen.has(address) || NO_REPLY.test(address)) continue;
    seen.set(address, { address, name: contactName(a.name), sent });
  }
  return [...seen.values()];
}

/** A contact after one more message that names them, which arrived or was sent `at`. */
export function addSighting(row: Contact | undefined, s: ContactSighting, at: number): Contact {
  // The newest message's name wins; one without a name keeps the name already known.
  const newer = !row || at >= row.last_at;
  return {
    address: s.address,
    name: (newer && s.name) || row?.name || s.name,
    sent_count: (row?.sent_count ?? 0) + (s.sent ? 1 : 0),
    received_count: (row?.received_count ?? 0) + (s.sent ? 0 : 1),
    last_at: Math.max(row?.last_at ?? 0, at),
  };
}
