// Marks what a search found, in yellow as Gmail does: in the rows of the
// results, and in a message opened from them.
//
// The words match as the server's search matches them (buildFtsQuery in
// packages/core/src/mailbox/search-query.ts): each word matches the start of a word,
// ignoring case and accents, and a quoted phrase matches its words in order.
// `from:`, `to:`, `cc:`, `subject:` and `body:` mark only their part of a
// message; the terms that narrow a search (narrowsSearch in
// packages/api/src/search.ts), such as `in:inbox`, mark nothing.

import { narrowsSearch, searchTerms, type SearchTerm } from "@flaremail/api";
import { createContext, useContext, useMemo, type ReactNode } from "react";

/** The parts of a message a search looks in. */
export type Part = "sender" | "recipients" | "subject" | "body";

/** For each part, what to mark in it, if anything. */
type Highlighter = Partial<Record<Part, RegExp>>;

const PARTS: Part[] = ["sender", "recipients", "subject", "body"];
const FIELDS = new Map<string, Part>([
  ["from", "sender"],
  ["to", "recipients"],
  ["cc", "recipients"],
  ["subject", "subject"],
  ["body", "body"],
]);
// What the server's search counts as part of a word; anything else separates words.
const WORD = "[\\p{L}\\p{N}_]";
const BETWEEN = "[^\\p{L}\\p{N}_]+";

/** Lower case without accents, as the search index compares words. */
export const fold = (s: string) => s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** What a word or phrase marks: a word the whole word it starts, a phrase its words in order. */
function patternsOf(text: string, phrase: boolean): string[] {
  const words = fold(text)
    .split(new RegExp(BETWEEN, "u"))
    .filter(Boolean)
    .map(escape);
  if (words.length === 0) return [];
  return phrase ? [`(?<!${WORD})${words.join(BETWEEN)}(?!${WORD})`] : words.map((w) => `(?<!${WORD})${w}${WORD}*`);
}

/**
 * One term of a query, `word`, `"a phrase"` or `field:word`: the parts it looks in, and
 * what it marks there. Null when it marks nothing, as a term that narrows the search, or
 * the `OR` between two terms.
 */
function marksOf(term: SearchTerm): { parts: Part[]; patterns: string[] } | null {
  if (narrowsSearch(term) || term.raw === "OR") return null;
  const { op, value, phrase } = term;
  const part = op ? FIELDS.get(op) : undefined;
  // A field the search does not know is searched for as text, in every part.
  const text = op && !part ? `${op}:${value}` : value;
  const patterns = patternsOf(text, phrase);
  return patterns.length ? { parts: part ? [part] : PARTS, patterns } : null;
}

/** What a search query marks in each part of a message, or null when it marks nothing. */
export function highlighter(q: string | undefined): Highlighter | null {
  if (!q?.trim()) return null;
  const byPart: Record<Part, string[]> = { sender: [], recipients: [], subject: [], body: [] };
  for (const term of searchTerms(q)) {
    const marks = marksOf(term);
    if (marks) for (const p of marks.parts) byPart[p].push(...marks.patterns);
  }
  const out: Highlighter = {};
  for (const p of PARTS) if (byPart[p].length) out[p] = new RegExp(byPart[p].join("|"), "gu");
  return Object.keys(out).length ? out : null;
}

/** Where `re` matches in `text`, as [start, end) offsets in `text`, comparing as `fold` does. */
export function findMatches(text: string, re: RegExp): [number, number][] {
  // The folded text, with where each of its UTF-16 units came from in `text`. The units,
  // not the characters, as match indexes count them: an emoji is two.
  let folded = "";
  const starts: number[] = [];
  const ends: number[] = [];
  let i = 0;
  for (const ch of text) {
    const f = fold(ch);
    if (f) {
      folded += f;
      for (let unit = 0; unit < f.length; unit++) {
        starts.push(i);
        ends.push(i + ch.length);
      }
    } else if (ends.length) {
      // An accent on its own belongs to the letter before it.
      ends[ends.length - 1] = i + ch.length;
    }
    i += ch.length;
  }
  const out: [number, number][] = [];
  for (const m of folded.matchAll(re)) {
    if (!m[0]) continue;
    const start = starts[m.index]!;
    const end = ends[m.index + m[0].length - 1]!;
    const last = out.at(-1);
    // Marks with only punctuation between them, as in an address, read as one.
    if (last && /^[^\p{L}\p{N}_\s]{1,2}$/u.test(text.slice(last[1], start))) last[1] = end;
    else out.push([start, end]);
  }
  return out;
}

