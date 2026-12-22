// htmlToText on comments, hidden elements and stray brackets, closed and not.

import { describe, expect, it } from "vitest";
import { htmlToText } from "@flaremail/core/mail/html";

describe("HTML as text", () => {
  it("drops comments and hidden elements with their content", () => {
    expect(htmlToText("<p>One</p><!-- hidden --><p>Two</p>")).toBe("One\nTwo");
    expect(htmlToText("<script>x()</script >after<style>p{}</STYLE>end")).toBe("after end");
    expect(htmlToText("<head><title>t</title></head><body>b<script>s</script><script>s2</script></body>")).toBe("b");
    // `<scripts>` is not a script element.
    expect(htmlToText("<title>T</title><scripts>k</scripts>")).toBe("k");
  });

  it("reads a comment or hidden element that is never closed as a tag", () => {
    expect(htmlToText("a<!-- never closed <b>b</b>")).toBe("a b");
    expect(htmlToText("<script>never closed <p>still</p>")).toBe("never closed still");
  });

  it("keeps a `<` that starts no tag, breaks lines at block ends and collapses white space", () => {
    expect(htmlToText("1 < 2 <> 3 <")).toBe("1 3 <");
    expect(htmlToText("x<br>y</div>z<h1>h</h1>w&amp;&#x41;")).toBe("x\ny\nz h\nw&A");
    expect(htmlToText("&constructor; &valueOf;")).toBe("&constructor; &valueOf;");
    expect(htmlToText("  spaced \t out  \n\n  lines  ")).toBe("spaced out\nlines");
  });
});
