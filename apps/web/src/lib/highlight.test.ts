import { describe, expect, it } from "vitest";
import { findMatches, highlighter } from "./highlight";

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
