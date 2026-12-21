// HTML for messages the user writes: what the editor may hold, the quoted
// original in a reply or forward, and the plain-text version sent beside the HTML.

import DOMPurify from "dompurify";
import type { MessageDetail } from "@flaremail/api";
import { formatAddress, formatAddressList, fullDate } from "./format";

export function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

/** Plain text as HTML, keeping its line breaks. */
export function textToHtml(text: string): string {
  return escapeHtml(text.replace(/\r\n/g, "\n")).replace(/\n/g, "<br>");
}

// The editor keeps the formatting its toolbar makes, and the same from a paste.
const EDITOR_TAGS = ["img", "a", "b", "strong", "i", "em", "u", "s", "strike", "del", "br", "p", "div", "span", "ul", "ol", "li", "blockquote", "h1", "h2", "h3", "pre", "code"];
// Keep inline typography produced by the formatting controls.
const EDITOR_STYLES = ["font-weight", "font-style", "text-decoration-line", "text-decoration", "text-align", "font-family", "font-size", "color", "margin-left"];

const editorPurify = DOMPurify();
editorPurify.addHook("afterSanitizeAttributes", (node) => {
  if (node.nodeType !== 1) return;
  const el = node as HTMLElement;
  if (el.tagName === "IMG" && !/^cid:[^\s<>"]+$/i.test(el.getAttribute("src") ?? "")) {
    el.remove();
    return;
  }
  if (!el.hasAttribute("style")) return;
  const kept = EDITOR_STYLES.map((p) => [p, el.style.getPropertyValue(p)] as const).filter(([, v]) => v);
  if (kept.length) el.setAttribute("style", kept.map(([p, v]) => `${p}:${v}`).join(";"));
  else el.removeAttribute("style");
});

/** What the editor may contain, from a paste, a reopened draft or its own content before sending. */
export function sanitizeEditorHtml(html: string): string {
  return editorPurify.sanitize(html, {
    ALLOWED_TAGS: EDITOR_TAGS,
    ALLOWED_ATTR: ["href", "style", "dir", "src", "alt"],
    ALLOWED_URI_REGEXP: /^(?:https?:|mailto:|cid:)/i,
  });
}

const quotePurify = DOMPurify();

/**
 * The original message's HTML, made safe to send on. Keeps its layout (tables
 * and inline styles) but not its `<style>` blocks, which would restyle the reply.
 * `cid:` images are dropped unless their attachments go along (a forward).
 */
export function sanitizeQuotedHtml(html: string, keepCidImages: boolean): string {
  const clean = quotePurify.sanitize(html, {
    FORBID_TAGS: ["style", "form", "input", "button", "select", "textarea", "iframe", "object", "embed", "link", "meta", "base", "title", "svg", "math"],
    FORBID_ATTR: ["id"],
  });
  if (keepCidImages) return clean;
  const doc = new DOMParser().parseFromString(clean, "text/html");
  for (const img of doc.querySelectorAll('img[src^="cid:" i]')) img.remove();
  return doc.body.innerHTML;
}

function originalHtml(m: MessageDetail, keepCidImages: boolean): string {
  if (m.html) return sanitizeQuotedHtml(m.html, keepCidImages);
  return textToHtml(m.text ?? "");
}

// `gmail_quote` is the class most mail apps look for to fold quoted text away.
const QUOTE_STYLE = "margin:0 0 0 .8ex;border-left:1px solid #ccc;padding-left:1ex";

export function replyQuote(m: MessageDetail): string {
  const who = m.from ? escapeHtml(formatAddress(m.from)) : "someone";
  const when = escapeHtml(fullDate(m.date ?? m.received_at));
  return (
    `<div class="gmail_quote"><div dir="auto" class="gmail_attr">On ${when}, ${who} wrote:<br></div>` +
    `<blockquote class="gmail_quote" style="${QUOTE_STYLE}">${originalHtml(m, false)}</blockquote></div>`
  );
}

export function forwardQuote(m: MessageDetail): string {
  const from = m.from ? `${m.from.name ? `<strong>${escapeHtml(m.from.name)}</strong> ` : ""}&lt;${escapeHtml(m.from.address)}&gt;` : "";
  const lines = [
    "---------- Forwarded message ---------",
    `From: ${from}`,
    `Date: ${escapeHtml(fullDate(m.date ?? m.received_at))}`,
    `Subject: ${escapeHtml(m.subject)}`,
    `To: ${escapeHtml(formatAddressList(m.to))}`,
    ...(m.cc.length ? [`Cc: ${escapeHtml(formatAddressList(m.cc))}`] : []),
  ];
  return `<div class="gmail_quote"><div dir="auto" class="gmail_attr">${lines.join("<br>")}<br></div><br><br>${originalHtml(m, true)}</div>`;
}

const BODY_CLASS = "flaremail_body";
const BODY_FONT = "font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";

/** The message as sent: the editor's content, then the quoted original, as HTML and as plain text. */
export function composeBodies(editorHtml: string, quote: string | null): { html: string; text: string } {
  const doc = new DOMParser().parseFromString(sanitizeEditorHtml(editorHtml), "text/html");
  // Quote blocks the user made, styled the way the quoted original is.
  for (const bq of doc.querySelectorAll("blockquote")) bq.setAttribute("style", QUOTE_STYLE);
  const body = `<div dir="auto" class="${BODY_CLASS}" style="${BODY_FONT}">${doc.body.innerHTML}</div>`;
  const html = quote ? `${body}<br>${quote}` : body;
  return { html, text: htmlToPlain(html) };
}

/** Splits a saved draft back into the editor's content and the quoted original. */
export function splitDraft(m: MessageDetail): { html: string; quote: string | null } {
  if (!m.html) return { html: textToHtml(m.text ?? ""), quote: null };
  const doc = new DOMParser().parseFromString(m.html, "text/html");
  const quoteEl = [...doc.body.children].filter((el) => el.classList.contains("gmail_quote")).at(-1);
  let quote: string | null = null;
  if (quoteEl) {
    // A reply keeps no cid: images, so keeping them here only keeps a forward's.
    quote = sanitizeQuotedHtml(quoteEl.outerHTML, true);
    let prev = quoteEl.previousSibling;
    while (prev && (prev.nodeName === "BR" || (prev.nodeType === 3 && !prev.textContent?.trim()))) {
      const before = prev.previousSibling;
      prev.remove();
      prev = before;
    }
    quoteEl.remove();
  }
  const only = doc.body.children.length === 1 ? doc.body.firstElementChild : null;
  const content = only?.classList.contains(BODY_CLASS) ? only.innerHTML : doc.body.innerHTML;
  return { html: sanitizeEditorHtml(content), quote };
}

// --- HTML to plain text ---------------------------------------------------

const BLOCKS = new Set([
  "ADDRESS", "ARTICLE", "ASIDE", "CENTER", "DD", "DIV", "DL", "DT", "FIGURE", "FOOTER", "FORM", "HEADER",
  "MAIN", "NAV", "OL", "SECTION", "TABLE", "TBODY", "TFOOT", "THEAD", "TR", "UL",
]);
const SPACED_BLOCKS = new Set(["P", "H1", "H2", "H3", "H4", "H5", "H6", "HR"]);
const SKIPPED = new Set(["SCRIPT", "STYLE", "HEAD", "TITLE", "TEMPLATE", "IMG"]);

class TextOut {
  s = "";
  text(t: string) {
    if (!this.s || this.s.endsWith("\n")) t = t.replace(/^ +/, "");
    this.s += t;
  }
  raw(t: string) {
    this.s += t;
  }
  lineStart() {
    if (this.s && !this.s.endsWith("\n")) this.s += "\n";
  }
  blankLine() {
    if (!this.s) return;
    this.lineStart();
    if (!this.s.endsWith("\n\n")) this.s += "\n";
  }
}

function renderChildren(el: Element): string {
  const out = new TextOut();
  for (const child of el.childNodes) renderNode(child, out);
  return out.s;
}

/** Preformatted text as it is, on lines of its own. */
function renderPre(el: Element, out: TextOut): void {
  out.lineStart();
  out.raw(el.textContent ?? "");
  out.lineStart();
}

/** A link's text, then its address in angle brackets when the text does not already say it. */
function renderLink(el: Element, out: TextOut): void {
  const inner = renderChildren(el);
  const href = el.getAttribute("href") ?? "";
  out.text(inner);
  const plainHref = href.replace(/^mailto:/i, "");
  if (/^(https?|mailto):/i.test(href) && inner.trim() && inner.trim() !== plainHref && inner.trim() !== href) out.text(` <${href}>`);
}

/** A quote, with ">" before each of its lines, as mail apps quote. */
function renderQuote(el: Element, out: TextOut): void {
  const inner = tidy(renderChildren(el));
  out.lineStart();
  out.raw(inner.split("\n").map((l) => (l.startsWith(">") ? `>${l}` : l ? `> ${l}` : ">")).join("\n"));
  out.lineStart();
}

/** A list item after its number in an <ol>, or a dash, with its other lines indented under its first. */
function renderListItem(el: Element, out: TextOut): void {
  const parent = el.parentElement;
  const marker = parent?.tagName === "OL" ? `${[...parent.children].filter((c) => c.tagName === "LI").indexOf(el) + 1}. ` : "- ";
  const lines = tidy(renderChildren(el)).split("\n");
  out.lineStart();
  out.raw(lines.map((l, i) => (i === 0 ? marker + l : " ".repeat(marker.length) + l)).join("\n"));
  out.lineStart();
}

/** A table cell, with a space after it so the next one's text does not run into it. */
function renderCell(el: Element, out: TextOut): void {
  for (const child of el.childNodes) renderNode(child, out);
  if (!out.s.endsWith("\n") && !out.s.endsWith(" ")) out.raw(" ");
}

/** Before and after an element: a blank line for a paragraph or heading, a line break for another block. */
function breakAround(tag: string, out: TextOut): void {
  if (SPACED_BLOCKS.has(tag)) out.blankLine();
  else if (BLOCKS.has(tag)) out.lineStart();
}

/** Any other element: its content, set apart from the text around it if it is a block. */
function renderElement(el: Element, out: TextOut): void {
  breakAround(el.tagName, out);
  for (const child of el.childNodes) renderNode(child, out);
  breakAround(el.tagName, out);
}

/** The elements written in a way of their own. */
const RENDERERS = new Map<string, (el: Element, out: TextOut) => void>([
  ["BR", (_, out) => out.raw("\n")],
  ["PRE", renderPre],
  ["A", renderLink],
  ["BLOCKQUOTE", renderQuote],
  ["LI", renderListItem],
  ["TD", renderCell],
  ["TH", renderCell],
]);

function renderNode(node: Node, out: TextOut): void {
  if (node.nodeType === 3) {
    out.text((node.textContent ?? "").replace(/\s+/g, " "));
    return;
  }
  if (node.nodeType !== 1) return;
  const el = node as Element;
  if (SKIPPED.has(el.tagName)) return;
  (RENDERERS.get(el.tagName) ?? renderElement)(el, out);
}

function tidy(s: string): string {
  return s
    .split("\n")
    .map((l) => l.replace(/[ \t]+$/, ""))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Whether a UTF-16 code unit is whitespace, as `\s` in a regular expression. */
function isSpace(c: number): boolean {
  return (c >= 9 && c <= 13) || c === 32 || c === 0xa0 || c === 0x1680 || (c >= 0x2000 && c <= 0x200a) || c === 0x2028 || c === 0x2029 || c === 0x202f || c === 0x205f || c === 0x3000 || c === 0xfeff;
}

/** A block whose content is not text, and what ends it; `end` is null once none is left to find. */
interface SkippedBlock {
  name: string;
  end: RegExp | null;
}

/** Where the `<style>` or `<script>` block that opens at `i` ends, or -1 when none opens there or it is not closed. */
function blockEnd(html: string, i: number, blocks: SkippedBlock[]): number {
  for (const b of blocks) {
    const at = i + 1 + b.name.length;
    if (!b.end || html.slice(i + 1, at).toLowerCase() !== b.name || /\w/.test(html[at] ?? "")) continue;
    b.end.lastIndex = at;
    if (b.end.exec(html)) return b.end.lastIndex;
    // None closes later either, so later ones are not looked for.
    b.end = null;
  }
  return -1;
}

/**
 * About how many characters of text a message's HTML has: without tags, `<style>` and
 * `<script>` blocks, with each run of whitespace as one space. One pass over the HTML, which
 * the sender writes: regular expressions that backtrack over unclosed tags took a minute on
 * 400 kB of them.
 */
export function htmlTextLength(html: string): number {
  const blocks: SkippedBlock[] = [
    { name: "style", end: /<\/style>/gi },
    { name: "script", end: /<\/script>/gi },
  ];
  // A tag is "<", at least one character, and the next ">"; after the last ">" there is none.
  const lastClose = html.lastIndexOf(">");
  let n = 0;
  let space = false;
  for (let i = 0; i < html.length; i++) {
    if (html.charCodeAt(i) === 60 /* < */ && i + 1 < lastClose) {
      const end = blockEnd(html, i, blocks);
      const close = end >= 0 ? end - 1 : html.indexOf(">", i + 1);
      if (close > i + 1) {
        i = close;
        continue;
      }
    }
    const s = isSpace(html.charCodeAt(i));
    if (!s || !space) n++;
    space = s;
  }
  return n;
}

/** The plain-text version of a message's HTML: lists, links and quotes as mail apps write them. */
export function htmlToPlain(html: string): string {
  const doc = new DOMParser().parseFromString(html, "text/html");
  return tidy(renderChildren(doc.body));
}
