import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { HighlightSearch, Marked, findMatches, highlighter, type Part } from "./highlight";

const marks = (text: string, q: string) => findMatches(text, highlighter(q)!.body!).map(([start, end]) => text.slice(start, end));

describe("findMatches", () => {
  it("marks the word after an emoji, which is two UTF-16 units", () => {
    const text = "🎉 Your order shipped";
    expect(findMatches(text, highlighter("order")!.body!)).toEqual([[text.indexOf("order"), text.indexOf("order") + 5]]);
  });

  it("marks a word that ends the text after several emoji", () => {
    const text = "🎉🎉 shipped";
    expect(findMatches(text, highlighter("shipped")!.body!)).toEqual([[5, 12]]);
  });

  it("marks emoji-heavy text at the right places for each match", () => {
    expect(marks("📦 order 1 · 🚚 order 2", "order")).toEqual(["order", "order"]);
  });

  it("ignores accents, on a precomposed or a separate accent", () => {
    expect(marks("Café crème", "creme")).toEqual(["crème"]);
    expect(marks("Café au lait", "cafe")).toEqual(["Café"]);
  });

  it("marks the whole word a search word starts", () => {
    expect(marks("Shipping update", "ship")).toEqual(["Shipping"]);
  });
});

describe("highlighter", () => {
  const sources = (q: string) => {
    const h = highlighter(q);
    return h && Object.fromEntries(Object.entries(h).map(([part, re]) => [part, re.source]));
  };

  it("marks nothing for an empty query, or one that only narrows", () => {
    expect(highlighter(undefined)).toBeNull();
    expect(highlighter("   ")).toBeNull();
    expect(highlighter("in:inbox label:Bills is:unread category:social")).toBeNull();
    expect(highlighter(`"" -- ...`)).toBeNull();
    expect(highlighter("has:attachment after:2026/01/01 before:2026-02-01 newer:2026/1/1 older:1767225600 newer_than:7d OLDER_THAN:1Y")).toBeNull();
  });

  it("marks an operator's words when the search reads them as words", () => {
    expect(marks("a drive has room", "has:drive")).toEqual(["drive", "has"]);
    expect(marks("soon", "older_than:soon")).toEqual(["soon"]);
    expect(marks("is important", "is:important")).toEqual(["is", "important"]);
  });

  it("marks either side of OR, and not the OR", () => {
    expect(marks("order an invoice or a bill", "invoice OR bill")).toEqual(["invoice", "bill"]);
    expect(marks("this or that", "or")).toEqual(["or"]);
  });

  it("marks a field's words only in its part", () => {
    const h = highlighter("from:Mike to:ann cc:bob subject:Quote body:pipe")!;
    expect(Object.keys(h)).toEqual(["sender", "recipients", "subject", "body"]);
    expect(findMatches("Mike Rossi", h.sender!)).toEqual([[0, 4]]);
    expect(findMatches("ann and bob", h.recipients!).length).toBe(2);
    expect(highlighter("FROM:mike")!.body).toBeUndefined();
    expect(highlighter("subject:quote")!.sender).toBeUndefined();
  });

  it("marks a phrase's words in order, and only whole words", () => {
    expect(marks("The plumber quote, plumber's quote", `"plumber quote"`)).toEqual(["plumber quote"]);
    expect(marks("plumbers quote", `"plumber quote"`)).toEqual([]);
    expect(marks("Re: the subject line", `subject:"subject line"`)).toEqual([]);
    expect(findMatches("Re: the subject line", highlighter(`subject:"subject line"`)!.subject!)).toEqual([[8, 20]]);
  });

  it("searches for a field it does not know as text, everywhere", () => {
    expect(sources("size:big")).toEqual({
      sender: expect.stringContaining("size"),
      recipients: expect.stringContaining("size"),
      subject: expect.stringContaining("big"),
      body: expect.stringContaining("big"),
    });
    expect(marks("Sort by size:big", "size:big")).toEqual(["size:big"]);
  });

  it("escapes what a regular expression would read", () => {
    expect(marks("costs $1.50 (each)", "$1.50")).toEqual(["1.50"]);
    expect(marks("a+b", "a+b")).toEqual(["a+b"]);
  });
});

describe("Marked", () => {
  const render = (q: string | undefined, text: string, part: Part = "body") =>
    renderToStaticMarkup(createElement(HighlightSearch, { q } as Parameters<typeof HighlightSearch>[0], createElement(Marked, { text, part })));

  it("marks what the search found, with the text around it", () => {
    expect(render("order", "Your order shipped, order 2")).toBe(
      'Your <mark class="search-hit">order</mark> shipped, <mark class="search-hit">order</mark> 2',
    );
    expect(render("order", "order")).toBe('<mark class="search-hit">order</mark>');
  });

  it("shows the text as it is when nothing in it is marked", () => {
    expect(render("invoice", "Your order shipped")).toBe("Your order shipped");
    expect(render("subject:order", "Your order shipped")).toBe("Your order shipped");
    expect(render(undefined, "Your <order>")).toBe("Your &lt;order&gt;");
    expect(render("order", "")).toBe("");
  });
});
