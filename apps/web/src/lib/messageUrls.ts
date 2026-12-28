// Keeps a message from loading anything on this site. Such a request carries the
// reader's cookies: an image of /cdn-cgi/access/logout would sign them out.
//
// Remote images go through the Worker (GET /v1/mailboxes/:id/remote?url=…) once the
// reader allows them, and the frame's CSP allows no other remote image. Fetched by the
// browser, a remote image could redirect back to this site, and that request too would
// carry the reader's cookies and have its Set-Cookie applied; checking the URL as written
// cannot see where it redirects. The Worker follows redirects itself, with no cookies.
// Fonts in @font-face still load directly: the browser fetches them in CORS mode, which
// drops cookies once a redirect has crossed origins.
//
// Everything here reads text a sender wrote, so it runs in one pass, with no
// regular expression that could backtrack over that text.

/** What an image or media URL in a message points at, for deciding whether to load it. */
type UrlKind = "cid" | "inline" | "remote" | "local";

/** What follows `cid:` in a message, as content IDs are compared: decoded, without angle brackets, in lower case. */
export function contentId(cid: string): string {
  let id = cid;
  try {
    id = decodeURIComponent(cid);
  } catch {
    // Not percent-encoded after all, such as `cid:50%`.
  }
  return id.replace(/^<|>$/g, "").toLowerCase();
}

/**
 * The content IDs HTML refers to through `cid:`, as `contentId` writes them: those it shows,
 * as an image or a CSS background, and those it only links to. A link shows nothing, so the
 * attachment it names is still one to list.
 */
function cidRefs(html: string): { shown: Set<string>; linked: Set<string> } {
  // To the end of a quoted attribute, as an ID such as `scan (1).png` has spaces and brackets in it; or of a CSS url().
  const refs = html.matchAll(/(\bhref\s*=\s*)?(?:"\s*cid:([^"]+)"|'\s*cid:([^']+)'|cid:([^"'\s)>]+))/gi);
  const shown = new Set<string>();
  const linked = new Set<string>();
  for (const m of refs) {
    // In a style attribute, a quote around the url() is written `&quot;`.
    const id = contentId((m[2] ?? m[3] ?? m[4]!.replace(/&quot;.*$/, "")).trim().replace(/&amp;/g, "&"));
    (m[1] ? linked : shown).add(id);
  }
  for (const id of shown) linked.delete(id);
  return { shown, linked };
}

/** The content IDs of the attachments that HTML shows through `cid:`, as `contentId` writes them. */
export function shownCids(html: string): Set<string> {
  return cidRefs(html).shown;
}

/** The content IDs of the attachments that HTML links to through `cid:` and does not show. */
export function linkedCids(html: string): Set<string> {
  return cidRefs(html).linked;
}

/** A hostname without the trailing dots that still name the same host. */
function bareHost(hostname: string): string {
  let end = hostname.length;
  while (end > 0 && hostname[end - 1] === ".") end--;
  return hostname.slice(0, end);
}

/**
 * Sorts a URL from a message: `cid:` names one of its own parts, `data:` carries the
 * picture itself, and `remote` is another site. Anything else is `local`, which is never
 * loaded: a relative URL, another scheme, or this site's host. The host decides, not the
 * origin: the browser upgrades an http: image to https:, and cookies ignore the port.
 * URLs are read as the browser reads them, against the page the message is shown in.
 */
