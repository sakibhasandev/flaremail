// The mailbox's contacts, the recipients the web inbox suggests (`Contact` in the API,
// `contacts` in schema.ts): which people a stored message adds, and the book they are kept in.

import { asc, desc, eq, sql } from "drizzle-orm";
import { contactMatches } from "@flaremail/api";
import type { Contact, EmailAddress, FolderRole } from "@flaremail/api";
import { normalizeAddress } from "../lib/address";
import { flattenAddresses } from "../mail/mime";
import { contacts } from "./schema";
import { DAY, type MailboxStore } from "./store";
import type { IndexFields } from "./types";

/**
 * The version of the rules below. A mailbox whose contacts were built under another
 * version builds them again from its mail when they are next read.
 */
const CONTACTS_VERSION = 1;

/** Addresses that take no replies, by their local part; they are never suggested. */
const NO_REPLY = /^(?:no[-_.]?reply|do[-_.]?not[-_.]?reply|mailer[-_.]?daemon|postmaster|bounces?)[-_.+@]/;

/** Folders whose mail adds no one: unsent drafts, junk, and mail thrown away. */
const IGNORED: ReadonlySet<FolderRole> = new Set(["drafts", "junk", "trash"]);

/** Someone a message names, and whether the mailbox wrote to them or heard from them. */
interface ContactSighting {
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

/** The contacts, kept up to date as mail is stored. */
export class ContactBook {
  private readonly db: MailboxStore["db"];

  constructor(private readonly store: MailboxStore) {
    this.db = store.db;
  }

  /** Counts one more message, which arrived or was sent `at`, for the people it names. Call inside a transaction. */
  note(sightings: ContactSighting[], at: number): void {
    for (const s of sightings) {
      const row = this.db.select().from(contacts).where(eq(contacts.address, s.address)).get();
      const next = addSighting(row, s, at);
      this.db.insert(contacts).values(next).onConflictDoUpdate({ target: contacts.address, set: next }).run();
    }
  }

  /**
   * Builds the contacts from the mail already stored, once for a mailbox made before
   * them, and again when the rules that pick them change (CONTACTS_VERSION).
   */
  private build(): void {
    if (this.store.metaNumber("contacts_version") === CONTACTS_VERSION) return;
    this.store.transaction(() => {
      const built = new Map<string, Contact>();
      // Read one row at a time, where Drizzle would hold every message at once.
      const rows = this.store.rows<{ role: FolderRole | null; from_json: string | null; to_json: string; cc_json: string; envelope: string | null; received_at: number }>(
        `SELECT f.role, m.from_json, m.to_json, m.cc_json, CASE WHEN f.role = 'sent' THEN m.envelope END AS envelope, m.received_at
         FROM messages m JOIN folders f ON f.id = m.folder_id
         WHERE f.role IS NULL OR f.role NOT IN ('drafts', 'junk', 'trash')`,
      );
      for (const r of rows) {
        const sightings = contactSightings(r.role, {
          from: r.from_json ? (JSON.parse(r.from_json) as EmailAddress) : null,
          to: JSON.parse(r.to_json) as EmailAddress[],
          cc: JSON.parse(r.cc_json) as EmailAddress[],
          bcc: r.envelope ? flattenAddresses((JSON.parse(r.envelope) as IndexFields["envelope"]).bcc) : [],
        });
        for (const s of sightings) built.set(s.address, addSighting(built.get(s.address), s, r.received_at));
      }
      this.db.delete(contacts).run();
      for (const c of built.values()) this.db.insert(contacts).values(c).run();
      this.store.setMeta("contacts_version", CONTACTS_VERSION);
    });
  }

  /**
   * The contacts matching `q`, or all of them, best first: those written to often and
   * lately, then those heard from. Leaves out `exclude`, the mailbox's own addresses.
   */
  suggest(opts: { q?: string; limit: number; exclude?: string[] }): Contact[] {
    this.build();
    const q = opts.q?.trim() ?? "";
    const exclude = new Set(opts.exclude);
    // Each message written to them counts four times one from them, of which at most ten
    // count, so a mailing list does not outrank people; the score halves after 60 days.
    const score = sql`(${contacts.sent_count} * 4 + min(${contacts.received_count}, 10)) / (1.0 + max(0, ${Date.now()} - ${contacts.last_at}) * 1.0 / ${60 * DAY})`;
    const query = this.db.select().from(contacts).orderBy(desc(score), desc(contacts.last_at), asc(contacts.address));
    // Without a query the best are the first rows; with one, they are checked in order until enough match.
    const rows = q ? query.all() : query.limit(opts.limit + exclude.size).all();
    const out: Contact[] = [];
    for (const r of rows) {
      if (exclude.has(r.address) || (q && !contactMatches(r, q))) continue;
      out.push(r);
      if (out.length >= opts.limit) break;
    }
    return out;
  }
}
