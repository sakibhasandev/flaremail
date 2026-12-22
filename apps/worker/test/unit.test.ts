// Pure functions: MIME parsing, UID sets, search queries, addresses, junk checks.

import { describe, expect, it } from "vitest";
import { buildEnvelope, decodeWords, parseAddressList, parseHeaderFields, parseMessage } from "@flaremail/core/mail/mime";
import { junkFromAuthResults, readAuthResults } from "@flaremail/core/mail/auth-results";
import { categorize } from "@flaremail/core/mail/categories";
import { findUnsubscribe, parseMailto } from "@flaremail/core/mail/unsubscribe";
import { composeMessage, encodeHeaderText } from "@flaremail/core/mail/compose";
import { makeSnippet } from "@flaremail/core/mail/content";
import { formatUidSet, inRanges, parseUidSet } from "@flaremail/core/lib/uidset";
import { deliveryAddress, normalizeAddress } from "@flaremail/core/lib/address";
import { buildFtsQuery, findSearchFolder, parseSearchQuery, timeRange } from "@flaremail/core/mailbox/search-query";
import { threadSubject } from "@flaremail/core/mailbox/writer";
import { mime } from "./helpers";

const text = (buf: Uint8Array, start: number, end: number) => new TextDecoder().decode(buf.subarray(start, end));

describe("MIME structure", () => {
  const raw = mime([
    "From: =?UTF-8?B?QsO2Yg==?= <bob@sender.test>",
    "To: Alice <alice@example.com>, Undisclosed recipients:;",
    "Subject: =?UTF-8?Q?Quarterly_r=C3=A9port?=",
    "Message-ID: <m1@sender.test>",
    "Date: Mon, 07 Dec 2026 16:00:00 +0000",
    "MIME-Version: 1.0",
    'Content-Type: multipart/mixed; boundary="outer"',
    "",
    "preamble",
    "--outer",
    'Content-Type: multipart/alternative; boundary="inner"',
    "",
    "--inner",
    "Content-Type: text/plain; charset=utf-8",
    "",
    "Hello Alice",
    "--inner",
    "Content-Type: text/html; charset=utf-8",
    "",
    "<p>Hello Alice</p>",
    "--inner--",
    "--outer",
    "Content-Type: application/pdf; name=\"r.pdf\"",
    "Content-Disposition: attachment; filename*=UTF-8''r%C3%A9port.pdf",
    "Content-Transfer-Encoding: base64",
    "",
    "JVBERi0xLjQK",
    "--outer",
    "Content-Type: message/rfc822",
    "",
    "From: dave@other.test",
    "Subject: inner",
    "Content-Type: text/plain",
    "",
    "nested body",
    "--outer--",
    "",
  ]);
  const parsed = parseMessage(raw);
  const s = parsed.structure;

  it("numbers parts the way IMAP does", () => {
    expect(s.type).toBe("multipart");
    expect(s.part).toBe("");
    expect(s.parts?.map((p) => p.part)).toEqual(["1", "2", "3"]);
    expect(s.parts?.[0]?.parts?.map((p) => `${p.part} ${p.type}/${p.subtype}`)).toEqual(["1.1 text/plain", "1.2 text/html"]);
    const nested = s.parts?.[2];
    expect(nested?.type).toBe("message");
    expect(nested?.message?.envelope.subject).toBe("inner");
    expect(nested?.message?.structure.part).toBe("3.1");
  });

  it("records byte offsets that cut out each part exactly", () => {
    const plain = s.parts![0]!.parts![0]!;
    expect(text(raw, plain.body_start, plain.body_end)).toBe("Hello Alice");
    const pdf = s.parts![1]!;
    expect(text(raw, pdf.body_start, pdf.body_end)).toBe("JVBERi0xLjQK");
    expect(text(raw, pdf.header_start, pdf.body_start)).toContain("Content-Disposition: attachment");
    expect(pdf.disposition?.params.filename).toBe("réport.pdf");
    expect(pdf.encoding).toBe("base64");
  });

  it("decodes the envelope, including groups and encoded words", () => {
    const env = parsed.envelope;
    expect(env.subject).toBe("Quarterly réport");
    expect(env.from[0]).toEqual({ name: "Böb", address: "bob@sender.test" });
    expect(env.sender).toEqual(env.from);
    expect(env.to[0]?.address).toBe("alice@example.com");
    expect(env.to[1]?.name).toBe("Undisclosed recipients");
    expect(env.to[1]?.group).toEqual([]);
    expect(env.message_id).toBe("<m1@sender.test>");
  });

  it("handles a message without a body", () => {
    const p = parseMessage(mime(["Subject: empty", ""]));
    expect(p.structure.type).toBe("text");
    expect(p.structure.size).toBe(0);
  });
});

