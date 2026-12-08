// Keeps a message from loading anything on this site. Such a request carries the
// reader's cookies: an image of /cdn-cgi/access/logout would sign them out.
//
// Everything here reads text a sender wrote, so it runs in one pass, with no
// regular expression that could backtrack over that text.

/** What an image or media URL in a message points at, for deciding whether to load it. */
export type UrlKind = "cid" | "inline" | "remote" | "local";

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

export interface CleanCss {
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
  let out = "";
  let remote = false;
  // The declaration, or rule prelude, being read: where it starts, and whether it refers to this site.
  let start = 0;
  let local = false;
  // Open functions (by name) and brackets; ";", "{" and "}" end a declaration only outside them.
  const open: string[] = [];
  let inUrlFunction = 0;
  const refer = (value: string) => {
    const kind = urlKind(value, pageUrl);
    if (kind === "local") local = true;
    else if (kind === "remote") remote = true;
  };
  const close = () => {
    if (URL_FUNCTIONS.has(open.pop() ?? "")) inUrlFunction--;
  };
  let i = 0;
  while (i < css.length) {
    const c = css[i]!;
    if (c === "/" && css[i + 1] === "*") {
      const end = css.indexOf("*/", i + 2);
      i = end < 0 ? css.length : end + 2;
    } else if (c === '"' || c === "'") {
      const [value, next] = readString(css, i);
      i = next;
      // Strings in a function that loads them, but not a format's, as in `type("image/png")`.
      if (inUrlFunction > 0 && open.at(-1) !== "type") refer(value);
    } else if (isNameChar(c) || isEscape(css, i)) {
      const [name, next] = readName(css, i);
      i = next;
      if (css[i] !== "(") continue;
      i++;
      const fn = name.toLowerCase();
      let j = i;
      while (isSpace(css[j])) j++;
      if (fn === "url" && css[j] !== '"' && css[j] !== "'") {
        const [value, after] = readUrl(css, i);
        i = after;
        refer(value);
        continue;
      }
      if (inUrlFunction > 0 && (OPAQUE_FUNCTIONS.has(fn) || fn.startsWith("--"))) local = true;
      open.push(fn);
      if (URL_FUNCTIONS.has(fn)) inUrlFunction++;
    } else if (c === "(" || c === "[" || (c === "{" && open.length > 0)) {
      open.push(c);
      i++;
    } else if (c === ")" || c === "]" || (c === "}" && open.length > 0)) {
      // Each closes only its own kind: a function or "(", a "[", or a "{".
      const top = open.at(-1);
      if (top !== undefined && (c === "]" ? top === "[" : c === "}" ? top === "{" : top !== "[" && top !== "{")) close();
      i++;
    } else if (c === ";" || c === "{" || c === "}") {
      if (!local) out += css.slice(start, i);
      out += c;
      i++;
      start = i;
      local = false;
    } else {
      i++;
    }
  }
  if (!local) out += css.slice(start);
  return { css: out, remote };
}
