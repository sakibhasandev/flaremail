// Changing a search query the way Gmail's filter chips do: each chip adds, changes or
// removes its own operator and leaves the rest of what was typed as it was.

import { searchDay, searchTerms, type SearchTerm } from "@flaremail/api";

/** `op:value`, quoting a value with spaces. */
export function term(op: string, value: string): string {
  const text = value.replace(/"/g, "").trim();
  return /\s/.test(text) ? `${op}:"${text}"` : `${op}:${text}`;
}

/** The values of a query's terms with any of `ops`, in order. */
export function termValues(q: string, ops: readonly string[]): string[] {
  return searchTerms(q)
    .filter((t) => t.op !== undefined && ops.includes(t.op))
    .map((t) => t.value);
}

/** Whether the query has `op:value`, case aside. */
export function hasTerm(q: string, op: string, value: string): boolean {
  return searchTerms(q).some((t) => t.op === op && t.value.toLowerCase() === value);
}

/** The query without the terms `drop` picks, and with `add` at the end. */
export function editQuery(q: string, drop: (t: SearchTerm) => boolean, add: string[] = []): string {
  return [...searchTerms(q).filter((t) => !drop(t)).map((t) => t.raw), ...add].join(" ");
}

/** Drops every term with one of `ops`. */
export const withOps = (ops: readonly string[]) => (t: SearchTerm) => t.op !== undefined && ops.includes(t.op);

// ---------------------------------------------------------------- the chips' operators

export const FROM_OPS = ["from"] as const;
export const TO_OPS = ["to"] as const;
export const DATE_OPS = ["after", "before", "newer", "older", "newer_than", "older_than"] as const;

/** The Any time chip's choices, as Gmail offers them. */
export const DATE_PRESETS = [
  { value: "older_than:7d", label: "Older than a week" },
  { value: "older_than:1m", label: "Older than a month" },
  { value: "older_than:6m", label: "Older than 6 months" },
  { value: "older_than:1y", label: "Older than a year" },
] as const;

/** A day as `after:` and `before:` write it, from a date field's `2026-01-31`. */
function queryDay(isoDay: string): string {
  return isoDay.replace(/-/g, "/");
}

/** A date field's `2026-01-31`, from a day as `after:` and `before:` write it; undefined for other forms, and days that do not exist. */
function isoDay(value: string): string | undefined {
  const d = searchDay(value);
  const pad = (n: number, length = 2) => String(n).padStart(length, "0");
  return d ? `${pad(d.year, 4)}-${pad(d.month)}-${pad(d.day)}` : undefined;
}

/** The day after a date field's day, as a date field writes it. */
export function nextDay(iso: string, days = 1): string {
  const [y, m, d] = iso.split("-").map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

/**
 * What the query's date terms mean, for the Any time chip: a preset, a range of days (`to`
 * is the last day included, the day before `before:`), or terms it cannot show as either.
 */
export type DateFilter =
  | { kind: "any" }
  | { kind: "preset"; value: (typeof DATE_PRESETS)[number]["value"]; label: string }
  | { kind: "range"; from?: string; to?: string }
  | { kind: "other" };

export function dateFilter(q: string): DateFilter {
  const dates = searchTerms(q).filter(withOps(DATE_OPS));
  if (dates.length === 0) return { kind: "any" };
  if (dates.length === 1) {
    const preset = DATE_PRESETS.find((p) => p.value === `${dates[0]!.op}:${dates[0]!.value.toLowerCase()}`);
    if (preset) return { kind: "preset", ...preset };
  }
  const after = dates.filter((t) => t.op === "after" || t.op === "newer");
  const before = dates.filter((t) => t.op === "before" || t.op === "older");
  if (after.length > 1 || before.length > 1 || after.length + before.length !== dates.length) return { kind: "other" };
  const from = after[0] && isoDay(after[0].value);
  const until = before[0] && isoDay(before[0].value);
  if ((after[0] && !from) || (before[0] && !until)) return { kind: "other" };
  return { kind: "range", from, to: until && nextDay(until, -1) };
}

/** The query with its date terms replaced by those for the days `from` to `to`, both included. */
export function withDateRange(q: string, from: string | undefined, to: string | undefined): string {
  const add = [from && `after:${queryDay(from)}`, to && `before:${queryDay(nextDay(to))}`].filter((t): t is string => Boolean(t));
  return editQuery(q, withOps(DATE_OPS), add);
}

// ---------------------------------------------------------------- Advanced search

const openRequests = new Set<() => void>();

/** Opens the search box's options panel, as the Advanced search chip does. */
export function openSearchOptions(): void {
  for (const open of openRequests) open();
}

/** Runs `open` when something asks for the search options panel. Returns how to stop. */
export function onOpenSearchOptions(open: () => void): () => void {
  openRequests.add(open);
  return () => void openRequests.delete(open);
}