describe("headers", () => {
  it("decodes adjacent encoded words without the space between them", () => {
    expect(decodeWords("=?UTF-8?Q?a?= =?UTF-8?Q?b?=")).toBe("ab");
    expect(decodeWords("plain =?ISO-8859-1?Q?caf=E9?=")).toBe("plain café");
  });

  it("parses address lists with quotes and comments", () => {
    const list = parseAddressList('"Smith, Jo" <jo@x.test>, plain@y.test (comment)');
    expect(list.map((a) => a.address)).toEqual(["jo@x.test", "plain@y.test"]);
    expect(list[0]?.name).toBe("Smith, Jo");
  });

  it("encodes non-ASCII header text so it round-trips", () => {
    const encoded = encodeHeaderText("Réunion à 10h");
    expect(encoded).toMatch(/^=\?UTF-8\?B\?/);
    expect(decodeWords(encoded)).toBe("Réunion à 10h");
  });
});

describe("composed messages", () => {
  it("parse back to what was composed", () => {
    const raw = composeMessage({
      from: { name: "Alice", address: "alice@example.com" },
      to: [{ name: null, address: "bob@sender.test" }],
      cc: [],
      bcc: [{ name: null, address: "secret@hidden.test" }],
      replyTo: null,
      subject: "Héllo",
      text: "line one\nline two",
      html: "<p>hi</p>",
      inReplyTo: "<m1@sender.test>",
      references: ["<m0@sender.test>", "<m1@sender.test>"],
      attachments: [{ filename: "a.txt", contentType: "text/plain", content: new TextEncoder().encode("abc") }],
      messageId: "<new@example.com>",
    });
    const parsed = parseMessage(raw);
    expect(parsed.envelope.subject).toBe("Héllo");
    expect(parsed.envelope.in_reply_to).toBe("<m1@sender.test>");
    expect(parsed.envelope.bcc[0]?.address).toBe("secret@hidden.test");
    expect(parsed.structure.subtype).toBe("mixed");
    const att = parsed.structure.parts?.find((p) => p.disposition?.value === "attachment");
    expect(att?.params.name ?? att?.disposition?.params.filename).toBe("a.txt");
  });

  it("put inline images beside the HTML in multipart/related", () => {
    const raw = composeMessage({
      from: { name: null, address: "alice@example.com" },
      to: [{ name: null, address: "bob@sender.test" }],
      cc: [],
      bcc: [],
      replyTo: null,
      subject: "Logo",
      text: "See the logo.",
      html: '<p>See the logo.</p><img src="cid:logo@x">',
      inReplyTo: null,
      attachments: [
        { filename: "logo.png", contentType: "image/png", content: new Uint8Array([1, 2, 3]), disposition: "inline", contentId: "logo@x" },
        { filename: "a.txt", contentType: "text/plain", content: new TextEncoder().encode("abc") },
      ],
      messageId: "<logo@example.com>",
    });
    const root = parseMessage(raw).structure;
    expect(root.subtype).toBe("mixed");
    const related = root.parts?.[0];
    expect(related?.subtype).toBe("related");
    expect(related?.parts?.map((p) => `${p.type}/${p.subtype}`)).toEqual(["multipart/alternative", "image/png"]);
    expect(related?.parts?.[1]?.id).toBe("<logo@x>");
    expect(root.parts?.[1]?.disposition?.value).toBe("attachment");
  });
});

