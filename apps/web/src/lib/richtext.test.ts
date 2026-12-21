import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MessageDetail } from "@flaremail/api";
import { fullDate } from "./format";
import { forwardQuote, htmlTextLength, htmlToPlain, sanitizeEditorHtml, sanitizeQuotedHtml, splitDraft } from "./richtext";

// DOMPurify needs a DOM, which these tests run without: these stand in for it, keep the hooks
// richtext adds, and mark what went through sanitize() along with the options it was given.
const purify = vi.hoisted(() => ({
  hooks: [] as [string, (node: unknown) => void][],
  options: [] as Record<string, unknown>[],
}));
vi.mock("dompurify", () => ({
  default: () => ({
    addHook: (entry: string, hook: (node: unknown) => void) => purify.hooks.push([entry, hook]),
    sanitize: (html: string, options: Record<string, unknown>) => {
      purify.options.push(options);
      return `[clean]${html}`;
    },
  }),
}));

afterEach(() => {
  vi.unstubAllGlobals();
});

/** Just enough of a parsed document's nodes for what richtext reads of them. */
class FakeNode {
  parentElement: FakeNode | null = null;
  readonly childNodes: FakeNode[] = [];

  constructor(
    readonly nodeType: number,
    readonly nodeName: string,
    private readonly attrs: Record<string, string> = {},
    private readonly data = "",
  ) {}

  get tagName(): string {
    return this.nodeName;
  }
  get children(): FakeNode[] {
    return this.childNodes.filter((n) => n.nodeType === 1);
  }
  get firstElementChild(): FakeNode | null {
    return this.children[0] ?? null;
  }
  get classList() {
    return { contains: (c: string) => (this.attrs.class ?? "").split(" ").includes(c) };
  }
  get previousSibling(): FakeNode | null {
    const siblings = this.parentElement?.childNodes ?? [];
    return siblings[siblings.indexOf(this) - 1] ?? null;
  }
  get textContent(): string {
    return this.nodeType === 1 ? this.childNodes.map((n) => n.textContent).join("") : this.data;
  }
  get innerHTML(): string {
    return this.childNodes.map((n) => n.outerHTML).join("");
  }
  get outerHTML(): string {
    if (this.nodeType !== 1) return this.data;
    const tag = this.nodeName.toLowerCase();
    const attrs = Object.entries(this.attrs).map(([k, v]) => ` ${k}="${v}"`);
    return tag === "br" ? "<br>" : `<${tag}${attrs.join("")}>${this.innerHTML}</${tag}>`;
  }
  getAttribute(name: string) {
    return this.attrs[name] ?? null;
  }
  remove() {
    this.parentElement!.childNodes.splice(this.parentElement!.childNodes.indexOf(this), 1);
  }
}

type Child = FakeNode | string;

function el(tag: string, attrs: Record<string, string>, ...children: Child[]): FakeNode {
  const node = new FakeNode(1, tag.toUpperCase(), attrs);
  for (const c of children) {
    const child = typeof c === "string" ? new FakeNode(3, "#text", {}, c) : c;
    child.parentElement = node;
    node.childNodes.push(child);
  }
  return node;
}
const h = (tag: string, ...children: Child[]) => el(tag, {}, ...children);
const br = () => h("br");

/** Parses every document as a body of these nodes. */
function parsesAs(...children: Child[]): FakeNode {
  const body = h("body", ...children);
  vi.stubGlobal(
    "DOMParser",
    class {
      parseFromString() {
        return { body };
      }
    },
  );
  return body;
}

const plain = (...children: Child[]) => {
  parsesAs(...children);
  return htmlToPlain("ignored");
};

const message = (m: Partial<MessageDetail>): MessageDetail =>
  ({
    from: { name: "Ann <Lee>", address: "ann@example.com" },
    to: [{ name: "Bob", address: "bob@example.org" }],
    cc: [],
    subject: "Q3 & Q4",
    date: Date.UTC(2026, 2, 1, 9),
    received_at: Date.UTC(2026, 2, 1, 10),
    html: null,
    text: "Hello\nthere <3",
    ...m,
  }) as MessageDetail;