export function urlKind(value: string, pageUrl: string): UrlKind {
  const v = value.trim();
  if (/^cid:/i.test(v)) return "cid";
  if (/^data:/i.test(v)) return "inline";
  let url: URL;
  try {
    url = new URL(v, pageUrl);
  } catch {
    return "local";
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return "local";
  return bareHost(url.hostname) === bareHost(new URL(pageUrl).hostname) ? "local" : "remote";
}

/**
 * Where the frame loads a remote URL from: the Worker at `remotePath`, such as
 * `/v1/mailboxes/mb1/remote`, which fetches it (see the top of this file). The URL is read
 * against the page, as `urlKind` reads it.
 */
export function remoteViaWorker(value: string, pageUrl: string, remotePath: string): string {
  const page = new URL(pageUrl);
  return `${page.origin}${remotePath}?url=${encodeURIComponent(new URL(value.trim(), page).href)}`;
}

/** `value` as a CSS string in double quotes, with what would end it escaped. */
export function cssString(value: string): string {
  let out = '"';
  for (const c of value) {
    if (c === '"' || c === "\\") out += `\\${c}`;
    else if (c < " " || c === "\x7f") out += `\\${c.charCodeAt(0).toString(16)} `;
    else out += c;
  }
  return `${out}"`;
}

/** CSS functions that load what their strings name, as `image-set("a.png" 1x)` does. */
const URL_FUNCTIONS = new Set(["url", "src", "image", "image-set", "-webkit-image-set", "cross-fade", "-webkit-cross-fade"]);

/** Functions whose result the text does not show, which could hand one of those a URL. */
const OPAQUE_FUNCTIONS = new Set(["var", "env", "attr", "if", "inherit"]);

const isNewline = (c: string | undefined) => c === "\n" || c === "\r" || c === "\f";
const isSpace = (c: string | undefined) => c === " " || c === "\t" || isNewline(c);
const isHex = (c: string | undefined) => c !== undefined && ((c >= "0" && c <= "9") || (c >= "a" && c <= "f") || (c >= "A" && c <= "F"));
const isNameChar = (c: string) =>
  (c >= "a" && c <= "z") || (c >= "A" && c <= "Z") || (c >= "0" && c <= "9") || c === "-" || c === "_" || c.charCodeAt(0) >= 0x80;
/** A backslash at `i` that starts an escape: not one before a line break. */
const isEscape = (css: string, i: number) => css[i] === "\\" && !isNewline(css[i + 1]);

/** The character the escape whose backslash is at `i - 1` stands for, and where the CSS goes on. */
function readEscape(css: string, i: number): [string, number] {
  if (i >= css.length) return ["�", i];
  if (!isHex(css[i])) return [css[i]!, i + 1];
  let j = i;
  while (j - i < 6 && isHex(css[j])) j++;
  const code = parseInt(css.slice(i, j), 16);
  if (css[j] === "\r" && css[j + 1] === "\n") j += 2;
  else if (isSpace(css[j])) j++;
  const valid = code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff);
  return [valid ? String.fromCodePoint(code) : "�", j];
}

/** A quoted string starting at the quote at `i`, with its escapes decoded, where the CSS goes on, and whether its quote closed it. */
function readString(css: string, i: number): [string, number, boolean] {
  const quote = css[i];
  let value = "";
  let j = i + 1;
  // A line break ends a string early, as it does for the browser.
  while (j < css.length && css[j] !== quote && !isNewline(css[j])) {
    if (css[j] !== "\\") {
      value += css[j++];
    } else if (isNewline(css[j + 1])) {
      j += css[j + 1] === "\r" && css[j + 2] === "\n" ? 3 : 2;
    } else {
      const [c, next] = readEscape(css, j + 1);
      value += c;
      j = next;
    }
  }
  return css[j] === quote ? [value, j + 1, true] : [value, j, false];
}

/** A name (an identifier, or a number's digits and unit), with its escapes decoded, and where the CSS goes on. */
function readName(css: string, i: number): [string, number] {
  let name = "";
  let j = i;
  while (j < css.length) {
    if (isNameChar(css[j]!)) {
      name += css[j++];
    } else if (isEscape(css, j)) {
      const [c, next] = readEscape(css, j + 1);
      name += c;
      j = next;
    } else {
      break;
    }
  }
  return [name, j];
}

/** The unquoted URL of `url(` whose contents start at `i`, and where the CSS goes on. */
function readUrl(css: string, i: number): [string, number] {
  let value = "";
  let j = i;
  while (j < css.length && css[j] !== ")") {
    if (isEscape(css, j)) {
      const [c, next] = readEscape(css, j + 1);
      value += c;
      j = next;
    } else {
      value += css[j++];
    }
  }
  return [value, j + 1];
}