const HighlightContext = createContext<Highlighter | null>(null);

/** Marks what the search `q` found in the parts of messages shown inside. */
export function HighlightSearch({ q, children }: { q: string | undefined; children: ReactNode }) {
  const value = useMemo(() => highlighter(q), [q]);
  return <HighlightContext.Provider value={value}>{children}</HighlightContext.Provider>;
}

/** The current search's pattern for one part of a message, if it marks anything there. */
export function useHighlight(part: Part): RegExp | undefined {
  return useContext(HighlightContext)?.[part];
}

/** A piece of text: one `findMatches` found, which is marked, or the text around them. */
interface Piece {
  text: string;
  start: number;
  marked: boolean;
}

/** `text` cut at the [start, end) ranges `findMatches` gives, in order. */
function piecesOf(text: string, ranges: [number, number][]): Piece[] {
  const out: Piece[] = [];
  let at = 0;
  for (const [start, end] of ranges) {
    if (start > at) out.push({ text: text.slice(at, start), start: at, marked: false });
    out.push({ text: text.slice(start, end), start, marked: true });
    at = end;
  }
  if (at < text.length) out.push({ text: text.slice(at), start: at, marked: false });
  return out;
}

/** Text from one part of a message, with what the current search found in it marked. */
export function Marked({ text, part }: { text: string; part: Part }) {
  const re = useHighlight(part);
  const ranges = useMemo(() => (re && text ? findMatches(text, re) : []), [text, re]);
  if (ranges.length === 0) return <>{text}</>;
  return (
    <>
      {piecesOf(text, ranges).map((p) =>
        p.marked ? (
          <mark key={p.start} className="search-hit">
            {p.text}
          </mark>
        ) : (
          p.text
        ),
      )}
    </>
  );
}

/** The text nodes in a document's body that show as text: not those of <style>, <title> and the like. */
function shownTextNodes(doc: Document): Text[] {
  const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT, {
    acceptNode: (node) =>
      node.parentElement?.closest("style, title, textarea, noscript") ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT,
  });
  const nodes: Text[] = [];
  for (let n = walker.nextNode(); n; n = walker.nextNode()) nodes.push(n as Text);
  return nodes;
}

/** A search hit, as markHtml marks it. */
function markElement(doc: Document, text: string): HTMLElement {
  const mark = doc.createElement("mark");
  mark.className = "search-hit";
  mark.textContent = text;
  return mark;
}

/** `text` as a fragment, cut at `ranges`, with the pieces they cover marked. */
function markedFragment(doc: Document, text: string, ranges: [number, number][]): DocumentFragment {
  const parts = doc.createDocumentFragment();
  for (const p of piecesOf(text, ranges)) parts.append(p.marked ? markElement(doc, p.text) : p.text);
  return parts;
}

/** Marks what `re` finds in the text of sanitized HTML. The marks are <mark class="search-hit">. */
export function markHtml(html: string, re: RegExp): string {
  const doc = new DOMParser().parseFromString(`<body>${html}</body>`, "text/html");
  let marked = false;
  for (const node of shownTextNodes(doc)) {
    const ranges = findMatches(node.data, re);
    if (ranges.length === 0) continue;
    marked = true;
    node.replaceWith(markedFragment(doc, node.data, ranges));
  }
  return marked ? doc.body.innerHTML : html;
}
