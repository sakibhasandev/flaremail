import { describe, expect, it } from "vitest";
import { cleanCss, cssString, linkedCids, remoteViaWorker, shownCids, urlKind } from "./messageUrls";

const PAGE = "https://mail.example.com/mail/mb1/inbox/msg_1";
const clean = (css: string) => cleanCss(css, PAGE).css;
const REMOTE = "/v1/mailboxes/mb1/remote";
/** Where the frame loads `url` from once remote content is allowed. */
const via = (url: string) => `https://mail.example.com${REMOTE}?url=${encodeURIComponent(url)}`;
const rewrite = (css: string) => cleanCss(css, PAGE, REMOTE);

describe("urlKind", () => {
  it("lets a message's own parts and inline data through", () => {
    expect(urlKind("cid:logo@example", PAGE)).toBe("cid");
    expect(urlKind(" CID:logo", PAGE)).toBe("cid");
    expect(urlKind("data:image/png;base64,AAAA", PAGE)).toBe("inline");
  });

  it("calls other sites remote, written in full or without a scheme", () => {
    expect(urlKind("https://tracker.example.net/p.gif", PAGE)).toBe("remote");
    expect(urlKind("http://tracker.example.net/p.gif", PAGE)).toBe("remote");
    expect(urlKind("//tracker.example.net/p.gif", PAGE)).toBe("remote");
    expect(urlKind("https://example.com/p.gif", PAGE)).toBe("remote");
  });

  it("never loads a URL on this site, which would carry the reader's cookies", () => {
    expect(urlKind("/cdn-cgi/access/logout", PAGE)).toBe("local");
    expect(urlKind("logout", PAGE)).toBe("local");
    expect(urlKind("../../v1/me", PAGE)).toBe("local");
    expect(urlKind("https://mail.example.com/cdn-cgi/access/logout", PAGE)).toBe("local");
    expect(urlKind("//MAIL.example.com/cdn-cgi/access/logout", PAGE)).toBe("local");
    // The URL parser drops tabs and newlines, as the browser does.
    expect(urlKind("/\tcdn-cgi/access/logout", PAGE)).toBe("local");
    expect(urlKind("h\nttps://mail.example.com/x", PAGE)).toBe("local");
  });

  it("goes by the host, whatever the scheme, port or trailing dot", () => {
    // The browser upgrades an http: image to https:, with the reader's cookies.
    expect(urlKind("http://mail.example.com/cdn-cgi/access/logout", PAGE)).toBe("local");
    // Cookies ignore the port, and Cloudflare serves HTTPS on 8443 too.
    expect(urlKind("https://mail.example.com:8443/cdn-cgi/access/logout", PAGE)).toBe("local");
    expect(urlKind("https://mail.example.com./cdn-cgi/access/logout", PAGE)).toBe("local");
    expect(urlKind("https://user@mail.example.com/x", PAGE)).toBe("local");
  });

  it("does not load other schemes", () => {
    expect(urlKind("blob:https://mail.example.com/0d2c", PAGE)).toBe("local");
    expect(urlKind("javascript:alert(1)", PAGE)).toBe("local");
    expect(urlKind("ftp://files.example.net/a.png", PAGE)).toBe("local");
    expect(urlKind("http://[bad", PAGE)).toBe("local");
  });
});

