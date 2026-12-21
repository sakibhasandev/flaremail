// The MIME reader on tricky input: address lists, dates with comments, multipart
// delimiters and the part tree, pinned exactly so that a change to the parser shows.

import { describe, expect, it } from "vitest";
import type { MimePart } from "@flaremail/api";
import { parseAddressList, parseDate, parseMessage, splitMultipart } from "@flaremail/core/mail/mime";
import { mime } from "./helpers";

describe("address lists", () => {
  it("reads quoted names, escapes and comments", () => {
    expect(parseAddressList('"Smith, John" <john@x.test>, Jane Roe <jane@y.test>')).toEqual([
      { name: "Smith, John", address: "john@x.test" },
      { name: "Jane Roe", address: "jane@y.test" },
    ]);
    expect(parseAddressList('"a\\"b \\\\ c" <q@x.test>')).toEqual([{ name: 'a"b \\ c', address: "q@x.test" }]);
    // Without angle brackets, a comment is the name, nested comments and escapes included.
    expect(parseAddressList("bob@x.test (Bob (the) Builder)")).toEqual([{ name: "Bob (the) Builder", address: "bob@x.test" }]);
    expect(parseAddressList("(a\\)b) c@d.test")).toEqual([{ name: "a)b", address: "c@d.test" }]);
    expect(parseAddressList("(just a comment)")).toEqual([]);
    expect(parseAddressList("Alice\r\n\t<a@x.test>")).toEqual([{ name: "Alice", address: "a@x.test" }]);
  });

  it("keeps groups, closed or not, and skips empty entries", () => {
    expect(parseAddressList('Team: a@x.test, "B" <b@x.test>;, c@z.test')).toEqual([
      {
        name: "Team",
        address: "",
        group: [
          { name: null, address: "a@x.test" },
          { name: "B", address: "b@x.test" },
        ],
      },
      { name: null, address: "c@z.test" },
    ]);
    expect(parseAddressList("Undisclosed recipients:;")).toEqual([{ name: "Undisclosed recipients", address: "", group: [] }]);
    expect(parseAddressList("Open: a@x.test, b@x.test")).toEqual([
      {
        name: "Open",
        address: "",
        group: [
          { name: null, address: "a@x.test" },
          { name: null, address: "b@x.test" },
        ],
      },
    ]);
    expect(parseAddressList("G: (one) x@y.test (two);")).toEqual([{ name: "G", address: "", group: [{ name: "one", address: "x@y.test" }] }]);
    expect(parseAddressList("a@x.test,, ,b@x.test")).toEqual([
      { name: null, address: "a@x.test" },
      { name: null, address: "b@x.test" },
    ]);
  });

  it("decodes encoded words, drops source routes and the spaces inside a bare address", () => {
    expect(parseAddressList("=?UTF-8?B?QsO2Yg==?= =?UTF-8?Q?_J=C3=B6?= <bob@x.test>")).toEqual([{ name: "Böb Jö", address: "bob@x.test" }]);
    expect(parseAddressList("<@a.test,@b.test:user@host.test>")).toEqual([{ name: null, address: "user@host.test" }]);
    expect(parseAddressList("john . doe @ x . test")).toEqual([{ name: null, address: "john.doe@x.test" }]);
    expect(parseAddressList('"quoted local"@x.test')).toEqual([{ name: null, address: '"quotedlocal"@x.test' }]);
    expect(parseAddressList('"" <>')).toEqual([{ name: null, address: "" }]);
  });

  it("reads what it can of quotes, comments and brackets that are never closed", () => {
    expect(parseAddressList('unterminated "quote')).toEqual([{ name: null, address: 'unterminated"quote"' }]);
    expect(parseAddressList("unclosed (comment")).toEqual([{ name: "comment", address: "unclosed" }]);
    expect(parseAddressList("Unclosed <angle@x.test")).toEqual([{ name: "Unclosed", address: "angle@x.test" }]);
    expect(parseAddressList("back\\")).toEqual([{ name: null, address: "back\\" }]);
    expect(parseAddressList('"trailing\\')).toEqual([{ name: null, address: '"trailing\\"' }]);
    expect(parseAddressList("(c\\")).toEqual([]);
  });
});

describe("dates", () => {
  const at = Date.UTC(2026, 11, 7, 16);

  it("leave out comments, nested and unclosed ones too", () => {
    expect(parseDate("Mon, 07 Dec 2026 16:00:00 +0000")).toBe(at);
    expect(parseDate("Mon, 07 Dec 2026 16:00:00 +0000 (UTC)")).toBe(at);
    expect(parseDate("Mon, 07 Dec 2026 (a (nested) comment) 16:00:00 +0000")).toBe(at);
    expect(parseDate("Mon, 07 Dec 2026 16:00:00 +0000 (unclosed")).toBe(at);
  });

  it("are null when nothing readable is left", () => {
    expect(parseDate("(only a comment)")).toBeNull();
    expect(parseDate("Mon, 07 Dec 2026 16:00:00 +0000 )")).toBeNull();
    expect(parseDate("")).toBeNull();
    expect(parseDate(null)).toBeNull();
  });
});

