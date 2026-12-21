// Keeps a message from loading anything on this site. Such a request carries the
// reader's cookies: an image of /cdn-cgi/access/logout would sign them out.
//
// Everything here reads text a sender wrote, so it runs in one pass, with no
// regular expression that could backtrack over that text.

/** What an image or media URL in a message points at, for deciding whether to load it. */
type UrlKind = "cid" | "inline" | "remote" | "local";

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

/** A quoted string starting at the quote at `i`, with its escapes decoded, and where the CSS goes on. */
function readString(css: string, i: number): [string, number] {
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
  return [value, css[j] === quote ? j + 1 : j];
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
 * CSS without the declarations, or rule preludes, that refer to a URL on this site. The
 * frame's CSP stops these while remote content is blocked; once the reader allows it, the
 * CSP lets every https: URL through, this site's included.
 *
 * It reads the CSS as the browser does: comments, quoted strings, escapes (`u\72l(`,
 * `mail\2e example.com`), `url()`, and strings in `image-set()`. Where it cannot tell what a
 * URL would be, such as `image-set(var(--x))`, the declaration goes too: dropping a
 * declaration from hostile mail is better than loading something on this site.
 */
export function cleanCss(css: string, pageUrl: string): CleanCss {
  // Every reference to a URL takes a parenthesis.
  if (!css.includes("(")) return { css, remote: false };
  return new CssCleaner(css, pageUrl).clean();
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

  constructor(
    private readonly css: string,
    private readonly pageUrl: string,
  ) {}

  clean(): CleanCss {
    while (this.i < this.css.length) this.token();
    if (!this.local) this.out += this.css.slice(this.start);
    return { css: this.out, remote: this.remote };
  }

  /** Reads the token at `i`. */
  private token(): void {
    const { css, i } = this;
    const c = css[i]!;
    if (c === "/" && css[i + 1] === "*") return this.comment();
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
    const [value, next] = readString(this.css, this.i);
    this.i = next;
    // Strings in a function that loads them, but not a format's, as in `type("image/png")`.
    if (this.inUrlFunction > 0 && this.open.at(-1) !== "type") this.refer(value);
  }

  /** A name, which may start a function. */
  private name(): void {
    const [name, next] = readName(this.css, this.i);
    this.i = next;
    if (this.css[this.i] !== "(") return;
    this.i++;
    this.func(name.toLowerCase());
  }

  /** A function, after its "(": an unquoted `url(` is read whole, and any other stays open until its ")". */
  private func(fn: string): void {
    let j = this.i;
    while (isSpace(this.css[j])) j++;
    if (fn === "url" && this.css[j] !== '"' && this.css[j] !== "'") {
      const [value, after] = readUrl(this.css, this.i);
      this.i = after;
      return this.refer(value);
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
    if (!this.local) this.out += this.css.slice(this.start, this.i);
    this.out += c;
    this.i++;
    this.start = this.i;
    this.local = false;
  }

  private refer(value: string): void {
    const kind = urlKind(value, this.pageUrl);
    if (kind === "local") this.local = true;
    else if (kind === "remote") this.remote = true;
  }

  private close(): void {
    if (URL_FUNCTIONS.has(this.open.pop() ?? "")) this.inUrlFunction--;
  }
}