describe("cleanCss", () => {
  it("drops a declaration whose url() is on this site, quoted or not", () => {
    expect(clean("color: red; background: url(/cdn-cgi/access/logout) no-repeat; margin: 0")).toBe("color: red;; margin: 0");
    expect(clean(`background-image: url( "/v1/me" )`)).toBe("");
    expect(clean("@font-face { font-family: x; src: url('https://mail.example.com/x.woff') }")).toBe("@font-face { font-family: x;}");
  });

  it("keeps remote and inline url()s, which the frame's CSP decides on, and says it saw remote ones", () => {
    const css = "a { background: url(https://cdn.example.net/a.png) } b { background: url(data:image/png;base64,AAAA) }";
    expect(cleanCss(css, PAGE)).toEqual({ css, remote: true });
    expect(cleanCss("b { background: url(data:image/png;base64,AAAA) }", PAGE).remote).toBe(false);
  });

  it("leaves CSS that loads nothing as it is", () => {
    const css = `p { font: 14px "Segoe UI", sans-serif; color: rgb(0 0 0 / 50%) } @media (max-width: 600px) { td { display: block } }`;
    expect(clean(css)).toBe(css);
  });

  it("drops rules only where a reference is, in a <style> block", () => {
    expect(clean("p { color: red } td { background: url(bg.png); padding: 4px } h1 { margin: 0 }")).toBe(
      "p { color: red } td {; padding: 4px } h1 { margin: 0 }",
    );
  });

  it("reads escapes in a URL as the browser does", () => {
    // JavaScript would read the host as "mail"; CSS decodes \2e to a dot.
    expect(clean(`background: url("https://mail\\2e example.com/cdn-cgi/access/logout")`)).toBe("");
    expect(clean(`background: url(https://mail\\.example.com/cdn-cgi/access/logout)`)).toBe("");
    expect(clean(`background: url("/cdn-cgi/acc\\
ess/logout")`)).toBe("");
  });

  it("reads escapes in a function's name as the browser does", () => {
    expect(clean("background: u\\72l(/cdn-cgi/access/logout)")).toBe("");
    expect(clean("background: \\55 RL(/cdn-cgi/access/logout)")).toBe("");
    expect(clean("background: image-s\\65t('/cdn-cgi/access/logout' 1x)")).toBe("");
  });

  it("finds the bare strings of image-set(), which need no url()", () => {
    expect(clean(`background-image: image-set("/cdn-cgi/access/logout" 1x)`)).toBe("");
    expect(clean(`background-image: -webkit-image-set("/cdn-cgi/access/logout" 1x)`)).toBe("");
    expect(clean(`background-image: image-set(/* " */ "/cdn-cgi/access/logout" 2x)`)).toBe("");
    expect(clean(`background-image: image-set("https://cdn.example.net/a.png" type("image/png") 1x)`)).toBe(
      `background-image: image-set("https://cdn.example.net/a.png" type("image/png") 1x)`,
    );
  });

  it("drops what it cannot read, such as a URL from a variable", () => {
    expect(clean(`--u: "/cdn-cgi/access/logout"; background-image: image-set(var(--u) 1x)`)).toBe(`--u: "/cdn-cgi/access/logout";`);
    expect(clean(`background-image: image-set(--logout() 1x)`)).toBe("");
  });

  it("does not let a quoted or bracketed delimiter split a reference", () => {
    // The user name hides the host from a reader that splits at ";".
    expect(clean(`background: url("https://evil.example.net;@mail.example.com/x")`)).toBe("");
    expect(clean(`background: url(https://evil.example.net;@mail.example.com/x)`)).toBe("");
    expect(clean(`background: image-set(x("a;b") "/logout" 1x)`)).toBe("");
  });

  it("drops an unterminated reference with everything after it", () => {
    expect(clean("color: red; background: url(/cdn-cgi/access/logout; color: blue")).toBe("color: red;");
    expect(clean(`a { b: image-set("/logout" 1x }`)).toBe("a {");
    expect(clean(`a { b: url('\n/logout') }`)).toBe("a {");
  });

  it("reads function names in any case, and every function that loads a URL", () => {
    expect(clean("a { background: URL(/logout) } b { color: red }")).toBe("a {} b { color: red }");
    expect(clean("a { background: Url( '/logout' ) }")).toBe("a {}");
    expect(clean(`a { background: src("/logout") }`)).toBe("a {}");
    expect(clean(`a { b: image("/logout") }`)).toBe("a {}");
    expect(clean(`a { b: -webkit-cross-fade("/logout", "/b", 50%) }`)).toBe("a {}");
    expect(cleanCss(`b { mask: cross-fade(url(https://cdn.example.net/a.png), "/logout" 50%) }`, PAGE)).toEqual({ css: "b {}", remote: true });
    expect(cleanCss("a { b: url(https://cdn.example.net/x) url(/y) }", PAGE)).toEqual({ css: "a {}", remote: true });
  });

  it("drops other schemes and this site's host however a URL is written", () => {
    expect(clean(`a { background: url("javascript:alert(1)") } b { color: red }`)).toBe("a {} b { color: red }");
    expect(clean("a { b: url(\\2f logout) }")).toBe("a {}");
    expect(clean(`a { b: image-set( "\\2f logout" 1x) }`)).toBe("a {}");
    expect(clean("a { b: \\75 rl(/logout) } c { d: e }")).toBe("a {} c { d: e }");
    expect(clean("a { b: url(https://mail.example.com./x) } c { b: url(//mail.example.com/x) }")).toBe("a {} c {}");
    expect(clean(`a { background: url("/a\\"b") } b { color: red }`)).toBe("a {} b { color: red }");
    expect(clean("a { b: url(/x\\) ) } c { d: e }")).toBe("a {} c { d: e }");
    expect(clean(`a { b: image-set('/lo\\\ngout' 1x) }`)).toBe("a {}");
  });

  it("drops a URL function's opaque arguments, such as attr(), env() and if()", () => {
    expect(clean("a { background: image-set(attr(data-x) 1x) }")).toBe("a {}");
    expect(clean("a { background: image-set(env(x) 1x) }")).toBe("a {}");
    expect(clean(`a { background: image-set(if(media(print): "/a"; else: "/b") 1x) }`)).toBe("a {;}");
    // Outside a function that loads URLs, they load nothing.
    expect(clean("a { b: image-set(var(--x) 1x) } c { d: var(--y) }")).toBe("a {} c { d: var(--y) }");
  });

  it("closes a function only at its own parenthesis", () => {
    expect(clean(`a { background: image-set("/a" ] 1x) } b { color: red }`)).toBe("a {} b { color: red }");
    expect(clean(`a { background: image-set({ "/a" } 1x) } b { color: red }`)).toBe("a {} b { color: red }");
    expect(clean(`a { background: image-set([ "/a" ] 1x) } b { color: red }`)).toBe("a {} b { color: red }");
    expect(clean(`a { b: image-set("x" 1x), url(/y) }`)).toBe("a {}");
  });

  it("does not read a reference where the browser would not", () => {
    // In a comment, in a string or selector of its own, or with a comment before the "(".
    expect(clean("a { color: red } /* url(/logout) */ b { color: blue }")).toBe("a { color: red } /* url(/logout) */ b { color: blue }");
    expect(clean("a { color: red } /* url(/logout)")).toBe("a { color: red } /* url(/logout)");
    expect(clean(`a { b: "x(" } c { d: url(/y) }`)).toBe(`a { b: "x(" } c {}`);
    expect(clean(`a[href="url(/x)"] { color: red }`)).toBe(`a[href="url(/x)"] { color: red }`);
    expect(clean("a { background: url/**/(/logout) }")).toBe("a { background: url/**/(/logout) }");
    expect(clean("a { b: image(/logout) } c { b: --x(/logout) }")).toBe("a { b: image(/logout) } c { b: --x(/logout) }");
  });

  it("drops an @import of this site, and only the rule that refers to it in a block", () => {
    expect(clean("@import url(/v1/me); a { color: red }")).toBe("; a { color: red }");
    expect(cleanCss(`@import url("https://cdn.example.net/x.css"); a { color: red }`, PAGE)).toEqual({
      css: `@import url("https://cdn.example.net/x.css"); a { color: red }`,
      remote: true,
    });
    expect(clean("@media (min-width: 1px) { a { b: url(/y) } c { d: e } }")).toBe("@media (min-width: 1px) { a {} c { d: e } }");
    expect(clean("} a { b: url(/x) } }")).toBe("} a {} }");
    expect(clean("a { b: url(/x) ; c: d } } e { f: url(/g) }")).toBe("a {; c: d } } e {}");
  });

  it("is quick on pathological input", () => {
    const inputs = [
      "a{b:url(https://cdn.example.net/x) ".repeat(20_000),
      'a{b:image-set("https://cdn.example.net/x" 1x, '.repeat(20_000),
      "url(" + " ".repeat(200_000),
      "url(" + " ".repeat(200_000) + "x",
      "a{b:url(" + " (".repeat(100_000),
      "image-set(".repeat(50_000) + '"x"'.repeat(50_000),
      "/*".repeat(100_000),
      "\\".repeat(200_000) + "(",
      "\\0".repeat(100_000) + "(",
      '"'.repeat(200_000) + "(",
      "(".repeat(200_000),
      "u\\72l(".repeat(50_000),
    ];
    for (const css of inputs) {
      for (const remotePath of [undefined, REMOTE]) {
        const t = performance.now();
        cleanCss(css, PAGE, remotePath);
        // Far more than any of them needs, as a busy CI machine can take ten times as long.
        expect(performance.now() - t).toBeLessThan(2_000);
      }
    }
  });
});