interface CleanCss {
  css: string;
  /** It names a remote URL, such as an image the frame's CSP blocks until the reader allows it. */
  remote: boolean;
}

/**
 * CSS without the declarations, or rule preludes, that refer to a URL on this site. With
 * `remotePath`, once the reader allows remote content, remote URLs are rewritten to load
 * through the Worker there (see `remoteViaWorker`), but for fonts in @font-face, which load
 * directly; without it, they stay as written and the frame's CSP blocks them. With `cidUrl`,
 * a `cid:` URL is rewritten to where it gives for that attachment, as the same URL in an
 * <img> is: a background image the message carries shows like its other pictures.
 *
 * It reads the CSS as the browser does: comments, quoted strings, escapes (`u\72l(`,
 * `mail\2e example.com`), `url()`, and strings in `image-set()`. Where it cannot tell what a
 * URL would be, such as `image-set(var(--x))`, the declaration goes too: dropping a
 * declaration from hostile mail is better than loading something on this site.
 */
export function cleanCss(css: string, pageUrl: string, remotePath?: string, cidUrl?: (cid: string) => string | null): CleanCss {
  // Every reference to a URL takes a parenthesis.
  if (!css.includes("(")) return { css, remote: false };
  return new CssCleaner(css, pageUrl, remotePath, cidUrl).clean();
}

/** Whether `c` closes what `top` opened: "]" a "[", "}" a "{", and ")" a function or "(". */
const closes = (c: string, top: string) => (c === "]" ? top === "[" : c === "}" ? top === "{" : top !== "[" && top !== "{");

/** Reads CSS for cleanCss, one token at a time, keeping what it has read that refers to no URL on this site. */
class CssCleaner {
  private out = "";
  private remote = false;
  /** Where the CSS is read to. */
  private i = 0;
  // The declaration, or rule prelude, being read: where it starts, and whether it refers to this site.
  private start = 0;
  private local = false;
  // Open functions (by name) and brackets; ";", "{" and "}" end a declaration only outside them.
  private readonly open: string[] = [];
  private inUrlFunction = 0;
  /** URLs in the declaration being read that load from somewhere else than written, a remote one through the Worker: where each is, and what replaces it. */
  private edits: { from: number; to: number; text: string }[] = [];
  /** The at-keyword the declaration, or rule prelude, being read starts with, lowercased; "" when it starts with something else, and null before it starts. */
  private atRule: string | null = null;
  /** For each block open outside functions and brackets, whether it is an @font-face rule's. */
  private readonly blocks: boolean[] = [];

  constructor(
    private readonly css: string,
    private readonly pageUrl: string,
    private readonly remotePath: string | undefined,
    private readonly cidUrl: ((cid: string) => string | null) | undefined,
  ) {}

  clean(): CleanCss {
    while (this.i < this.css.length) this.token();
    if (!this.local) this.out += this.edited(this.css.length);
    return { css: this.out, remote: this.remote };
  }

  /** The declaration being read, up to `to`, with its URLs rewritten. */
  private edited(to: number): string {
    let text = "";
    let at = this.start;
    for (const e of this.edits) {
      text += this.css.slice(at, e.from) + e.text;
      at = e.to;
    }
    return text + this.css.slice(at, to);
  }

  /** Reads the token at `i`. */
  private token(): void {
    const { css, i } = this;
    const c = css[i]!;
    if (c === "/" && css[i + 1] === "*") return this.comment();
    if (this.atRule === null && !isSpace(c)) this.atRule = c === "@" ? readName(css, i + 1)[0].toLowerCase() : "";
    if (isNameChar(c) || isEscape(css, i)) return this.name();
    switch (c) {
      case '"':
      case "'":
        return this.string();
      case "(":
      case "[":
        return this.bracket(c);
      case ")":
      case "]":
        return this.closeBracket(c);
      case "{":
      case "}":
        return this.brace(c);
      case ";":
        return this.end(c);
      default:
        this.i++;
    }
  }

