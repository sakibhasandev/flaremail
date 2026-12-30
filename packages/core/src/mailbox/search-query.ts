// Reads what a person types in the search box: Gmail's operators, dates and words. Nothing here
// touches the database; searches.ts runs what this makes.

import { labelSearchName, narrowsSearch, searchDay, searchTerms } from "@flaremail/api";
import type { Category, FolderRole, SearchTerm } from "@flaremail/api";
import type { FolderRow } from "./rows";
import { DAY } from "./store";
import type { MessageFilter } from "./types";

/** `in:` names for system folders, with Gmail's words for the same folders. */
const IN_ROLES = new Map<string, FolderRole>([
  ["inbox", "inbox"],
  ["sent", "sent"],
  ["drafts", "drafts"],
  ["draft", "drafts"],
  ["archive", "archive"],
  ["junk", "junk"],
  ["spam", "junk"],
  ["trash", "trash"],
]);

export interface SearchQuery {
  /** `in:` and `label:` terms, lower case. */
  folders: { op: "in" | "label"; name: string }[];
  /** `in:anywhere`: Junk and Trash too. */
  anywhere: boolean;
  is: MessageFilter[];
  categories: (Category | "primary")[];
  /** `has:attachment`. */
  attachment: boolean;
  /** Limits on when mail was received, as written; `timeRange` reads them. */
  times: TimeTerm[];
  /** The rest, for the full-text index. */
  text: string;
}

/**
 * Gmail's date operators: `after:` and `before:` a day (`2026/01/31`, `2026-01-31`, or
 * seconds since 1970), and `newer_than:` and `older_than:` a span (`7d`, `2w`, `6m`, `1y`).
 * `newer:` and `older:` are Gmail's other names for `after:` and `before:`.
 */
interface TimeTerm {
  op: "after" | "before" | "newer_than" | "older_than";
  value: string;
}

/** How a narrowing operator's value narrows the query. */
type ReadOperator = (out: SearchQuery, value: string) => void;

/** `in:` and `label:` name a folder; `in:anywhere` takes in Junk and Trash. */
function folderOperator(op: "in" | "label"): ReadOperator {
  return (out, value) => {
    if (op === "in" && value === "anywhere") out.anywhere = true;
    else out.folders.push({ op, name: labelSearchName(value) });
  };
}

/** A date operator, kept as `op`. */
function timeOperator(op: TimeTerm["op"]): ReadOperator {
  return (out, value) => out.times.push({ op, value });
}

/** The narrowing operators by name. Which values each takes is in packages/api/src/search.ts (narrowsSearch), which the web inbox reads too. */
const SEARCH_OPERATORS = new Map<string, ReadOperator>([
  ["in", folderOperator("in")],
  ["label", folderOperator("label")],
  ["is", (out, value) => out.is.push(value as MessageFilter)],
  ["category", (out, value) => out.categories.push(value as Category | "primary")],
  [
    "has",
    (out) => {
      out.attachment = true;
    },
  ],
  ["after", timeOperator("after")],
  ["newer", timeOperator("after")],
  ["before", timeOperator("before")],
  ["older", timeOperator("before")],
  ["newer_than", timeOperator("newer_than")],
  ["older_than", timeOperator("older_than")],
]);

/** Splits Gmail's narrowing operators (`in:`, `label:`, `is:`, `category:`, `has:`, dates) from the words of a search. */
export function parseSearchQuery(q: string): SearchQuery {
  const out: SearchQuery = { folders: [], anywhere: false, is: [], categories: [], attachment: false, times: [], text: "" };
  const rest: string[] = [];
  for (const term of searchTerms(q)) {
    const read = narrowsSearch(term) ? SEARCH_OPERATORS.get(term.op!) : undefined;
    if (read) read(out, term.value.toLowerCase());
    else rest.push(term.raw);
  }
  out.text = rest.join(" ");
  return out;
}

/** Whether a search has operators besides `in:` and `label:` that narrow it, so that it needs no words. */
export function isNarrowed(parsed: SearchQuery): boolean {
  return parsed.is.length > 0 || parsed.categories.length > 0 || parsed.attachment || parsed.times.length > 0;
}

/**
 * The folder an `in:` or `label:` term names. `in:` names a system folder by its role, as in
 * `in:spam`, or any folder by its name; `label:` only a folder the person made.
 */
export function findSearchFolder<F extends Pick<FolderRow, "name" | "role">>(all: F[], term: SearchQuery["folders"][number]): F | undefined {
  const role = term.op === "in" ? IN_ROLES.get(term.name) : undefined;
  return role
    ? all.find((f) => f.role === role)
    : all.find((f) => (term.op === "in" || !f.role) && labelSearchName(f.name) === term.name);
}

/** How far ahead of UTC an IANA time zone is at an instant, in milliseconds; 0 for UTC or an unknown zone. */
function zoneOffset(timeZone: string | undefined, at: number): number {
  if (!timeZone) return 0;
  try {
    const name = new Intl.DateTimeFormat("en-US", { timeZone, timeZoneName: "longOffset" })
      .formatToParts(at)
      .find((p) => p.type === "timeZoneName")?.value;
    const m = name && /GMT([+-])(\d{2}):(\d{2})/.exec(name);
    return m ? (m[1] === "-" ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3])) * 60_000 : 0;
  } catch {
    return 0;
  }
}