describe("remoteViaWorker", () => {
  it("reads the URL against the page, as the browser would, and passes it whole in the query", () => {
    expect(remoteViaWorker("https://cdn.example.net/a.png?x=1&y=2#f", PAGE, REMOTE)).toBe(via("https://cdn.example.net/a.png?x=1&y=2#f"));
    expect(remoteViaWorker(" //cdn.example.net/a b.png ", PAGE, REMOTE)).toBe(via("https://cdn.example.net/a%20b.png"));
    expect(remoteViaWorker("http://CDN.example.net/a.png", PAGE, REMOTE)).toBe(via("http://cdn.example.net/a.png"));
    expect(remoteViaWorker("https://cdn.example.net/a.png", PAGE, REMOTE)).toBe(
      "https://mail.example.com/v1/mailboxes/mb1/remote?url=https%3A%2F%2Fcdn.example.net%2Fa.png",
    );
  });
});

describe("cssString", () => {
  it("escapes what would end the string or the line", () => {
    expect(cssString("https://a.example/x")).toBe(`"https://a.example/x"`);
    expect(cssString(`a"b\\c`)).toBe(`"a\\"b\\\\c"`);
    expect(cssString("a\nb\x7f")).toBe(`"a\\a b\\7f "`);
  });
});

describe("cleanCss with remote content allowed", () => {
  const png = "https://cdn.example.net/a.png";

  it("loads a remote url() through the Worker, quoted or not, written in any case", () => {
    expect(rewrite(`a { background: url(${png}) no-repeat }`)).toEqual({ css: `a { background: url("${via(png)}") no-repeat }`, remote: true });
    expect(rewrite(`a { background: url( '${png}' ) }`).css).toBe(`a { background: url( "${via(png)}" ) }`);
    expect(rewrite(`background: URL(//cdn.example.net/a.png)`).css).toBe(`background: url("${via(png)}")`);
    expect(rewrite(`background: u\\72l(${png})`).css).toBe(`background: url("${via(png)}")`);
    expect(rewrite(`background: url(https://cdn\\2e example.net/a\\).png)`).css).toBe(`background: url("${via("https://cdn.example.net/a).png")}")`);
  });

  it("loads the strings of image-set() and the like through the Worker, but not their type()", () => {
    expect(rewrite(`b: image-set("${png}" type("image/png") 1x, url(${png}) 2x)`).css).toBe(
      `b: image-set("${via(png)}" type("image/png") 1x, url("${via(png)}") 2x)`,
    );
    expect(rewrite(`b: -webkit-cross-fade('${png}', "data:image/png;base64,AAAA", 50%)`).css).toBe(
      `b: -webkit-cross-fade("${via(png)}", "data:image/png;base64,AAAA", 50%)`,
    );
  });

  it("still drops what refers to this site, and keeps what loads nothing", () => {
    expect(rewrite(`a { b: url(${png}) url(/logout) } c { d: url(${png}) }`).css).toBe(`a {} c { d: url("${via(png)}") }`);
    expect(rewrite(`a { b: url(data:image/png;base64,AAAA) }`)).toEqual({ css: "a { b: url(data:image/png;base64,AAAA) }", remote: false });
    expect(rewrite(`a[href="url(${png})"] { color: red } /* url(${png}) */`).css).toBe(`a[href="url(${png})"] { color: red } /* url(${png}) */`);
  });

  it("keeps the rest of a style attribute or block around a rewritten URL", () => {
    expect(rewrite(`color: red; background: url(${png}); margin: 0`).css).toBe(`color: red; background: url("${via(png)}"); margin: 0`);
    expect(rewrite(`@media (min-width: 1px) { a { b: url(${png}) } } c { d: e }`).css).toBe(
      `@media (min-width: 1px) { a { b: url("${via(png)}") } } c { d: e }`,
    );
    expect(rewrite(`a { b: url(${png}) ; c: d } } e { f: url(${png}) }`).css).toBe(`a { b: url("${via(png)}") ; c: d } } e { f: url("${via(png)}") }`);
  });

  it("leaves fonts in @font-face to load directly", () => {
    const font = "@font-face { font-family: x; src: url(https://fonts.example.net/x.woff2) format('woff2') }";
    expect(rewrite(font)).toEqual({ css: font, remote: true });
    expect(rewrite(`@FONT-FACE{src:url("https://fonts.example.net/x.woff2")}`).css).toBe(`@FONT-FACE{src:url("https://fonts.example.net/x.woff2")}`);
    const nested = `@media screen { @font-face { src: url(https://fonts.example.net/x.woff2) } a { b: url(${png}) } }`;
    expect(rewrite(nested).css).toBe(`@media screen { @font-face { src: url(https://fonts.example.net/x.woff2) } a { b: url("${via(png)}") } }`);
    // Only a rule whose prelude starts with @font-face is one, as the browser reads it.
    expect(rewrite(`a @font-face { b: url(${png}) }`).css).toBe(`a @font-face { b: url("${via(png)}") }`);
    expect(rewrite(`@font-face { src: url(/x.woff2) }`).css).toBe("@font-face {}");
  });

  it("does not rewrite a string a line break cut short, which loads nothing", () => {
    expect(rewrite(`a { b: image-set("${png}\n 1x) }`).css).toBe(`a { b: image-set("${png}\n 1x) }`);
  });

  it("puts the URL in a string that cannot end early", () => {
    // The CSS string decodes to https://cdn.example.net/a"b\c);d
    const css = rewrite(`a { b: url("https://cdn.example.net/a\\"b\\\\c);d") }`).css;
    expect(css).toBe(`a { b: url("${via(new URL('https://cdn.example.net/a"b\\c);d').href)}") }`);
    expect(css).not.toContain(`"b`);
  });
});