  private comment(): void {
    const end = this.css.indexOf("*/", this.i + 2);
    this.i = end < 0 ? this.css.length : end + 2;
  }

  private string(): void {
    const from = this.i;
    const [value, next, closed] = readString(this.css, from);
    this.i = next;
    // Strings in a function that loads them, but not a format's, as in `type("image/png")`.
    // One a line break cut short loads nothing, so it is not rewritten into one that does.
    if (this.inUrlFunction > 0 && this.open.at(-1) !== "type") this.refer(value, closed ? { from, to: next, url: false } : undefined);
  }

  /** A name, which may start a function. */
  private name(): void {
    const from = this.i;
    const [name, next] = readName(this.css, from);
    this.i = next;
    if (this.css[this.i] !== "(") return;
    this.i++;
    this.func(name.toLowerCase(), from);
  }

  /** A function, after its "(", whose name starts at `from`: an unquoted `url(` is read whole, and any other stays open until its ")". */
  private func(fn: string, from: number): void {
    let j = this.i;
    while (isSpace(this.css[j])) j++;
    if (fn === "url" && this.css[j] !== '"' && this.css[j] !== "'") {
      const [value, after] = readUrl(this.css, this.i);
      this.i = after;
      return this.refer(value, { from, to: after, url: true });
    }
    if (this.inUrlFunction > 0 && (OPAQUE_FUNCTIONS.has(fn) || fn.startsWith("--"))) this.local = true;
    this.open.push(fn);
    if (URL_FUNCTIONS.has(fn)) this.inUrlFunction++;
  }

  private bracket(c: string): void {
    this.open.push(c);
    this.i++;
  }

  /** A ")", "]" or "}", which closes only its own kind: a function or "(", a "[", or a "{". */
  private closeBracket(c: string): void {
    const top = this.open.at(-1);
    if (top !== undefined && closes(c, top)) this.close();
    this.i++;
  }

  /** A "{" or "}" inside a function or bracket is a bracket; outside, it ends a declaration or rule prelude. */
  private brace(c: string): void {
    if (this.open.length === 0) this.end(c);
    else if (c === "{") this.bracket(c);
    else this.closeBracket(c);
  }

  /** The end of a declaration or rule prelude, which is kept unless it refers to this site. */
  private end(c: string): void {
    if (!this.local) this.out += this.edited(this.i);
    this.out += c;
    // A block is a font's only when its prelude starts with the at-keyword @font-face, as the
    // browser reads it; any other, or one inside it, has its URLs rewritten.
    if (c === "{") this.blocks.push(this.atRule === "font-face");
    else if (c === "}") this.blocks.pop();
    this.i++;
    this.start = this.i;
    this.local = false;
    this.edits = [];
    this.atRule = null;
  }

  /**
   * A URL the CSS refers to, written from `token.from` to `token.to` as a string, or as a
   * whole `url()` when `token.url`; without `token`, it is not rewritten.
   */
  private refer(value: string, token?: { from: number; to: number; url: boolean }): void {
    const kind = urlKind(value, this.pageUrl);
    if (kind === "local") this.local = true;
    else if (kind === "remote") {
      this.remote = true;
      if (!token || this.remotePath === undefined || this.blocks.at(-1) === true) return;
      this.rewrite(token, remoteViaWorker(value, this.pageUrl, this.remotePath));
    } else if (kind === "cid") {
      // An attachment is served as a picture and as nothing else, so a font stays as written and loads nothing.
      if (!token || !this.cidUrl || this.blocks.at(-1) === true) return;
      const url = this.cidUrl(value.trim().slice(4));
      if (url) this.rewrite(token, url);
    }
  }

  private rewrite(token: { from: number; to: number; url: boolean }, url: string): void {
    const text = cssString(url);
    this.edits.push({ from: token.from, to: token.to, text: token.url ? `url(${text})` : text });
  }

  private close(): void {
    if (URL_FUNCTIONS.has(this.open.pop() ?? "")) this.inUrlFunction--;
  }
}
