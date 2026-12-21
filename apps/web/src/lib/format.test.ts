import { afterEach, describe, expect, it, vi } from "vitest";
import type { Folder } from "@flaremail/api";
import { STARRED, formatAddress, formatAddressList, formatBytes, parseAddressInput, relativeTime, viewQuery } from "./format";

describe("relativeTime", () => {
  const now = Date.UTC(2026, 5, 15, 12, 0, 0);
  const rel = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" });
  afterEach(() => vi.useRealTimers());

  it("says how long ago, in the largest unit under a month", () => {
    vi.useFakeTimers({ now });
    expect(relativeTime(null)).toBe("never");
    expect(relativeTime(0)).toBe("never");
    expect(relativeTime(now - 30_000)).toBe("just now");
    expect(relativeTime(now + 30_000)).toBe("just now");
    expect(relativeTime(now - 5 * 60_000)).toBe(rel.format(-5, "minute"));
    expect(relativeTime(now + 3 * 3_600_000)).toBe(rel.format(3, "hour"));
    expect(relativeTime(now - 86_400_000)).toBe(rel.format(-1, "day"));
    expect(relativeTime(now - 29 * 86_400_000)).toBe(rel.format(-29, "day"));
  });

  it("gives the date from a month away", () => {
    vi.useFakeTimers({ now });
    const then = now - 45 * 86_400_000;
    const date = new Intl.DateTimeFormat(undefined, { year: "numeric", month: "short", day: "numeric" }).format(new Date(then));
    expect(relativeTime(then)).toBe(date);
  });
});

describe("formatBytes", () => {
  it("uses the largest unit, with a decimal under 10", () => {
    expect(formatBytes(0)).toBe("0 B");
    expect(formatBytes(1023)).toBe("1023 B");
    expect(formatBytes(1024)).toBe("1.0 KB");
    expect(formatBytes(1536)).toBe("1.5 KB");
    expect(formatBytes(10 * 1024)).toBe("10 KB");
    expect(formatBytes(1024 ** 2 * 2.25)).toBe("2.3 MB");
    expect(formatBytes(1024 ** 3 * 15)).toBe("15 GB");
    expect(formatBytes(1024 ** 4)).toBe("1.0 TB");
  });

  it("stops at terabytes", () => {
    expect(formatBytes(1024 ** 5)).toBe("1024 TB");
  });
});

describe("parseAddressInput", () => {
  it("reads addresses separated by commas, semicolons or lines", () => {
    expect(parseAddressInput("ann@example.com, bob@example.org;\ncy@example.net")).toEqual({
      addresses: [
        { name: null, address: "ann@example.com" },
        { name: null, address: "bob@example.org" },
        { name: null, address: "cy@example.net" },
      ],
      invalid: [],
    });
  });

  it("reads names, quoted or not, with their escapes", () => {
    expect(parseAddressInput(`Ann Lee <ann@example.com>, "Lee, Bob \\"B\\"" <bob@example.org>  ,"Cy" <cy@example.net>`).addresses).toEqual([
      { name: "Ann Lee", address: "ann@example.com" },
      { name: `Lee, Bob "B"`, address: "bob@example.org" },
      { name: "Cy", address: "cy@example.net" },
    ]);
    expect(parseAddressInput("<ann@example.com>").addresses).toEqual([{ name: null, address: "ann@example.com" }]);
    expect(parseAddressInput(`"" < ann@example.com >`).addresses).toEqual([{ name: null, address: "ann@example.com" }]);
  });

  it("does not split inside angle brackets", () => {
    expect(parseAddressInput("Ann <ann,lee@example.com>")).toEqual({ addresses: [], invalid: ["Ann <ann,lee@example.com>"] });
  });

  it("skips empty parts and lists what is not an address", () => {
    expect(parseAddressInput(" , ann@example.com,, not an address; Bob <bob@> ;")).toEqual({
      addresses: [{ name: null, address: "ann@example.com" }],
      invalid: ["not an address", "Bob <bob@>"],
    });
    expect(parseAddressInput("")).toEqual({ addresses: [], invalid: [] });
    expect(parseAddressInput("Ann <ann@example.com> trailing")).toEqual({ addresses: [], invalid: ["Ann <ann@example.com> trailing"] });
  });

  it("reads back a name formatAddress quoted, with escaped quotes and a comma", () => {
    const john = { name: 'John "JD, Jr" Doe', address: "john@example.com" };
    expect(formatAddress(john)).toBe(`"John \\"JD, Jr\\" Doe" <john@example.com>`);
    expect(parseAddressInput(formatAddress(john))).toEqual({ addresses: [john], invalid: [] });
    const ends = { name: "back\\slash", address: "b@example.com" };
    expect(parseAddressInput(formatAddressList([ends, john])).addresses).toEqual([ends, john]);
  });

  it("does not let a sender's name end its quote and add recipients", () => {
    const sender = { name: 'x" <a@evil.co>, boss@corp.com, "y', address: "sender@example.com" };
    expect(parseAddressInput(formatAddress(sender))).toEqual({ addresses: [sender], invalid: [] });
    // As a reply's To field holds it, with another recipient after.
    expect(parseAddressInput(`${formatAddress(sender)}, ann@example.com`).addresses.map((a) => a.address)).toEqual([
      "sender@example.com",
      "ann@example.com",
    ]);
  });

  it("finds the address in the last angle brackets, after a name holding its own", () => {
    expect(parseAddressInput(`"Ann <ann@old.example>" <ann@example.com>`).addresses).toEqual([{ name: "Ann <ann@old.example>", address: "ann@example.com" }]);
    expect(parseAddressInput("Ann <<ann@example.com>").addresses).toEqual([{ name: "Ann <", address: "ann@example.com" }]);
    expect(parseAddressInput("Ann <ann@example.com>>").invalid).toEqual(["Ann <ann@example.com>>"]);
  });

  it("parses a long run of angle brackets at once", () => {
    const hostile = "<".repeat(200_000);
    const started = performance.now();
    expect(parseAddressInput(`"${hostile}" <ann@example.com>, ${hostile}`).addresses).toEqual([{ name: hostile, address: "ann@example.com" }]);
    expect(performance.now() - started).toBeLessThan(1000);
  });

  it("keeps an unclosed quote's separators in one part", () => {
    expect(parseAddressInput(`"Ann, <ann@example.com>, bob@example.org`)).toEqual({
      addresses: [],
      invalid: [`"Ann, <ann@example.com>, bob@example.org`],
    });
  });
});

describe("viewQuery", () => {
  const folder = (id: number, name: string, role: Folder["role"]): Folder => ({ ...STARRED, id, name, role });

  it("is the query that lists the view, with a space after", () => {
    expect(viewQuery(undefined)).toBe("");
    expect(viewQuery(STARRED)).toBe("is:starred ");
    expect(viewQuery(folder(1, "INBOX", "inbox"))).toBe("");
    expect(viewQuery(folder(1, "INBOX", "inbox"), "social")).toBe("category:social ");
    expect(viewQuery(folder(3, "Sent", "sent"))).toBe("in:sent ");
    expect(viewQuery(folder(9, "City Bank/Statements", null))).toBe("label:city-bank-statements ");
  });
});