describe("cleanCss with the message's own attachments", () => {
  const ATTACHMENTS = "/v1/mailboxes/mb1/messages/m1/attachments";
  const cidUrl = (cid: string) => (cid.toLowerCase().startsWith("bg") ? `${ATTACHMENTS}/2?inline=1` : null);
  const own = (css: string, remotePath?: string) => cleanCss(css, PAGE, remotePath, cidUrl).css;

  it("loads a cid: image from the attachment, in url() and in a string", () => {
    expect(own("td { background: url(cid:bg@x) no-repeat }")).toBe(`td { background: url("${ATTACHMENTS}/2?inline=1") no-repeat }`);
    expect(own(`td { background: url( "CID:BG@x" ) }`)).toBe(`td { background: url( "${ATTACHMENTS}/2?inline=1" ) }`);
    expect(own(`td { background: image-set('cid:bg@x' 1x) }`)).toBe(`td { background: image-set("${ATTACHMENTS}/2?inline=1" 1x) }`);
  });

  it("leaves one that names no attachment, and every one without a resolver", () => {
    expect(own("td { background: url(cid:gone@x) }")).toBe("td { background: url(cid:gone@x) }");
    expect(clean("td { background: url(cid:bg@x) }")).toBe("td { background: url(cid:bg@x) }");
  });

  it("leaves a font as written: an attachment is served as a picture only", () => {
    const css = "@font-face { font-family: f; src: url(cid:bg@x) }";
    expect(own(css)).toBe(css);
  });

  it("rewrites it next to a remote image, each to its own place", () => {
    const css = `td { background: url(cid:bg@x), url(${"https://cdn.example.net/a.png"}) }`;
    expect(own(css, REMOTE)).toBe(`td { background: url("${ATTACHMENTS}/2?inline=1"), url("${via("https://cdn.example.net/a.png")}") }`);
    expect(cleanCss(css, PAGE, REMOTE, cidUrl).remote).toBe(true);
    expect(cleanCss("td { background: url(cid:bg@x) }", PAGE, undefined, cidUrl).remote).toBe(false);
  });

  it("still drops a declaration that also refers to this site", () => {
    expect(own("td { background: url(cid:bg@x), url(/cdn-cgi/access/logout); color: red }")).toBe("td {; color: red }");
  });
});

