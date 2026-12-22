// How a search is written and ordered.

import { CATEGORIES } from "./folders";

/** How search results are ordered: newest first, or the best matches first. */
export type SearchSort = "newest" | "relevance";
export const SEARCH_SORTS: readonly SearchSort[] = ["newest", "relevance"];

/** One term of a search: a word or `"a phrase"`, on its own or after an operator, as in `from:ana`. */
export interface SearchTerm {
  /** What is before the colon, lower case, if anything, whether or not search has such an operator. */
  op?: string;
  /** The word, or the phrase without its quotes. */
  value: string;
  /** Whether the value is in quotes. */
  phrase: boolean;
  /** As written. */
  raw: string;
}

/** Splits a search into its terms, the same way for the server that runs it and the web inbox that edits and highlights it. */
export function searchTerms(q: string): SearchTerm[] {
  return [...q.matchAll(/(?:(\w+):)?(?:"([^"]*)"|(\S+))/g)].map((m) => ({
    op: m[1]?.toLowerCase(),
    value: m[2] ?? m[3] ?? "",
    phrase: m[2] !== undefined,
    raw: m[0],
  }));
}

/** A day as `after:` and `before:` write it. */
export interface SearchDay {
  year: number;
  /** From 1. */
  month: number;
  day: number;
}

/** The day that `2026/01/31` or `2026-1-31` names; null for other text, and for a day the calendar lacks, such as `2026/31/01`. */
export function searchDay(value: string): SearchDay | null {
  const m = /^(\d{4})[/-](\d{1,2})[/-](\d{1,2})$/.exec(value);
  if (!m) return null;
  const [year, month, day] = [Number(m[1]), Number(m[2]), Number(m[3])];
  // A month past December, or a day past the month's last, carries over into another month.
  const at = new Date(Date.UTC(year, month - 1, day));
  return at.getUTCMonth() === month - 1 && at.getUTCDate() === day ? { year, month, day } : null;
}

const anyValue = (value: string) => value !== "";
const oneOf = (...values: string[]) => (value: string) => values.includes(value);
/** A day, or a time in seconds since 1970. */
const dayOrTime = (value: string) => /^\d{9,11}$/.test(value) || searchDay(value) !== null;
const span = (value: string) => /^\d{1,4}[dwmy]$/.test(value);

/** The operators that narrow a search, with the values each takes, in lower case. In a Map, so that no name finds what objects inherit. */
const NARROWING = new Map<string, (value: string) => boolean>([
  ["in", anyValue],
  ["label", anyValue],
  ["is", oneOf("unread", "read", "starred", "unstarred")],
  ["category", oneOf("primary", ...CATEGORIES)],
  ["has", oneOf("attachment", "attachments")],
  ["after", dayOrTime],
  ["newer", dayOrTime],
  ["before", dayOrTime],
  ["older", dayOrTime],
  ["newer_than", span],
  ["older_than", span],
]);

/**
 * Whether a term narrows a search, as `is:unread` and `after:2026/01/31` do, rather than being
 * words to look for. An operator with a value it does not take, such as `is:important`, is words.
 */
export function narrowsSearch({ op, value }: SearchTerm): boolean {
  return op !== undefined && (NARROWING.get(op)?.(value.toLowerCase()) ?? false);
}
