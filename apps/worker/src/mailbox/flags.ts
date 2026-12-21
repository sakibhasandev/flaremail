// IMAP flags: the five system flags are stored as columns, keywords as JSON.

import type { FlagChange } from "@flaremail/api";
import { badRequest } from "../lib/errors";

const SYSTEM_FLAG_COLUMNS = {
  "\\seen": ["\\Seen", "seen"],
  "\\answered": ["\\Answered", "answered"],
  "\\flagged": ["\\Flagged", "flagged"],
  "\\deleted": ["\\Deleted", "deleted"],
  "\\draft": ["\\Draft", "draft"],
} as const;

interface FlagColumns {
  seen: number;
  answered: number;
  flagged: number;
  deleted: number;
  draft: number;
  keywords: string;
}

/**
 * A keyword is an IMAP atom (RFC 3501, 9): printable ASCII without the characters IMAP
 * gives a meaning. Mail apps see keywords through the proxy, which cannot write others.
 */
const KEYWORD = /^[^\s(){%*"\\\]\x00-\x1f\x7f-\uffff]{1,64}$/;
const MAX_KEYWORDS = 64;

/** Normalizes a flag: system flags get their canonical case; invalid flags are refused. */
function normalizeFlag(flag: string): string {
  const lower = flag.toLowerCase();
  if (lower in SYSTEM_FLAG_COLUMNS) return SYSTEM_FLAG_COLUMNS[lower as keyof typeof SYSTEM_FLAG_COLUMNS][0];
  if (flag.startsWith("\\")) throw badRequest(`Unknown system flag ${flag}.`);
  if (!KEYWORD.test(flag)) throw badRequest(`Invalid keyword ${JSON.stringify(flag)}.`);
  return flag;
}

export function rowFlags(row: FlagColumns): string[] {
  const flags: string[] = [];
  if (row.seen) flags.push("\\Seen");
  if (row.answered) flags.push("\\Answered");
  if (row.flagged) flags.push("\\Flagged");
  if (row.deleted) flags.push("\\Deleted");
  if (row.draft) flags.push("\\Draft");
  for (const k of JSON.parse(row.keywords) as string[]) flags.push(k);
  return flags;
}

function dedupe(flags: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const f of flags) {
    const key = f.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(f);
    }
  }
  return out;
}

export function applyFlagChange(current: string[], change: FlagChange): string[] {
  let flags = change.set ? change.set.map(normalizeFlag) : [...current];
  if (change.add) flags = flags.concat(change.add.map(normalizeFlag));
  if (change.remove) {
    const remove = new Set(change.remove.map((f) => normalizeFlag(f).toLowerCase()));
    flags = flags.filter((f) => !remove.has(f.toLowerCase()));
  }
  flags = dedupe(flags);
  if (flags.length > MAX_KEYWORDS + 5) throw badRequest("Too many flags.");
  return flags;
}

export function flagsToColumns(flags: string[]): FlagColumns {
  const lower = new Set(flags.map((f) => f.toLowerCase()));
  return {
    seen: lower.has("\\seen") ? 1 : 0,
    answered: lower.has("\\answered") ? 1 : 0,
    flagged: lower.has("\\flagged") ? 1 : 0,
    deleted: lower.has("\\deleted") ? 1 : 0,
    draft: lower.has("\\draft") ? 1 : 0,
    keywords: JSON.stringify(flags.filter((f) => !f.startsWith("\\"))),
  };
}

export function sameFlags(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  const set = new Set(a.map((f) => f.toLowerCase()));
  return b.every((f) => set.has(f.toLowerCase()));
}
