// Makes a message's HTML safe to show, with DOMPurify, and counts what it hides. MessageBody.tsx
// says how the result is shown.

import DOMPurify from "dompurify";
import { cleanCss, remoteViaWorker, urlKind } from "../lib/messageUrls";

export interface Sanitized {
  html: string;
  blocked: number;
  /** A quoted earlier message at the end was left out (see `foldQuote`). */
  folded: boolean;
}

/**
 * The quoted earlier message at the end of a reply, as Gmail, Apple Mail,
 * Thunderbird and flaremail mark it. Not a forward, which is the message itself,
 * and only after something the sender wrote.
 */
function trailingQuote(body: HTMLElement): Element | null {
  for (const el of body.querySelectorAll(".gmail_quote, blockquote[type=cite]")) {
    if (/^\s*-+\s*Forwarded message/i.test(el.textContent ?? "")) return null;
    const before = body.ownerDocument.createRange();
    before.setStart(body, 0);
    before.setEndBefore(el);
    const after = body.ownerDocument.createRange();
    after.setStartAfter(el);
    after.setEnd(body, body.childNodes.length);
    if (!before.toString().trim()) return null;
    if (!after.toString().trim()) return el;
  }
  return null;
}

/** Leaves out a reply's trailing quote, with the attribution line just before it. */
function foldQuote(html: string): { html: string; folded: boolean } {
  const doc = new DOMParser().parseFromString(html, "text/html");
  const quote = trailingQuote(doc.body);
  if (!quote) return { html, folded: false };
  // The parser moves <style> blocks that open the HTML, as sanitizing leaves them, into
  // <head>; they go back in front. Left in <body>, their CSS would count as written text.
  const headStyles = [...doc.head.querySelectorAll("style")].map((s) => s.outerHTML).join("");
  const prev = quote.previousElementSibling;
  if (prev?.classList.contains("moz-cite-prefix")) prev.remove();
  // Line breaks that only separated the reply from the quote.
  let gap = quote.previousSibling;
  while (gap && (gap.nodeName === "BR" || (gap.nodeType === 3 && !gap.textContent?.trim()))) {
    const before = gap.previousSibling;
    gap.remove();
    gap = before;
  }
  quote.remove();
  return { html: headStyles + doc.body.innerHTML, folded: true };
}

interface SanitizeOptions {
  /**
   * Where remote images load through the Worker once the reader allows them, such as
   * `/v1/mailboxes/mb1/remote` (see lib/messageUrls.ts); null while they are hidden.
   */
  remotePath: string | null;
  noImages?: boolean;
  cidUrl: (cid: string) => string | null;
  foldQuote?: boolean;
}

/** Attributes that load what their URL names into the message. */
const URL_ATTRIBUTES = ["src", "background", "poster"];

/** Links open outside the frame. `target` is kept on nothing else. */
function openOutside(el: Element) {
  if (el.tagName === "A" || el.tagName === "AREA") {
    el.setAttribute("target", "_blank");
    el.setAttribute("rel", "noopener noreferrer");
  }
}

/**
 * Keeps, points elsewhere or removes one URL attribute, and says whether removing it hid an image:
 * `cid:` URLs load the message's own attachment, URLs on this site are removed, and remote ones are
 * removed until the reader allows them, and then load through the Worker. With `noImages`, every
 * one is removed.
 */
function checkUrl(el: Element, attr: string, opts: SanitizeOptions, page: string): boolean {
  const value = el.getAttribute(attr);
  if (!value) return false;
  const kind = urlKind(value, page);
  if (opts.noImages) {
    // Not even ones in the message itself or written into it as data.
    el.removeAttribute(attr);
    return true;
  }
  if (kind === "cid") {
    const url = opts.cidUrl(value.trim().slice(4));
    if (url) el.setAttribute(attr, url);
    else el.removeAttribute(attr);
    return false;
  }
  if (kind === "local") {
    el.removeAttribute(attr);
    return false;
  }
  if (kind === "remote") {
    if (opts.remotePath === null) {
      el.removeAttribute(attr);
      return true;
    }
    el.setAttribute(attr, remoteViaWorker(value, page, opts.remotePath));
  }
  return false;
}

/**
 * Where CSS loads the message's own attachments from, as `checkUrl` has an attribute load them.
 * With `noImages` they stay `cid:`, which loads nothing.
 */
const cssCidUrl = (opts: SanitizeOptions) => (opts.noImages ? undefined : opts.cidUrl);

/** Cleans an element's style attribute, and says whether it refers to anything remote. */
function cleanStyleAttribute(el: Element, page: string, opts: SanitizeOptions): boolean {
  const style = el.getAttribute("style");
  if (!style) return false;
  const clean = cleanCss(style, page, opts.remotePath ?? undefined, cssCidUrl(opts));
  if (clean.css !== style) el.setAttribute("style", clean.css);
  return clean.remote;
}

/** Cleans a <style> block, and says whether it refers to anything remote. */
function cleanStyleBlock(el: Element, page: string, opts: SanitizeOptions): boolean {
  if (el.tagName !== "STYLE" || !el.textContent) return false;
  const clean = cleanCss(el.textContent, page, opts.remotePath ?? undefined, cssCidUrl(opts));
  if (clean.css !== el.textContent) el.textContent = clean.css;
  return clean.remote;
}

/**
 * srcset can name remote images too; drops it rather than parse it, leaving src, and says
 * whether that hid images the reader has not allowed.
 */
function dropSrcset(el: Element, opts: SanitizeOptions): boolean {
  if (!el.hasAttribute("srcset")) return false;
  el.removeAttribute("srcset");
  return opts.remotePath === null || Boolean(opts.noImages);
}

/**
 * Sanitizes a body in steps, pausing (`yield`) after each part that parses the whole of it,
 * so a large body can be prepared a step at a time (see `prepareLater`).
 */
export function* sanitizeSteps(html: string, opts: SanitizeOptions): Generator<void, Sanitized> {
  let blocked = 0;
  let remoteCss = false;
  // A srcdoc frame reads relative URLs against the page that holds it.
  const page = document.baseURI;
  const purify = DOMPurify();
  purify.addHook("afterSanitizeAttributes", (node) => {
    const el = node as Element;
    openOutside(el);
    for (const attr of URL_ATTRIBUTES) if (checkUrl(el, attr, opts, page)) blocked++;
    // <style> blocks and style attributes are kept, because mail layouts depend on them,
    // without what they would load from this site. The frame's CSP stops their remote
    // url()s until the reader allows them; then they load through the Worker.
    if (cleanStyleAttribute(el, page, opts)) remoteCss = true;
    if (cleanStyleBlock(el, page, opts)) remoteCss = true;
    if (dropSrcset(el, opts)) blocked++;
  });
  // Mail often keeps its <style> in <head>, which sanitizing the body alone would drop.
  const parsed = new DOMParser().parseFromString(html, "text/html");
  const headStyles = [...parsed.head.querySelectorAll("style")].map((s) => s.outerHTML).join("");
  const body = parsed.body.innerHTML;
  yield;
  const html2 = purify.sanitize(headStyles + body, {
    FORCE_BODY: true,
    FORBID_TAGS: ["form", "input", "button", "textarea", "select", "option", "meta", "link", "base", "iframe", "frame", "object", "embed", "script", "svg", "math"],
    FORBID_ATTR: ["action", "formaction", "ping"],
    ALLOW_DATA_ATTR: false,
  });
  if (opts.remotePath === null && remoteCss) blocked++;
  if (!opts.foldQuote) return { html: html2, blocked, folded: false };
  yield;
  return { ...foldQuote(html2), blocked };
}
