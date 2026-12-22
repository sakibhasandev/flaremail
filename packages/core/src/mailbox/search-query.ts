// Reads what a person types in the search box: Gmail's operators, dates and words. Nothing here
// touches the database; searches.ts runs what this makes.

import { CATEGORIES, labelSearchName, searchTerms } from "@flaremail/api";
import type { Category, FolderRole, SearchTerm } from "@flaremail/api";
import { MESSAGE_FILTERS } from "./filters";
import type { FolderRow } from "./rows";
import { DAY } from "./store";
import type { MessageFilter } from "./types";

/** `in:` names for system folders, with Gmail's words for the same folders. */
const IN_ROLES: Record<string, FolderRole> = {
  inbox: "inbox",
  sent: "sent",
  drafts: "drafts",
  draft: "drafts",
  archive: "archive",
  junk: "junk",
  spam: "junk",
  trash: "trash",
};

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

const DAY_VALUE = /^(?:\d{4}[/-]\d{1,2}[/-]\d{1,2}|\d{9,11})$/;
const SPAN_VALUE = /^\d{1,4}[dwmy]$/;

/** A narrowing operator: the values it takes, and how a value it takes narrows the query. A term with any other value stays text. */
interface SearchOperator {
  takes: (value: string) => boolean;
  read: (out: SearchQuery, value: string) => void;
}

/** `in:` and `label:` name a folder; `in:anywhere` takes in Junk and Trash. */
function folderOperator(op: "in" | "label"): SearchOperator {
  return {
    takes: (value) => value !== "",
    read: (out, value) => {
      if (op === "in" && value === "anywhere") out.anywhere = true;
      else out.folders.push({ op, name: labelSearchName(value) });
    },
  };
}

/** A date operator, kept as `op`, whose value is written as `pattern` wants. */
function timeOperator(op: TimeTerm["op"], pattern: RegExp): SearchOperator {
  return { takes: (value) => pattern.test(value), read: (out, value) => out.times.push({ op, value }) };
}

/** The narrowing operators by name, in a Map so that no name finds what objects inherit. */
const SEARCH_OPERATORS = new Map<string, SearchOperator>([
  ["in", folderOperator("in")],
  ["label", folderOperator("label")],
  ["is", { takes: (value) => value in MESSAGE_FILTERS, read: (out, value) => out.is.push(value as MessageFilter) }],
  [
    "category",
    {
      takes: (value) => value === "primary" || CATEGORIES.includes(value as Category),
      read: (out, value) => out.categories.push(value as Category | "primary"),
    },
  ],
  [
    "has",
    {
      takes: (value) => value === "attachment" || value === "attachments",
      read: (out) => {
        out.attachment = true;
      },
    },
  ],
  ["after", timeOperator("after", DAY_VALUE)],
  ["newer", timeOperator("after", DAY_VALUE)],
  ["before", timeOperator("before", DAY_VALUE)],
  ["older", timeOperator("before", DAY_VALUE)],
  ["newer_than", timeOperator("newer_than", SPAN_VALUE)],
  ["older_than", timeOperator("older_than", SPAN_VALUE)],
]);

/** Splits Gmail's narrowing operators (`in:`, `label:`, `is:`, `category:`, `has:`, dates) from the words of a search. */
export function parseSearchQuery(q: string): SearchQuery {
  const out: SearchQuery = { folders: [], anywhere: false, is: [], categories: [], attachment: false, times: [], text: "" };
  const rest: string[] = [];
  for (const term of searchTerms(q)) {
    const operator = term.op === undefined ? undefined : SEARCH_OPERATORS.get(term.op);
    const value = term.value.toLowerCase();
    if (operator?.takes(value)) operator.read(out, value);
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
  const role = term.op === "in" ? IN_ROLES[term.name] : undefined;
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
  if (/^\d+$/.test(value)) return Number(value) * 1000;
  const [y, m, d] = value.split(/[/-]/).map(Number) as [number, number, number];
  const utc = Date.UTC(y, m - 1, d);
  // The zone's offset at its own midnight, which differs from UTC midnight's around a change of clocks.
  return utc - zoneOffset(timeZone, utc - zoneOffset(timeZone, utc));
}

/** `now` less a span such as `7d` or `6m`; months and years by the calendar. */
function spanBefore(value: string, now: number): number {
  const n = Number(value.slice(0, -1));
  const at = new Date(now);
  switch (value.at(-1)) {
    case "d":
      return now - n * DAY;
    case "w":
      return now - n * 7 * DAY;
    case "m":
      return at.setUTCMonth(at.getUTCMonth() - n);
    default:
      return at.setUTCFullYear(at.getUTCFullYear() - n);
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
const FTS_COLUMNS: Record<string, string> = {
  from: "sender",
  to: "recipients",
  cc: "recipients",
  subject: "subject",
  body: "body",
};

/** One term of a search as an FTS5 expression: a quoted phrase, or words that each match as a prefix; null when it has no word. */
function ftsTerm({ op, value, phrase }: SearchTerm): string | null {
  const column = op && FTS_COLUMNS[op];
  const text = op && !column ? `${op}:${value}` : value;
  // Keep only characters the tokenizer indexes; the rest separate words.
  const tokens = text
    .split(/[^\p{L}\p{N}_]+/u)
    .filter(Boolean)
    .map((t) => `"${t.replace(/"/g, '""')}"`);
  if (tokens.length === 0) return null;
  const expr = phrase ? tokens.join(" + ") : tokens.map((t) => `${t}*`).join(" ");
  return column ? `${column} : (${expr})` : `(${expr})`;
}

/**
 * Turns free text into an FTS5 query. Supports `from:`, `to:`, `subject:`, `body:`, quoted
 * phrases, and as in Gmail `OR` in capitals between two terms, for either: `rent invoice OR bill`
 * is rent and either invoice or bill.
 */
export function buildFtsQuery(q: string): string | null {
  // Terms that must all match, each one term or several of which one will do.
  const groups: string[][] = [];
  let or = false;
  for (const term of searchTerms(q)) {
    if (term.raw === "OR") {
      or = groups.length > 0;
      continue;
    }
    const expr = ftsTerm(term);
    if (expr === null) continue;
    if (or) groups.at(-1)!.push(expr);
    else groups.push([expr]);
    or = false;
  }
  if (!groups.length) return null;
  return groups.map((g) => (g.length > 1 ? `(${g.join(" OR ")})` : g[0])).join(" AND ");
}