describe("Cloudflare authentication results", () => {
  const fields = (...values: string[]) => parseHeaderFields(values.map((v) => `Authentication-Results: ${v}\r\n`).join(""));

  it("trusts only the first field, and only Cloudflare's", () => {
    expect(readAuthResults(fields("evil.test; dmarc=pass", "mx.cloudflare.net; dmarc=fail"), "mx.cloudflare.net")).toBeNull();
    expect(readAuthResults(fields("mx.cloudflare.net; spf=pass smtp.mailfrom=x; dkim=fail; dkim=pass; dmarc=pass"), "mx.cloudflare.net")).toEqual({
      spf: "pass",
      dkim: "pass",
      dmarc: "pass",
      mailed_by: "x",
      signed_by: null,
    });
  });

  it("says which domains passed SPF and DKIM", () => {
    const header =
      "mx.cloudflare.net; dkim=fail header.d=evil.test; dkim=pass header.d=LinkedIn.com header.s=s1 header.b=abc;" +
      " spf=pass (mx.cloudflare.net: domain of bounce@bounce.linkedin.com designates 1.2.3.4 as permitted sender) smtp.mailfrom=bounce@bounce.linkedin.com;" +
      " dmarc=pass header.from=linkedin.com";
    expect(readAuthResults(fields(header), "mx.cloudflare.net")).toMatchObject({ mailed_by: "bounce.linkedin.com", signed_by: "linkedin.com" });
    expect(readAuthResults(fields("mx.cloudflare.net; spf=fail smtp.mailfrom=a@b.test; dkim=pass header.i=@c.test"), "mx.cloudflare.net")).toMatchObject({
      mailed_by: null,
      signed_by: "c.test",
    });
  });

  it("sends DMARC failures and unsigned SPF failures to Junk", () => {
    expect(junkFromAuthResults({ spf: "pass", dkim: "pass", dmarc: "fail" }).junk).toBe(true);
    expect(junkFromAuthResults({ spf: "softfail", dkim: null, dmarc: null }).junk).toBe(true);
    expect(junkFromAuthResults({ spf: "fail", dkim: "pass", dmarc: "pass" }).junk).toBe(false);
    expect(junkFromAuthResults(null).junk).toBe(false);
  });

  it("builds envelopes from the headers alone", () => {
    const env = buildEnvelope(parseHeaderFields("From: a@x.test\r\nReply-To: b@x.test\r\n"));
    expect(env.reply_to[0]?.address).toBe("b@x.test");
    expect(env.sender[0]?.address).toBe("a@x.test");
  });
});

describe("UID sets", () => {
  it("parses, merges and expands *", () => {
    expect(parseUidSet("5:3,1,2,9:*", 12)).toEqual([
      [1, 5],
      [9, 12],
    ]);
    expect(parseUidSet("*", 0)).toEqual([[0, 0]]);
    expect(parseUidSet("1:x", 5)).toBeNull();
    expect(parseUidSet("", 5)).toEqual([]);
    expect(inRanges(10, parseUidSet("1:4,10", 20)!)).toBe(true);
  });

  it("formats ascending UIDs compactly", () => {
    expect(formatUidSet([1, 2, 3, 5, 7, 8])).toBe("1:3,5,7:8");
    expect(formatUidSet([])).toBe("");
  });
});

