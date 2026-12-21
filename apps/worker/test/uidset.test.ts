// UID sets: ranges written either way round, `*`, white space and malformed sets.

import { describe, expect, it } from "vitest";
import { parseUidSet } from "@flaremail/core/lib/uidset";

describe("UID set parsing", () => {
  it("orders each range and stands `*` for the largest UID", () => {
    expect(parseUidSet("1:5,7,9:*", 12)).toEqual([
      [1, 5],
      [7, 7],
      [9, 12],
    ]);
    expect(parseUidSet("5:2", 9)).toEqual([[2, 5]]);
    expect(parseUidSet("*:3", 2)).toEqual([[2, 3]]);
    expect(parseUidSet("*", 0)).toEqual([[0, 0]]);
    expect(parseUidSet(" 3 , 4 ", 9)).toEqual([[3, 4]]);
    expect(parseUidSet("", 5)).toEqual([]);
  });

  it("refuses malformed pieces and numbers too large to be exact", () => {
    for (const text of ["1:", "a", "1,,2", "99999999999999999999"]) expect(parseUidSet(text, 5)).toBeNull();
  });
});