describe("multipart delimiters", () => {
  const split = (text: string, start?: number, end?: number) => {
    const buf = new TextEncoder().encode(text);
    const ranges = splitMultipart(buf, start ?? 0, end ?? buf.length, "b");
    return { ranges, texts: ranges.map((r) => new TextDecoder().decode(buf.subarray(r.start, r.end))) };
  };

  it("leave out the preamble, the epilogue and the line break before each delimiter", () => {
    expect(split("preamble\r\n--b\r\nA: 1\r\n\r\none\r\n--b\r\n\r\ntwo\r\n--b--\r\nepilogue")).toEqual({
      ranges: [
        { start: 15, end: 26 },
        { start: 33, end: 38 },
      ],
      texts: ["A: 1\r\n\r\none", "\r\ntwo"],
    });
    expect(split("--b\nfirst\n--b\nsecond\n--b--\n").texts).toEqual(["first", "second"]);
    expect(split("--b\r\n--b\r\n\r\n--b--").ranges).toEqual([
      { start: 5, end: 5 },
      { start: 10, end: 10 },
    ]);
  });

  it("allow white space after a delimiter, but not other text", () => {
    expect(split("--b \t\r\nkept\r\n--b\r\n")).toEqual({
      ranges: [
        { start: 7, end: 11 },
        { start: 18, end: 18 },
      ],
      texts: ["kept", ""],
    });
    // `--bx` is not this boundary; `--b--` closes even with text after it.
    expect(split("--b\r\nx\r\n--bx\r\nstill x\r\n--b--garbage\r\nafter").texts).toEqual(["x\r\n--bx\r\nstill x"]);
    expect(split("--b-\r\nnot a close\r\n--b--").ranges).toEqual([]);
  });

  it("run the last part to the end without a closing delimiter, and look only within the range", () => {
    expect(split("--b").ranges).toEqual([{ start: 3, end: 3 }]);
    expect(split("no delimiters\r\nat all").ranges).toEqual([]);
    expect(split("xx--b\r\nA\r\n--b--\r\nyy", 2, 15)).toEqual({ ranges: [{ start: 7, end: 8 }], texts: ["A"] });
  });
});

/** Each part as `number type/subtype [header_start,body_start,body_end] lines=n`, indented by depth. */
function outline(p: MimePart, depth = 0): string[] {
  const line = `${"  ".repeat(depth)}${p.part || "(root)"} ${p.type}/${p.subtype} [${p.header_start},${p.body_start},${p.body_end}] lines=${p.lines}`;
  const kids = (p.parts ?? []).flatMap((c) => outline(c, depth + 1));
  const inner = p.message ? outline(p.message.structure, depth + 1) : [];
  return [line, ...kids, ...inner];
}

const structure = (lines: string[]) => parseMessage(mime(lines)).structure;