describe("search queries", () => {
  it("maps field prefixes to columns and quotes every token", () => {
    expect(buildFtsQuery("from:bob report")).toBe('sender : ("bob"*) AND ("report"*)');
    expect(buildFtsQuery('subject:"quarterly report"')).toBe('subject : ("quarterly" + "report")');
    expect(buildFtsQuery('x" OR 1')).toBe('(("x"*) OR ("1"*))');
    expect(buildFtsQuery("x or 1")).toBe('("x"*) AND ("or"*) AND ("1"*)');
    expect(buildFtsQuery("  ...  ")).toBeNull();
  });

  it("reads a term named like something every object has as words", () => {
    expect(buildFtsQuery("constructor:foo")).toBe('("constructor"* "foo"*)');
    expect(parseSearchQuery("is:constructor report")).toMatchObject({ is: [], text: "is:constructor report" });
    expect(findSearchFolder([{ name: "constructor", role: null }], { op: "in", name: "constructor" })).toMatchObject({ name: "constructor" });
  });

  it("splits Gmail's narrowing operators from the words", () => {
    expect(parseSearchQuery('label:"City Bank" in:Sent is:starred category:primary from:bob report')).toEqual({
      folders: [
        { op: "label", name: "city-bank" },
        { op: "in", name: "sent" },
      ],
      anywhere: false,
      is: ["starred"],
      categories: ["primary"],
      attachment: false,
      times: [],
      text: "from:bob report",
    });
    // Unknown values stay words, as before.
    expect(parseSearchQuery("is:important category:news in:anywhere")).toMatchObject({ is: [], categories: [], anywhere: true, text: "is:important category:news" });
  });

  it("reads has:attachment and Gmail's date operators, leaving malformed ones as words", () => {
    expect(parseSearchQuery("in:trash has:attachment older_than:7d after:2026/01/31 newer:2026-02-01 before:1767225600 report")).toMatchObject({
      attachment: true,
      times: [
        { op: "older_than", value: "7d" },
        { op: "after", value: "2026/01/31" },
        { op: "after", value: "2026-02-01" },
        { op: "before", value: "1767225600" },
      ],
      text: "report",
    });
    expect(parseSearchQuery("has:drive older_than:soon after:yesterday")).toMatchObject({
      attachment: false,
      times: [],
      text: "has:drive older_than:soon after:yesterday",
    });
    // Days the calendar does not have, as with the day and month swapped.
    expect(parseSearchQuery("after:2026/31/01 before:2026-02-30")).toMatchObject({ times: [], text: "after:2026/31/01 before:2026-02-30" });
    expect(parseSearchQuery("after:2028/2/29").times).toEqual([{ op: "after", value: "2028/2/29" }]);
  });

  it("turns date operators into a range of received times", () => {
    const now = Date.UTC(2026, 11, 11, 12);
    // The latest `after:` and the earliest `before:` win.
    expect(timeRange([{ op: "after", value: "2026/01/31" }, { op: "after", value: "2026/01/01" }, { op: "before", value: "2026/02/01" }], now)).toEqual({
      since: Date.UTC(2026, 0, 31),
      until: Date.UTC(2026, 1, 1),
    });
    // Days start at midnight in the given time zone.
    expect(timeRange([{ op: "after", value: "2026/01/31" }], now, "Asia/Dhaka").since).toBe(Date.UTC(2026, 0, 30, 18));
    expect(timeRange([{ op: "before", value: "2026/07/01" }], now, "America/New_York").until).toBe(Date.UTC(2026, 6, 1, 4));
    // Spans count back from now, months and years by the calendar.
    expect(timeRange([{ op: "older_than", value: "7d" }], now).until).toBe(now - 7 * 86_400_000);
    expect(timeRange([{ op: "newer_than", value: "6m" }], now).since).toBe(Date.UTC(2026, 5, 11, 12));
    expect(timeRange([{ op: "older_than", value: "1y" }], now).until).toBe(Date.UTC(2025, 11, 11, 12));
    expect(timeRange([{ op: "after", value: "1767225600" }], now).since).toBe(1767225600_000);
    expect(timeRange([], now)).toEqual({ since: null, until: null });
    // A month that lacks today's day counts to its last one.
    expect(timeRange([{ op: "newer_than", value: "1m" }], Date.UTC(2026, 2, 31, 12)).since).toBe(Date.UTC(2026, 1, 28, 12));
    expect(timeRange([{ op: "older_than", value: "1y" }], Date.UTC(2028, 1, 29, 12)).until).toBe(Date.UTC(2027, 1, 28, 12));
    expect(timeRange([{ op: "older_than", value: "14m" }], Date.UTC(2026, 0, 31, 12)).until).toBe(Date.UTC(2024, 10, 30, 12));
  });

  it("groups subjects regardless of reply prefixes", () => {
    expect(threadSubject("Re: Fwd: RE[2]: Hello")).toBe("hello");
  });
});

describe("addresses", () => {
  it("delivers plus-addressed mail to the base address", () => {
    expect(deliveryAddress("Alice+news@Example.COM")).toEqual({ local: "alice", domain: "example.com" });
    expect(normalizeAddress("not an address")).toBeNull();
  });

  it("leaves the attribution line and quotes out of snippets", () => {
    expect(makeSnippet("Thanks!\n\nOn Mon, 7 Dec 2026, Bob <bob@x.test> wrote:\n> earlier")).toBe("Thanks!");
    // Cut before an emoji rather than through it.
    expect(makeSnippet(`${"x".repeat(198)}🎉 party`)).toBe(`${"x".repeat(198)}…`);
  });
});