describe("the editor's attributes", () => {
  const [[entry, hook]] = purify.hooks as [[string, (node: unknown) => void]];

  /** An element as the hook sees it, with these attributes and these inline style properties. */
  function element(tagName: string, attrs: Record<string, string>, style: Record<string, string> = {}) {
    const attributes = new Map(Object.entries(attrs));
    return {
      nodeType: 1,
      tagName,
      attributes,
      remove: vi.fn(),
      getAttribute: (name: string) => attributes.get(name) ?? null,
      hasAttribute: (name: string) => attributes.has(name),
      setAttribute: (name: string, value: string) => attributes.set(name, value),
      removeAttribute: (name: string) => attributes.delete(name),
      style: { getPropertyValue: (p: string) => style[p] ?? "" },
    };
  }

  it("runs after DOMPurify has sanitized each element's attributes", () => {
    expect(entry).toBe("afterSanitizeAttributes");
  });

  it("keeps only images of the message's own parts", () => {
    const img = (src?: string) => {
      const e = element("IMG", src === undefined ? {} : { src });
      hook(e);
      return e.remove.mock.calls.length > 0 ? "removed" : "kept";
    };
    expect(img("cid:logo@example.com")).toBe("kept");
    expect(img("CID:part1.abc")).toBe("kept");
    for (const src of [undefined, "", "cid:", " cid:logo", "cid:a b", 'cid:a"onerror=x', "cid:<b>", "https://tracker.example.net/p.gif", "data:image/png;base64,AA", "javascript:alert(1)", "/v1/me"]) {
      expect(img(src), String(src)).toBe("removed");
    }
  });

  it("keeps the inline styles the toolbar makes, and drops the rest", () => {
    const span = element("SPAN", { style: "x" }, { color: "red", position: "fixed", "background-image": "url(https://tracker.example.net/p.gif)", "font-weight": "bold" });
    hook(span);
    expect(span.attributes.get("style")).toBe("font-weight:bold;color:red");

    const div = element("DIV", { style: "x" }, { position: "fixed", behavior: "url(x.htc)" });
    hook(div);
    expect(div.attributes.has("style")).toBe(false);

    const img = element("IMG", { src: "cid:logo", style: "x" }, { "margin-left": "40px", width: "1px" });
    hook(img);
    expect(img.remove).not.toHaveBeenCalled();
    expect(img.attributes.get("style")).toBe("margin-left:40px");
  });

  it("leaves elements without a style, and other nodes, alone", () => {
    const p = element("P", { dir: "auto" });
    hook(p);
    expect([...p.attributes]).toEqual([["dir", "auto"]]);
    expect(() => hook({ nodeType: 3 })).not.toThrow();
  });
});

describe("sanitizing", () => {
  beforeEach(() => {
    purify.options.length = 0;
  });

  it("lets the editor keep only formatting, and only links to the web, mail and the message's parts", () => {
    expect(sanitizeEditorHtml("<b>x</b>")).toBe("[clean]<b>x</b>");
    const [options] = purify.options as [{ ALLOWED_TAGS: string[]; ALLOWED_ATTR: string[]; ALLOWED_URI_REGEXP: RegExp }];
    expect(options.ALLOWED_TAGS).not.toEqual(expect.arrayContaining(["script"]));
    for (const tag of ["script", "style", "iframe", "svg", "math", "form", "input", "object", "embed", "link", "meta", "base", "template"]) {
      expect(options.ALLOWED_TAGS).not.toContain(tag);
    }
    expect(options.ALLOWED_ATTR).toEqual(["href", "style", "dir", "src", "alt"]);
    for (const url of ["https://example.com", "HTTP://example.com", "mailto:ann@example.com", "cid:logo"]) expect(options.ALLOWED_URI_REGEXP.test(url), url).toBe(true);
    for (const url of ["javascript:alert(1)", "data:text/html,<script>", "vbscript:x", "blob:https://mail.example.com/x", "/v1/me", "//evil.example.net/x"]) {
      expect(options.ALLOWED_URI_REGEXP.test(url), url).toBe(false);
    }
  });

  it("drops a quoted original's style blocks, forms and embedded documents", () => {
    expect(sanitizeQuotedHtml("<p>x</p>", true)).toBe("[clean]<p>x</p>");
    const [options] = purify.options as [{ FORBID_TAGS: string[]; FORBID_ATTR: string[] }];
    expect(options.FORBID_TAGS).toEqual(
      expect.arrayContaining(["style", "form", "input", "button", "select", "textarea", "iframe", "object", "embed", "link", "meta", "base", "title", "svg", "math"]),
    );
    expect(options.FORBID_ATTR).toEqual(["id"]);
  });
});

