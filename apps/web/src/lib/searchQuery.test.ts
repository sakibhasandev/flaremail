import { describe, expect, it } from "vitest";
import { dateFilter, editQuery, hasTerm, nextDay, term, termValues, withDateRange, withOps, DATE_OPS, FROM_OPS } from "./searchQuery";

describe("editing a query", () => {
  it("swaps one operator and leaves the rest as typed", () => {
    const q = 'in:trash from:bob subject:"big news" report';
    expect(termValues(q, FROM_OPS)).toEqual(["bob"]);
    expect(editQuery(q, withOps(FROM_OPS), [term("from", "Alice Smith")])).toBe('in:trash subject:"big news" report from:"Alice Smith"');
    expect(editQuery(q, withOps(FROM_OPS))).toBe('in:trash subject:"big news" report');
  });

  it("finds a term whatever its case", () => {
    expect(hasTerm("in:trash HAS:Attachment", "has", "attachment")).toBe(true);
    expect(hasTerm("in:trash attachment", "has", "attachment")).toBe(false);
  });
});

describe("the Any time chip", () => {
  it("names Gmail's presets", () => {
    expect(dateFilter("in:trash")).toEqual({ kind: "any" });
    expect(dateFilter("in:trash older_than:6m")).toMatchObject({ kind: "preset", value: "older_than:6m", label: "Older than 6 months" });
  });

  it("writes a range of days with the last day included, and reads it back", () => {
    const q = withDateRange("label:bills older_than:1y", "2026-01-01", "2026-01-31");
    expect(q).toBe("label:bills after:2026/01/01 before:2026/02/01");
    expect(dateFilter(q)).toEqual({ kind: "range", from: "2026-01-01", to: "2026-01-31" });
    expect(dateFilter("before:2026/3/1")).toEqual({ kind: "range", from: undefined, to: "2026-02-28" });
    expect(withDateRange(q, undefined, undefined)).toBe("label:bills");
  });

  it("leaves dates it cannot show as a range alone", () => {
    expect(dateFilter("newer_than:2d")).toEqual({ kind: "other" });
    expect(dateFilter("after:1767225600")).toEqual({ kind: "other" });
    // Days the calendar does not have, as with the day and month swapped.
    expect(dateFilter("after:2026/31/01")).toEqual({ kind: "other" });
    expect(dateFilter("before:2026-02-30")).toEqual({ kind: "other" });
    expect(dateFilter("after:2026/01/01 after:2026/02/01")).toEqual({ kind: "other" });
    expect(editQuery("in:sent newer_than:2d older:2026/1/1 x", withOps(DATE_OPS))).toBe("in:sent x");
  });

  it("counts days across months and years", () => {
    expect(nextDay("2026-12-31")).toBe("2027-01-01");
    expect(nextDay("2026-03-01", -1)).toBe("2026-02-28");
  });
});