describe("categories", () => {
  const cat = (from: string, subject: string, ...headers: string[]) =>
    categorize({ header: headers.map((h) => `${h}\r\n`).join(""), from, subject });

  it("leaves mail from people, out-of-office replies and bounces in Primary", () => {
    expect(cat("bob@other.test", "Lunch tomorrow?")).toBeNull();
    expect(cat("bob@other.test", "Re: invoice for March")).toBeNull();
    expect(cat("bob@other.test", "Out of office", "Auto-Submitted: auto-replied")).toBeNull();
    expect(cat("mailer-daemon@mx.test", "Undeliverable", "Auto-Submitted: auto-generated")).toBeNull();
  });

  it("knows social networks by the sender's domain", () => {
    expect(cat("notifications-noreply@linkedin.com", "You appeared in 1 searches this week")).toBe("social");
    expect(cat("x@mail.instagram.com", "New follower")).toBe("social");
    expect(cat("x@notlinkedin.com", "Hello")).toBeNull();
  });

  it("tells discussion lists from newsletters", () => {
    expect(cat("dev@lists.test", "[dev] build broken", "List-Id: <dev.lists.test>", "List-Post: <mailto:dev@lists.test>")).toBe("forums");
    expect(cat("news@shop.test", "This week", "List-Id: <news.shop.test>", "List-Post: NO", "List-Unsubscribe: <https://shop.test/u>")).toBe(
      "updates",
    );
  });

  it("sorts automated mail into purchases, promotions and updates", () => {
    expect(cat("no-reply@shop.test", "Your order #1234 has shipped")).toBe("purchases");
    expect(cat("deals@shop.test", "40% off everything this weekend", "List-Unsubscribe: <https://shop.test/u>")).toBe("promotions");
    expect(cat("hello@brand.test", "Our spring collection", "X-Mailer: Mailchimp Mailer")).toBe("promotions");
    expect(cat("alerts@bank.test", "Your statement is ready", "Auto-Submitted: auto-generated")).toBe("updates");
  });
});

describe("unsubscribe links", () => {
  const headers = (...lines: string[]) => parseHeaderFields(lines.join("\r\n") + "\r\n");

  it("reads List-Unsubscribe, with one-click when the sender offers it", () => {
    expect(
      findUnsubscribe(
        headers(
          "List-Unsubscribe: <mailto:leave@list.test?subject=stop>,",
          " <https://list.test/u/abc>",
          "List-Unsubscribe-Post: List-Unsubscribe=One-Click",
        ),
        null,
        null,
      ),
    ).toEqual({ source: "header", url: "https://list.test/u/abc", mailto: "mailto:leave@list.test?subject=stop", one_click: true });
    // One-click needs https, and the Post header.
    expect(findUnsubscribe(headers("List-Unsubscribe: <http://list.test/u>"), null, null)).toMatchObject({ one_click: false, mailto: null });
    expect(findUnsubscribe(headers("List-Unsubscribe: <https://list.test/u>"), null, null)?.one_click).toBe(false);
    expect(findUnsubscribe(headers("List-Unsubscribe: <javascript:alert(1)>"), null, null)).toBeNull();
  });

  it("falls back to a link in the body", () => {
    const html = `<p>Hi</p><a href="https://shop.test/deals">Deals</a>
      <a href='https://shop.test/prefs?u=1&amp;t=2'><span>Unsubscribe</span></a>`;
    expect(findUnsubscribe(headers("Subject: x"), html, null)).toEqual({
      source: "body",
      url: "https://shop.test/prefs?u=1&t=2",
      mailto: null,
      one_click: false,
    });
    // The address can say it when the words do not.
    expect(findUnsubscribe([], `<a href="https://n.test/unsubscribe/9">click here</a>`, null)?.url).toBe("https://n.test/unsubscribe/9");
    expect(findUnsubscribe([], `<a href="javascript:void(0)">Unsubscribe</a>`, null)).toBeNull();
    expect(findUnsubscribe([], null, "To unsubscribe, visit:\nhttps://n.test/stop?id=4\n")?.url).toBe("https://n.test/stop?id=4");
    expect(findUnsubscribe([], "<p>Lunch on Friday?</p>", "Lunch on Friday?")).toBeNull();
  });

  it("reads mailto links", () => {
    expect(parseMailto("mailto:leave%2Bme@list.test?Subject=unsubscribe&body=please")).toEqual({
      to: "leave+me@list.test",
      subject: "unsubscribe",
      body: "please",
    });
    expect(parseMailto("https://list.test")).toBeNull();
    // A plus sign is itself in a mailto: link (RFC 6068), as in a token the list must get back unchanged.
    expect(parseMailto("mailto:leave@list.test?subject=stop%20a+b/c==")?.subject).toBe("stop a+b/c==");
  });
});