describe("the part tree", () => {
  it("numbers nested multiparts and attached messages the way IMAP does, with exact offsets", () => {
    const tree = structure([
      "From: a@x.test",
      'Content-Type: multipart/mixed; boundary="outer"',
      "",
      "--outer",
      'Content-Type: multipart/alternative; boundary="inner"',
      "",
      "--inner",
      "Content-Type: text/plain",
      "",
      "Hi",
      "--inner",
      "Content-Type: text/html; charset=utf-8",
      "",
      "<p>Hi</p>",
      "--inner--",
      "--outer",
      "Content-Type: message/rfc822",
      "",
      "Subject: inner",
      "From: Inner <in@x.test>",
      'Content-Type: multipart/mixed; boundary="deep"',
      "",
      "--deep",
      "",
      "deep text",
      "--deep",
      "Content-Type: image/png",
      "",
      "PNG",
      "--deep--",
      "--outer",
      "Content-Type: application/pdf",
      "",
      "PDF",
      "--outer--",
      "",
    ]);
    expect(outline(tree)).toEqual([
      "(root) multipart/mixed [0,67,508] lines=null",
      "  1 multipart/alternative [76,133,245] lines=null",
      "    1.1 text/plain [142,170,172] lines=1",
      "    1.2 text/html [183,225,234] lines=1",
      "  2 message/rfc822 [256,288,448] lines=12",
      "    2 multipart/mixed [288,379,448] lines=null",
      "      2.1 text/plain [387,389,398] lines=1",
      "      2.2 image/png [408,435,438] lines=null",
      "  3 application/pdf [459,492,495] lines=null",
    ]);
    expect(tree.parts![1]!.message!.envelope.from).toEqual([{ name: "Inner", address: "in@x.test" }]);
    expect(tree.parts![0]!.parts![0]!.params).toEqual({ charset: "us-ascii" });
  });

  it("gives a multipart without a boundary or without parts one empty text part", () => {
    expect(outline(structure(["Content-Type: multipart/mixed", "", "body"]))).toEqual([
      "(root) multipart/mixed [0,33,37] lines=null",
      "  1 text/plain [33,33,33] lines=0",
    ]);
    const empty = structure(['Content-Type: multipart/mixed; boundary="b"', "", "just a preamble"]);
    expect(outline(empty)).toEqual(["(root) multipart/mixed [0,47,62] lines=null", "  1 text/plain [47,47,47] lines=0"]);
    expect(empty.parts![0]).toEqual({
      part: "1",
      type: "text",
      subtype: "plain",
      params: { charset: "us-ascii" },
      id: null,
      description: null,
      encoding: "7bit",
      size: 0,
      lines: 0,
      md5: null,
      disposition: null,
      language: null,
      location: null,
      header_start: 47,
      body_start: 47,
      body_end: 47,
    });
  });

  it("reads a digest's parts as messages unless they say otherwise, and message/global as a message", () => {
    const digest = ['Content-Type: multipart/digest; boundary="d"', "", "--d", "", "Subject: one", "", "1", "--d", "Content-Type: text/plain", "", "2", "--d--"];
    expect(outline(structure(digest))).toEqual([
      "(root) multipart/digest [0,48,115] lines=null",
      "  1 message/rfc822 [53,55,72] lines=3",
      "    1.1 text/plain [55,71,72] lines=1",
      "  2 text/plain [79,107,108] lines=1",
    ]);
    expect(outline(structure(["Content-Type: message/global", "", "Subject: g", "", "body"]))).toEqual([
      "1 message/global [0,32,50] lines=3",
      "  1.1 text/plain [32,46,50] lines=1",
    ]);
  });

  it("reads a Content-Type that names no type as text/plain without its parameters", () => {
    const notAType = structure(["Content-Type: text; charset=utf-8", "", "body"]);
    expect(outline(notAType)).toEqual(["1 text/plain [0,37,41] lines=1"]);
    expect(notAType.params).toEqual({ charset: "us-ascii" });
    expect(outline(structure(["Content-Type: foo/", "", "body"]))).toEqual(["1 text/plain [0,22,26] lines=1"]);
    expect(outline(structure(["Subject: s", "", "line 1", "line 2"]))).toEqual(["1 text/plain [0,14,28] lines=2"]);
  });

  it("reads a part's header fields", () => {
    const leaf = structure([
      'Content-Type: application/octet-stream; name*0="re"; name*1="port.pdf"',
      "Content-Disposition: ATTACHMENT; filename*=UTF-8''r%C3%A9sum%C3%A9.pdf; size=3",
      "Content-Language: en, fr ,,",
      "Content-Description: =?UTF-8?Q?r=C3=A9sum=C3=A9?=",
      "Content-ID: <cid1@x.test>",
      "Content-Transfer-Encoding: BASE64",
      "Content-MD5: abc",
      "Content-Location: http://x.test/y",
      "",
      "QUJD",
    ]);
    expect(leaf).toEqual({
      part: "1",
      type: "application",
      subtype: "octet-stream",
      params: { name: "report.pdf" },
      id: "<cid1@x.test>",
      description: "résumé",
      encoding: "base64",
      size: 4,
      lines: null,
      md5: "abc",
      disposition: { value: "attachment", params: { size: "3", filename: "résumé.pdf" } },
      language: ["en", "fr"],
      location: "http://x.test/y",
      header_start: 0,
      body_start: 349,
      body_end: 353,
    });
    const blank = structure(["Content-Transfer-Encoding:  ", "Content-Type: text/plain; charset=utf-8", "", "x"]);
    expect(blank.encoding).toBe("7bit");
    expect(blank.params).toEqual({ charset: "utf-8" });
  });

  it("stops descending at 24 levels and 1000 parts", () => {
    const deep: string[] = [];
    for (let d = 0; d < 30; d++) deep.push(`Content-Type: multipart/mixed; boundary="d${d}"`, "", `--d${d}`);
    deep.push("Content-Type: text/plain", "", "leaf");
    let p = structure(deep);
    let depth = 0;
    while (p.parts) {
      p = p.parts[0]!;
      depth++;
    }
    expect([depth, p.part, p.type, p.subtype, p.size]).toEqual([25, Array(25).fill("1").join("."), "text", "plain", 0]);

    const wide = ['Content-Type: multipart/mixed; boundary="w"', ""];
    for (let k = 0; k < 1100; k++) wide.push("--w", "", `p${k}`);
    wide.push("--w--");
    const parts = structure(wide).parts!;
    expect(parts).toHaveLength(999);
    expect(parts.at(-1)!.part).toBe("999");
  });
});
