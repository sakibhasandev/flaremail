import { describe, expect, it } from "vitest";
import type { Contact } from "@flaremail/api";
import { insertRecipient, recipientAt, recipientQuery, suggestRecipients } from "./recipients";

const contact = (address: string, name: string | null = null): Contact => ({ address, name, sent_count: 1, received_count: 0, last_at: 0 });

describe("recipientAt", () => {
  it("finds the recipient being typed at the end", () => {
    const value = "bob@x.test, sa";
    expect(recipientAt(value, value.length)).toEqual({ start: 11, end: 14, text: " sa" });
  });

  it("finds the one the caret is in, between others", () => {
    const value = "bob@x.test, sa, carol@x.test";
    expect(recipientAt(value, 14).text).toBe(" sa");
  });

  it("skips separators inside quotes and angle brackets", () => {
    const value = '"Stone, Bob" <bob@x.test>; ca';
    expect(recipientAt(value, value.length).text).toBe(" ca");
    expect(recipientAt(value, 3).text).toBe('"Stone, Bob" <bob@x.test>');
  });

  it("honours backslash escapes inside quotes", () => {
    const value = '"John \\"JD, Jr\\" Doe" <john@x.test>, ca';
    expect(recipientAt(value, value.length).text).toBe(" ca");
    expect(recipientAt(value, 14).text).toBe('"John \\"JD, Jr\\" Doe" <john@x.test>');
  });

  it("is empty right after a separator", () => {
    expect(recipientQuery(recipientAt("bob@x.test,", 11))).toBe("");
  });

  it("asks nothing about a recipient already written out", () => {
    expect(recipientQuery(recipientAt("Bob <bob@x.test>", 16))).toBe("");
  });
});

describe("suggestRecipients", () => {
  const best = [contact("sakib@x.test", "Sakib Hasan"), contact("sara@y.test", "Sara"), contact("bob@x.test", "Bob")];

  it("keeps the order given and leaves out who the field already has", () => {
    const value = "Sara <SARA@y.test>, sa";
    const span = recipientAt(value, value.length);
    expect(suggestRecipients(recipientQuery(span), best, [], value, span, 8).map((c) => c.address)).toEqual(["sakib@x.test"]);
  });

  it("adds the server's matches after the best ones, once each, up to the limit", () => {
    const value = "s";
    const span = recipientAt(value, 1);
    const more = [contact("sakib@x.test", "Sakib Hasan"), contact("sam@z.test"), contact("sue@z.test")];
    expect(suggestRecipients("s", best, more, value, span, 3).map((c) => c.address)).toEqual(["sakib@x.test", "sara@y.test", "sam@z.test"]);
  });

  it("suggests nothing for nothing typed", () => {
    expect(suggestRecipients("", best, [], "", recipientAt("", 0), 8)).toEqual([]);
  });
});

describe("insertRecipient", () => {
  it("replaces what was typed and leaves room for the next", () => {
    const value = "bob@x.test,sa";
    const out = insertRecipient(value, recipientAt(value, value.length), { name: "Sakib Hasan", address: "sakib@x.test" });
    expect(out).toEqual({ value: "bob@x.test, Sakib Hasan <sakib@x.test>, ", caret: out.value.length });
  });

  it("quotes a name that needs it", () => {
    const out = insertRecipient("st", recipientAt("st", 2), { name: "Stone, Bob", address: "bob@x.test" });
    expect(out.value).toBe('"Stone, Bob" <bob@x.test>, ');
  });

  it("keeps the recipients after it, with the caret after the pick", () => {
    const value = "sa, carol@x.test";
    const out = insertRecipient(value, recipientAt(value, 2), { name: null, address: "sakib@x.test" });
    expect(out).toEqual({ value: "sakib@x.test, carol@x.test", caret: 12 });
  });
});