describe("forwardQuote", () => {
  const header = (lines: string[]) => `<div class="gmail_quote"><div dir="auto" class="gmail_attr">${lines.join("<br>")}<br></div><br><br>`;

  it("heads the original with who sent it to whom, and when, escaped", () => {
    expect(forwardQuote(message({}))).toBe(
      header([
        "---------- Forwarded message ---------",
        "From: <strong>Ann &#60;Lee&#62;</strong> &lt;ann@example.com&gt;",
        `Date: ${fullDate(Date.UTC(2026, 2, 1, 9))}`,
        "Subject: Q3 &#38; Q4",
        "To: Bob &#60;bob@example.org&#62;",
      ]) + "Hello<br>there &#60;3</div>",
    );
  });

  it("names Cc, a sender without a name, and the arrival time when the message has no date", () => {
    const m = message({ from: { name: null, address: "ann@example.com" }, cc: [{ name: null, address: "cy@example.net" }], date: null, text: null });
    expect(forwardQuote(m)).toBe(
      header([
        "---------- Forwarded message ---------",
        "From: &lt;ann@example.com&gt;",
        `Date: ${fullDate(Date.UTC(2026, 2, 1, 10))}`,
        "Subject: Q3 &#38; Q4",
        "To: Bob &#60;bob@example.org&#62;",
        "Cc: cy@example.net",
      ]) + "</div>",
    );
    expect(forwardQuote(message({ from: null }))).toContain("From: <br>");
  });

  it("forwards the original's HTML sanitized, with its cid: images", () => {
    expect(forwardQuote(message({ html: `<img src="cid:logo"><style>p{}</style>` }))).toMatch(/<br><br>\[clean\]<img src="cid:logo"><style>p\{\}<\/style><\/div>$/);
    expect(purify.options.at(-1)).toHaveProperty("FORBID_TAGS");
  });
});

describe("splitDraft", () => {
  it("reads a plain-text draft as the editor's HTML", () => {
    expect(splitDraft(message({ text: "Hi\r\nthere <b>" }))).toEqual({ html: "Hi<br>there &#60;b&#62;", quote: null });
    expect(splitDraft(message({ text: null }))).toEqual({ html: "", quote: null });
  });

  it("takes the quoted original and the blank lines before it out of the editor's content", () => {
    parsesAs(
      el("div", { class: "flaremail_body" }, "Sounds good", br()),
      br(),
      "\n  ",
      el("div", { class: "gmail_quote" }, "On Monday, Ann wrote:"),
    );
    expect(splitDraft(message({ html: "draft" }))).toEqual({
      html: "[clean]Sounds good<br>",
      quote: '[clean]<div class="gmail_quote">On Monday, Ann wrote:</div>',
    });
  });

  it("takes only the last quote, and stops at text before it", () => {
    const body = parsesAs(
      el("div", { class: "gmail_quote" }, "first"),
      "Thanks",
      br(),
      el("div", { class: "gmail_quote extra" }, "second"),
    );
    expect(splitDraft(message({ html: "draft" }))).toEqual({
      html: '[clean]<div class="gmail_quote">first</div>Thanks',
      quote: '[clean]<div class="gmail_quote extra">second</div>',
    });
    expect(body.childNodes).toHaveLength(2);
  });

  it("keeps the whole body when it is not one editor's block", () => {
    parsesAs(h("p", "One"), h("p", "Two"));
    expect(splitDraft(message({ html: "draft" }))).toEqual({ html: "[clean]<p>One</p><p>Two</p>", quote: null });
    parsesAs(el("div", { class: "other" }, "Only"));
    expect(splitDraft(message({ html: "draft" }))).toEqual({ html: '[clean]<div class="other">Only</div>', quote: null });
  });
});

