import { describe, expect, it } from "vitest";
import type { Folder } from "@flaremail/api";
import {
  describeActions,
  describeConditions,
  EMPTY_FILTER,
  filterFolder,
  filterFolders,
  filterForm,
  formActions,
  formConditions,
  joinPeople,
  splitPeople,
} from "./filters";

const folder = (id: number, name: string, role: Folder["role"] = null) => ({ id, name, role }) as Folder;
const folders = [folder(1, "INBOX", "inbox"), folder(4, "Archive", "archive"), folder(5, "Junk", "junk"), folder(6, "Trash", "trash"), folder(9, "Finance/2026")];
const label = (c: string) => c.toUpperCase();

describe("splitPeople", () => {
  it("splits at commas and semicolons, and drops what is empty", () => {
    expect(splitPeople(" ana@x.test, @shop.test ;City Bank,, ")).toEqual(["ana@x.test", "@shop.test", "City Bank"]);
    expect(splitPeople(" , ")).toEqual([]);
  });

  it("reads a sender copied from a message as the address", () => {
    expect(splitPeople('"Stone, Bob" <bob@x.test>, Ana <ana@x.test>')).toEqual(["bob@x.test", "ana@x.test"]);
  });

  it("keeps a quoted name whole, and gives it back the same", () => {
    expect(splitPeople('"Stone, Bob", ana@x.test')).toEqual(["Stone, Bob", "ana@x.test"]);
    const people = ["Stone, Bob", "ana@x.test", "@shop.test"];
    expect(splitPeople(joinPeople(people))).toEqual(people);
  });
});

describe("the dialog's form", () => {
  it("has no filter to save until something is typed and picked", () => {
    expect(formConditions(EMPTY_FILTER)).toBeNull();
    expect(formConditions({ ...EMPTY_FILTER, from: " , ", subject: "  " })).toBeNull();
    expect(formActions(EMPTY_FILTER)).toBeNull();
  });

  it("turns into a filter and back", () => {
    const rule = {
      conditions: { from: ["ana@x.test", "@shop.test"], to: ["me@x.test"], subject: "invoice", words: "due OR late", has_attachment: true },
      actions: { folder_id: 9, category: "updates" as const, mark_read: true, star: true },
    };
    const form = filterForm(rule);
    expect(form).toMatchObject({ from: "ana@x.test, @shop.test", folder: "9", category: "updates" });
    expect(formConditions(form)).toEqual(rule.conditions);
    expect(formActions(form)).toEqual(rule.actions);
    expect(filterForm({ conditions: {}, actions: {} })).toEqual(EMPTY_FILTER);
  });
});

describe("a filter in words", () => {
  it("says what it looks for and does", () => {
    expect(describeConditions({ from: ["ana@x.test", "@shop.test"], subject: "invoice", has_attachment: true })).toEqual([
      "From ana@x.test or @shop.test",
      "Subject has invoice",
      "Has an attachment",
    ]);
    expect(describeActions({ folder_id: 9, category: "updates", mark_read: true }, folders, label)).toEqual([
      "Move to Finance/2026",
      "Categorize as UPDATES",
      "Mark as read",
    ]);
  });

  it("tells a deleted folder from none", () => {
    expect(filterFolder({ star: true }, folders)).toBeNull();
    expect(filterFolder({ folder_id: 99 }, folders)).toBeUndefined();
    expect(describeActions({ folder_id: 99, star: true }, folders, label)).toEqual(["Star"]);
  });

  it("offers Archive, Trash and labels to move to", () => {
    expect(filterFolders(folders).map((f) => f.id)).toEqual([4, 6, 9]);
  });
});
