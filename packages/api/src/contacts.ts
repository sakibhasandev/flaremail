// Contacts, and how what someone types matches them.

import type { Millis } from "./common";

/**
 * Someone the mailbox wrote to or heard from, suggested when writing a message. The
 * mailbox keeps them from its own mail: the To, Cc and Bcc of mail in Sent, and the
 * sender of mail in any other folder but Drafts, Junk and Trash. Addresses that take no
 * replies, such as `no-reply@` or `mailer-daemon@`, are left out.
 */
export interface Contact {
  /** In lower case. */
  address: string;
  /** The name the newest message gave them, if any. */
  name: string | null;
  /** Messages in Sent to them. */
  sent_count: number;
  /** Messages from them. */
  received_count: number;
  /** When the newest of those messages arrived or was sent. */
  last_at: Millis;
}

/** The most contacts one request returns. */
export const MAX_CONTACTS = 1000;

/** Lower case without accents, so "Zoë" matches "zoe". */
const foldCase = (s: string) => s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();

/** The words of a name, address or query: runs of letters and digits, folded. */
export function contactWords(s: string): string[] {
  return foldCase(s).split(/[^\p{L}\p{N}]+/u).filter(Boolean);
}

/**
 * Whether a contact matches what someone typed, as Gmail's suggestions do: the start of
 * the address (`sakib@n`), or each word typed starting a word of the name or address
 * (`sa` matches "Ariful Hasan Sakib" and sakib@example.com; `hasan s` matches "Sakib Hasan").
 */
export function contactMatches(contact: Pick<Contact, "address" | "name">, query: string): boolean {
  const q = foldCase(query.trim());
  if (!q) return false;
  if (foldCase(contact.address).startsWith(q)) return true;
  const typed = contactWords(q);
  if (typed.length === 0) return false;
  const words = [...contactWords(contact.name ?? ""), ...contactWords(contact.address)];
  return typed.every((t) => words.some((w) => w.startsWith(t)));
}