describe("shownCids", () => {
  it("finds the content IDs HTML shows, as attachments write them", () => {
    const html = `<img src="cid:Logo@Example.com"><img src='CID:photo%40x.test'><td style="background:url(cid:bg@x)"><td style="background:url(&quot;cid:tile@x&quot;)"><img src="cid:a&amp;b@x">`;
    expect(shownCids(html)).toEqual(new Set(["logo@example.com", "photo@x.test", "bg@x", "tile@x", "a&b@x"]));
  });

  it("reads an ID with spaces and brackets to the end of its attribute", () => {
    expect(shownCids(`<img src="cid:Scan (1).png"><img src='cid:b (2).png'>`)).toEqual(new Set(["scan (1).png", "b (2).png"]));
  });

  it("does not count an attachment the HTML only links to, which shows nothing", () => {
    const html = `<a href="cid:report@x">The report</a><a HREF = 'cid:Notes@x'>Notes</a><area href=cid:map@x><a href="cid:logo@x"><img src="cid:logo@x"></a>`;
    expect(shownCids(html)).toEqual(new Set(["logo@x"]));
    expect(linkedCids(html)).toEqual(new Set(["report@x", "notes@x", "map@x"]));
    expect(linkedCids(`<img src="cid:logo@x">`)).toEqual(new Set());
  });

  it("takes a malformed percent-encoding as it is, and finds none in other HTML", () => {
    expect(shownCids(`<img src="cid:50%off">`)).toEqual(new Set(["50%off"]));
    expect(shownCids("<p>No pictures</p>")).toEqual(new Set());
  });
});
