import { describe, expect, it } from "vitest";
import type { Folder, MessageSummary } from "@flaremail/api";
import { keepInPlace, pinAt, viewLists } from "./queries";
import { STARRED } from "./format";

const inbox: Folder = { ...STARRED, id: 1, name: "INBOX", role: "inbox" };
const archive: Folder = { ...STARRED, id: 5, name: "Archive", role: "archive" };

describe("viewLists", () => {
  it("splits an Unread first inbox into unread, then read", () => {
    expect(viewLists(inbox, { type: "unread", tabs: ["promotions"] })).toEqual([
      { folder: "1", group: "thread", category: undefined, is: "unread" },
      { folder: "1", group: "thread", category: undefined, is: "read" },
    ]);
  });

  it("splits a Starred first inbox into starred, then the rest", () => {
    expect(viewLists(inbox, { type: "starred", tabs: [] }).map((l) => l.is)).toEqual(["starred", "unstarred"]);
  });

  it("lists the default inbox's Primary tab as one list", () => {
    const lists = viewLists(inbox, { type: "default", tabs: ["promotions", "social"] });
    expect(lists).toHaveLength(1);
    // Primary holds the categories without a tab of their own.
    expect(lists[0]!.category?.split(",")).toEqual(expect.arrayContaining(["primary", "updates", "forums"]));
    expect(lists[0]!.category?.split(",")).not.toEqual(expect.arrayContaining(["promotions"]));
    expect(lists[0]!.is).toBeUndefined();
  });

  it("does not split a category's own list, a search or another folder", () => {
    expect(viewLists(inbox, { type: "unread", category: "updates", tabs: [] })).toHaveLength(1);
    expect(viewLists(inbox, { type: "unread", q: "invoice", tabs: [] })).toEqual([{ folder: "all", q: "invoice" }]);
    expect(viewLists(archive, { type: "unread", tabs: [] })).toEqual([{ folder: "5", group: "thread" }]);
    expect(viewLists(STARRED, { type: "starred", tabs: [] })).toEqual([{ folder: "all", group: "thread", is: "starred" }]);
  });
});

describe("keepInPlace", () => {
  const m = (id: string) => ({ id }) as MessageSummary;
  const ids = (lists: [MessageSummary[], MessageSummary[]]) => lists.map((l) => l.map((x) => x.id));

  it("keeps an opened unread message in the unread section after reading it moves it out", () => {
    const pin = pinAt([[m("u1"), m("u2"), m("u3")], [m("r1")]], "u2")!;
    // Marked read, it is now among the read mail.
    const now: [MessageSummary[], MessageSummary[]] = [[m("u1"), m("u3")], [m("r1"), m("u2")]];
    expect(ids(keepInPlace(now, pin))).toEqual([["u1", "u2", "u3"], ["r1"]]);
  });

  it("goes by the message that came after it, when newer mail has arrived above", () => {
    const pin = pinAt([[m("u1"), m("u2")], []], "u1")!;
    expect(ids(keepInPlace([[m("new"), m("u2")], [m("u1")]], pin))).toEqual([["new", "u1", "u2"], []]);
  });

  it("puts it back at its place when it was last, or the one after it has gone", () => {
    const pin = pinAt([[m("u1"), m("u2")], []], "u2")!;
    expect(ids(keepInPlace([[m("u1")], [m("u2")]], pin))).toEqual([["u1", "u2"], []]);
    expect(ids(keepInPlace([[], []], pin))).toEqual([["u2"], []]);
  });

  it("changes nothing while the message is still where it was", () => {
    const lists: [MessageSummary[], MessageSummary[]] = [[m("u1")], [m("r1")]];
    expect(keepInPlace(lists, pinAt(lists, "u1"))).toBe(lists);
    expect(keepInPlace(lists, undefined)).toBe(lists);
  });
});
