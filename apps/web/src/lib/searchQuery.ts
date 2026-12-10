// Changing a search query the way Gmail's filter chips do: each chip adds, changes or
// removes its own operator and leaves the rest of what was typed as it was. Terms are
// split as the server splits them (parseSearchQuery in apps/worker/src/mailbox/mailbox.ts).

/** One term of a query: `op:value`, `op:"a phrase"`, or a word. */
export interface Term {
  /** The operator, lower case, if any. */
  op?: string;
  value: string;
  /** As written. */
  raw: string;
}

export function splitTerms(q: string): Term[] {
  return [...q.matchAll(/(?:(\w+):)?(?:"([^"]*)"|(\S+))/g)].map((m) => ({
    op: m[1]?.toLowerCase(),
    value: m[2] ?? m[3] ?? "",
    raw: m[0],
  }));
}

/** `op:value`, quoting a value with spaces. */
export function term(op: string, value: string): string {
  const text = value.replace(/"/g, "").trim();
  return /\s/.test(text) ? `${op}:"${text}"` : `${op}:${text}`;
}

/** The values of a query's terms with any of `ops`, in order. */
export function termValues(q: string, ops: readonly string[]): string[] {
  return splitTerms(q)
    .filter((t) => t.op !== undefined && ops.includes(t.op))
    .map((t) => t.value);
}

/** Whether the query has `op:value`, case aside. */
export function hasTerm(q: string, op: string, value: string): boolean {
  return splitTerms(q).some((t) => t.op === op && t.value.toLowerCase() === value);
}

/** The query without the terms `drop` picks, and with `add` at the end. */
export function editQuery(q: string, drop: (t: Term) => boolean, add: string[] = []): string {
  return [...splitTerms(q).filter((t) => !drop(t)).map((t) => t.raw), ...add].join(" ");
}

/** Drops every term with one of `ops`. */
export const withOps = (ops: readonly string[]) => (t: Term) => t.op !== undefined && ops.includes(t.op);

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
export function queryDay(isoDay: string): string {
  return isoDay.replace(/-/g, "/");
}

/** A date field's `2026-01-31`, from a day as `after:` and `before:` write it; undefined for other forms. */
export function isoDay(value: string): string | undefined {
  const m = /^(\d{4})[/-](\d{1,2})[/-](\d{1,2})$/.exec(value);
  return m ? `${m[1]}-${m[2]!.padStart(2, "0")}-${m[3]!.padStart(2, "0")}` : undefined;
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
  const dates = splitTerms(q).filter(withOps(DATE_OPS));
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
