// Reading text out of a message's HTML: for the search index, snippets and
// unsubscribe links. The HTML comes from whoever sent the message, so every
// function here reads it in one forward pass. Patterns such as
// `<script[\s\S]*?</script>` look the same but read the rest of the text again
// from every place they could start, which on a large message with no closing
// tag takes far longer than a Worker may run.

/** Characters by the name HTML gives them. In a Map, so that no name in a message finds what objects inherit. */
const ENTITIES = new Map([
  ["amp", "&"],
  ["lt", "<"],
  ["gt", ">"],
  ["quot", '"'],
  ["apos", "'"],
  ["nbsp", " "],
  ["copy", "©"],
  ["reg", "®"],
  ["hellip", "…"],
  ["mdash", "—"],
  ["ndash", "–"],
  ["rsquo", "’"],
  ["lsquo", "‘"],
  ["rdquo", "”"],
  ["ldquo", "“"],
]);

/** Decodes character references. One that names no character, such as `&#x110000;`, is left as written. */
export function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, code: string) => {
    if (code[0] === "#") {
      const n = code[1] === "x" || code[1] === "X" ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
      return Number.isInteger(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : m;
    }
    return ENTITIES.get(code.toLowerCase()) ?? m;
  });
}

/**
 * Wraps a search that finds the first match at or after a position. Callers
 * ask from positions that only move forward, so a match found earlier, or
 * the knowledge that there is none, answers later questions without reading
 * the text again.
 */
function forwardFinder(find: (from: number) => number): (from: number) => number {
  let found = -2;
  return (from) => {
    if (found === -1 || found >= from) return found;
    found = find(from);
    return found;
  };
}

/** Where the next `</name>` (any case, spaces allowed before `>`) starts at or after `from`, or -1. */
function findCloseTag(html: string, name: string, from: number): number {
  const close = closeTag(name);
  for (let p = html.indexOf("</", from); p >= 0; p = html.indexOf("</", p + 2)) {
    close.lastIndex = p;
    if (close.test(html)) return p;
  }
  return -1;
}

/** The length of the `</name>` that starts at `at`. */
function closeTagLength(html: string, name: string, at: number): number {
  const close = closeTag(name);
  close.lastIndex = at;
  return close.exec(html)![0].length;
}

const closeTags = new Map<string, RegExp>();
function closeTag(name: string): RegExp {
  let re = closeTags.get(name);
  if (!re) closeTags.set(name, (re = new RegExp(`</${name}\\s*>`, "iy")));
  return re;
}

/** Replaces each tag, `<` to the next `>`, with a space. */
export function stripTags(html: string): string {
  const out: string[] = [];
  let i = 0;
  for (;;) {
    const lt = html.indexOf("<", i);
    if (lt < 0) break;
    const gt = html.indexOf(">", lt);
    // With no `>` after it, no later `<` starts a tag either.
    if (gt < 0) break;
    out.push(html.slice(i, lt), " ");
    i = gt + 1;
  }
  out.push(html.slice(i));
  return out.join("");
}

/** Elements dropped with their content. */
const HIDDEN = /<(script|style|head|title)\b/iy;
/** Tags that end a line of text. */
const LINE_BREAK = /<(br|\/p|\/div|\/tr|\/li|\/h[1-6])\b/iy;

/**
 * Where a comment or a hidden element that starts at a `<` ends, so that it can
 * be dropped with its content: just after its end, or -1 when none starts there
 * or it is never closed. It is asked about positions that only move forward.
 */
function droppedEnd(html: string): (lt: number) => number {
  const nextCommentEnd = forwardFinder((from) => html.indexOf("-->", from));
  const closers = new Map<string, (from: number) => number>();
  return (lt) => {
    if (html.startsWith("<!--", lt)) {
      const end = nextCommentEnd(lt + 4);
      if (end >= 0) return end + 3;
    }
    HIDDEN.lastIndex = lt;
    const hidden = HIDDEN.exec(html);
    if (!hidden) return -1;
    const name = hidden[1]!.toLowerCase();
    let closer = closers.get(name);
    if (!closer) closers.set(name, (closer = forwardFinder((from) => findCloseTag(html, name, from))));
    const close = closer(lt + hidden[0].length);
    return close < 0 ? -1 : close + closeTagLength(html, name, close);
  };
}

/** A plain-text rendering of HTML, good enough for search and snippets. */
export function htmlToText(html: string): string {
  const out: string[] = [];
  const nextGt = forwardFinder((from) => html.indexOf(">", from));
  const dropped = droppedEnd(html);
  let i = 0;
  for (;;) {
    const lt = html.indexOf("<", i);
    if (lt < 0) break;
    out.push(html.slice(i, lt));
    const end = dropped(lt);
    if (end >= 0) {
      out.push(" ");
      i = end;
      continue;
    }
    // A tag has something between `<` and `>`; a `<` that starts none stays as text.
    const gt = html[lt + 1] === ">" ? -1 : nextGt(lt + 1);
    if (gt < 0) {
      out.push("<");
      i = lt + 1;
      continue;
    }
    LINE_BREAK.lastIndex = lt;
    out.push(LINE_BREAK.test(html) ? "\n" : " ");
    i = gt + 1;
  }
  out.push(html.slice(i));
  // Spaces and tabs collapse to one, and each line loses the white space around it; blank lines go.
  return decodeEntities(out.join(""))
    .replace(/[ \t\f\v]+/g, " ")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .join("\n");
}

const ANCHOR = /<a\b/iy;
const HREF = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i;

/** Each link in the HTML that has an address, with its address and its text as written, in order. */
export function* anchors(html: string): Generator<{ href: string; text: string }> {
  const nextGt = forwardFinder((from) => html.indexOf(">", from));
  const nextClose = forwardFinder((from) => findCloseTag(html, "a", from));
  let i = 0;
  for (;;) {
    const lt = html.indexOf("<", i);
    if (lt < 0) return;
    ANCHOR.lastIndex = lt;
    if (!ANCHOR.test(html)) {
      i = lt + 1;
      continue;
    }
    const gt = nextGt(lt + 2);
    if (gt < 0) return;
    i = gt + 1;
    const href = HREF.exec(html.slice(lt, gt + 1));
    if (!href) continue;
    const close = nextClose(gt + 1);
    if (close < 0) return;
    yield { href: href[1] ?? href[2] ?? href[3] ?? "", text: html.slice(gt + 1, close) };
    i = close + closeTagLength(html, "a", close);
  }
}