describe("htmlToPlain", () => {
  it("joins text with single spaces, and writes line breaks, paragraphs and blocks on lines of their own", () => {
    expect(plain("  Hello  \n  world ", h("span", "!"), br(), "next")).toBe("Hello world !\nnext");
    expect(plain(h("p", "One"), h("p", "Two"), h("h1", "Title"), h("div", "A"), h("div", "B"))).toBe("One\n\nTwo\n\nTitle\n\nA\nB");
    expect(plain(h("div", h("div", "Nested")), "after")).toBe("Nested\nafter");
  });

  it("leaves out what is not text", () => {
    const comment = new FakeNode(8, "#comment", {}, "hidden");
    expect(plain(h("style", "p{}"), h("script", "x()"), h("title", "T"), el("img", { alt: "logo" }), comment, "shown")).toBe("shown");
  });

  it("keeps preformatted text as it is", () => {
    expect(plain("Look:", h("pre", "  x = 1\n  y  =  2"), "done")).toBe("Look:\n  x = 1\n  y  =  2\ndone");
  });

  it("writes a link's address after its text, unless the text says it", () => {
    const a = (href: string | null, ...children: Child[]) => el("a", href === null ? {} : { href }, ...children);
    expect(plain(a("https://example.com/docs", "the ", h("b", "docs")))).toBe("the docs <https://example.com/docs>");
    expect(plain(a("https://example.com/", "https://example.com/"))).toBe("https://example.com/");
    expect(plain(a("mailto:ann@example.com", "ann@example.com"))).toBe("ann@example.com");
    expect(plain(a("MAILTO:ann@example.com", "Ann"))).toBe("Ann <MAILTO:ann@example.com>");
    expect(plain(a("javascript:alert(1)", "Click"), " ", a(null, "Nowhere"), " ", a("https://example.com/", " "))).toBe("Click Nowhere");
  });

  it("quotes a blockquote's lines, deeper for a nested one", () => {
    expect(plain("Ann wrote:", h("blockquote", h("p", "Hi"), h("p", "there"), h("blockquote", "deep")), "Me too")).toBe(
      "Ann wrote:\n> Hi\n>\n> there\n>\n>> deep\nMe too",
    );
  });

  it("numbers an ordered list, dashes another, and indents an item's other lines", () => {
    expect(plain(h("ol", h("li", "First"), "\n", h("li", "Second", br(), "line")))).toBe("1. First\n2. Second\n   line");
    expect(plain(h("ul", h("li", "One"), h("li", "Two")), h("li", "Loose"))).toBe("- One\n- Two\n- Loose");
  });

  it("puts a space between table cells, and a line for each row", () => {
    const table = h("table", h("tr", h("th", "Item"), h("th", "Qty")), h("tr", h("td", "Pipe "), h("td", "2", br())), h("tr", h("td", "Tap"), h("td", "1")));
    expect(plain(table)).toBe("Item Qty\nPipe 2\nTap 1");
  });
});

describe("htmlTextLength", () => {
  /** What the reader counted before, with regular expressions that backtrack over unclosed tags. */
  const byRegex = (html: string) =>
    html
      .replace(/<(style|script)\b[\s\S]*?<\/\1>/gi, "")
      .replace(/<[^>]+>/g, "")
      .replace(/\s+/g, " ").length;

  it("counts text without tags, styles and scripts, with each run of whitespace as one space", () => {
    expect(htmlTextLength("<p>Hello,\n\n  <b>world</b></p>")).toBe("Hello, world".length);
    expect(htmlTextLength(`<STYLE type="text/css">p { color: red }</Style><p>Hi</p><script>var x = "<p>";</script>`)).toBe(2);
    expect(htmlTextLength("<styles>kept</styles>")).toBe(4);
    expect(htmlTextLength("")).toBe(0);
  });

  it("counts as the regular expressions did", () => {
    const cases = [
      "a <b> c",
      "a < b and c > d",
      "<>text<>",
      "1 < 2",
      "<style>unclosed p { color: red }<p>x</p>",
      "<p>a</p><style>p{}</style> <style>q{}</style>b",
      "x\u00a0\u2003 y\t\r\nz",
      ("<div class=\"a\"><p>Hello there, this is text.</p></div>\n").repeat(100),
    ];
    for (const html of cases) expect(htmlTextLength(html), html).toBe(byRegex(html));
  });

  it("measures hostile HTML of a few hundred kilobytes at once", () => {
    const hostile = ["<".repeat(400_000), "<style ".repeat(60_000), "<script ".repeat(50_000), "<a ".repeat(130_000) + ">", "<><".repeat(130_000)];
    for (const html of hostile) {
      const started = performance.now();
      htmlTextLength(html);
      expect(performance.now() - started, html.slice(0, 10)).toBeLessThan(500);
    }
    expect(htmlTextLength("<".repeat(400_000))).toBe(400_000);
  });
});