/** The start of a day as `after:` and `before:` write it, in `timeZone`; or a time in seconds. */
function dayStart(value: string, timeZone: string | undefined): number {
  const day = searchDay(value);
  if (!day) return Number(value) * 1000;
  const utc = Date.UTC(day.year, day.month - 1, day.day);
  // The zone's offset at its own midnight, which differs from UTC midnight's around a change of clocks.
  return utc - zoneOffset(timeZone, utc - zoneOffset(timeZone, utc));
}

/** `now` less some months by the calendar: the same day and time, or the month's last day when it is shorter. */
function monthsBefore(months: number, now: number): number {
  const at = new Date(now);
  const day = at.getUTCDate();
  // From the 1st, which every month has: 31 March less a month would otherwise be "31 February", 3 March.
  at.setUTCDate(1);
  at.setUTCMonth(at.getUTCMonth() - months);
  const last = new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth() + 1, 0)).getUTCDate();
  return at.setUTCDate(Math.min(day, last));
}

/** `now` less a span such as `7d` or `6m`; months and years by the calendar. */
function spanBefore(value: string, now: number): number {
  const n = Number(value.slice(0, -1));
  switch (value.at(-1)) {
    case "d":
      return now - n * DAY;
    case "w":
      return now - n * 7 * DAY;
    case "m":
      return monthsBefore(n, now);
    default:
      return monthsBefore(n * 12, now);
  }
}

/**
 * The received times that date operators allow: from `since`, and before `until`. As in
 * Gmail, `after:` takes the day it names and `before:` stops at its start; days are read in
 * `timeZone`, an IANA name such as `Asia/Dhaka`, or else UTC.
 */
export function timeRange(times: TimeTerm[], now: number, timeZone?: string): { since: number | null; until: number | null } {
  let since: number | null = null;
  let until: number | null = null;
  for (const t of times) {
    const at = t.op === "after" || t.op === "before" ? dayStart(t.value, timeZone) : spanBefore(t.value, now);
    if (t.op === "after" || t.op === "newer_than") since = Math.max(since ?? at, at);
    else until = Math.min(until ?? at, at);
  }
  return { since, until };
}

/** The search index's columns that `from:`, `to:`, `cc:`, `subject:` and `body:` search. */
const FTS_COLUMNS = new Map([
  ["from", "sender"],
  ["to", "recipients"],
  ["cc", "recipients"],
  ["subject", "subject"],
  ["body", "body"],
]);

/** How words are matched. By default each also matches the longer words it starts, as suits a search still being typed. */
interface WordMatch {
  /** Whole words only, as filters match them. */
  whole?: boolean;
  /** Look in this column of the index alone, and read `from:` and the like as words. */
  column?: "sender" | "recipients" | "subject";
}

/** One term of a search as an FTS5 expression: a quoted phrase, or words that each match as a prefix; null when it has no word. */
function ftsTerm({ op, value, phrase }: Omit<SearchTerm, "raw">, match: WordMatch = {}): string | null {
  const named = match.column ? undefined : op && FTS_COLUMNS.get(op);
  const column = match.column ?? named;
  const text = op && !named ? `${op}:${value}` : value;
  // Keep only characters the tokenizer indexes; the rest separate words.
  const tokens = text
    .split(/[^\p{L}\p{N}_]+/u)
    .filter(Boolean)
    .map((t) => `"${t.replace(/"/g, '""')}"`);
  if (tokens.length === 0) return null;
  // A whole term, such as an address, is written without spaces, so its words follow each other.
  const expr = phrase || match.whole ? tokens.join(" + ") : tokens.map((t) => `${t}*`).join(" ");
  return column ? `${column} : (${expr})` : `(${expr})`;
}

/** Words that follow each other in one column of the index, as an FTS5 query; null when there are none. */
export function ftsPhrase(text: string, column: NonNullable<WordMatch["column"]>): string | null {
  return ftsTerm({ value: text, phrase: true }, { column });
}

/** Whether a search's text asks for words at all: anything but the `OR`s left between narrowing operators. */
export function hasWords(q: string): boolean {
  return searchTerms(q).some((term) => term.raw !== "OR");
}

/**
 * Turns free text into an FTS5 query. Supports `from:`, `to:`, `subject:`, `body:`, quoted
 * phrases, and as in Gmail `OR` in capitals between two terms, for either: `rent invoice OR bill`
 * is rent and either invoice or bill.
 */
export function buildFtsQuery(q: string, match: WordMatch = {}): string | null {
  // Terms that must all match, each one term or several of which one will do.
  const groups: string[][] = [];
  let or = false;
  for (const term of searchTerms(q)) {
    if (term.raw === "OR") {
      or = groups.length > 0;
      continue;
    }
    const expr = ftsTerm(term, match);
    if (expr === null) continue;
    if (or) groups.at(-1)!.push(expr);
    else groups.push([expr]);
    or = false;
  }
  if (!groups.length) return null;
  return groups.map((g) => (g.length > 1 ? `(${g.join(" OR ")})` : g[0])).join(" AND ");
}
