// Composed messages byte for byte: header order, quoted-printable text, and
// how the text, the HTML and attachments nest.

import { describe, expect, it } from "vitest";
import { composeMessage, type ComposeAttachment, type ComposeInput } from "@flaremail/core/mail/compose";

const HEAD = [
  "From: Alice <alice@example.com>",
  "To: bob@x.test",
  "Subject: Hi",
  "Date: Mon, 07 Dec 2026 10:15:00 +0000",
  "Message-ID: <m@example.com>",
  "MIME-Version: 1.0",
].join("\r\n");

/** The message composed from a fixed From, To, Subject and Date plus `extra`, with each boundary written as BOUNDARY. */
function composed(extra: Partial<ComposeInput>): string {
  const input: ComposeInput = {
    from: { name: "Alice", address: "alice@example.com" },
    to: [{ name: null, address: "bob@x.test" }],
    subject: "Hi",
    messageId: "<m@example.com>",
    date: new Date(Date.UTC(2026, 11, 7, 10, 15)),
    ...extra,
  };
  return new TextDecoder().decode(composeMessage(input)).replace(/fm_[A-Za-z0-9_-]{16}/g, "BOUNDARY");
}

const PLAIN_7BIT = "Content-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: 7bit";
const PLAIN_QP = "Content-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: quoted-printable";

describe("quoted-printable text", () => {
  it("encodes non-ASCII bytes, `=`, and a space or tab that ends a line", () => {
    expect(composed({ text: "Grüße = 100%\tok \nline two\t" })).toBe(
      `${HEAD}\r\n${PLAIN_QP}\r\n\r\nGr=C3=BC=C3=9Fe =3D 100%\tok=20\r\nline two=09\r\n`,
    );
  });

  it("breaks lines longer than 76 characters with soft line breaks, never inside an escape", () => {
    expect(composed({ text: `${"é".repeat(30)} ${"a".repeat(80)}` })).toBe(
      `${HEAD}\r\n${PLAIN_QP}\r\n\r\n` +
        "=C3=A9=C3=A9=C3=A9=C3=A9=C3=A9=C3=A9=C3=A9=C3=A9=C3=A9=C3=A9=C3=A9=C3=A9=C3=\r\n" +
        "=A9=C3=A9=C3=A9=C3=A9=C3=A9=C3=A9=C3=A9=C3=A9=C3=A9=C3=A9=C3=A9=C3=A9=C3=A9=\r\n" +
        "=C3=A9=C3=A9=C3=A9=C3=A9=C3=A9 aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa=\r\n" +
        `${"a".repeat(36)}\r\n`,
    );
    // An ASCII line longer than 998 characters is encoded too.
    const long = composed({ text: "x".repeat(1000) });
    expect(long.startsWith(`${HEAD}\r\n${PLAIN_QP}\r\n\r\n${"x".repeat(75)}=\r\n${"x".repeat(75)}=\r\n`)).toBe(true);
    expect(long.endsWith(`=\r\n${"x".repeat(25)}\r\n`)).toBe(true);
  });

  it("is not used for ASCII text, whose line ends become CRLF", () => {
    expect(composed({ text: "one\r\ntwo\rthree\n" })).toBe(`${HEAD}\r\n${PLAIN_7BIT}\r\n\r\none\r\ntwo\r\nthree\r\n\r\n`);
  });
});

describe("message bodies", () => {
  it("are one part for HTML alone, an empty text part for neither, and multipart/alternative for both", () => {
    expect(composed({ html: "<p>é</p>" })).toBe(
      `${HEAD}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\n<p>=C3=A9</p>\r\n`,
    );
    expect(composed({})).toBe(`${HEAD}\r\n${PLAIN_7BIT}\r\n\r\n\r\n`);
    expect(composed({ text: "plain", html: "<p>html</p>" })).toBe(
      `${HEAD}\r\nContent-Type: multipart/alternative; boundary="BOUNDARY"\r\n\r\n` +
        `--BOUNDARY\r\n${PLAIN_7BIT}\r\n\r\nplain\r\n` +
        "--BOUNDARY\r\nContent-Type: text/html; charset=utf-8\r\nContent-Transfer-Encoding: 7bit\r\n\r\n<p>html</p>\r\n" +
        "--BOUNDARY--\r\n",
    );
  });

  const image: ComposeAttachment = { filename: "logo.png", contentType: "image/png", content: new TextEncoder().encode("PNG"), disposition: "inline", contentId: "<logo@x>" };
  const IMAGE_PART =
    'Content-Type: image/png; name="logo.png"\r\nContent-Disposition: inline; filename="logo.png"\r\nContent-Transfer-Encoding: base64\r\nContent-ID: <logo@x>\r\n\r\nUE5H';

  it("attach an inline image to a message without HTML in multipart/mixed", () => {
    expect(composed({ text: "t", attachments: [image] })).toBe(
      `${HEAD}\r\nContent-Type: multipart/mixed; boundary="BOUNDARY"\r\n\r\n` +
        `--BOUNDARY\r\n${PLAIN_7BIT}\r\n\r\nt\r\n` +
        `--BOUNDARY\r\n${IMAGE_PART}\r\n` +
        "--BOUNDARY--\r\n",
    );
  });

  it("put the HTML's images in multipart/related, inside multipart/mixed with the other attachments", () => {
    const pdf: ComposeAttachment = { filename: "résumé.pdf", contentType: "application/pdf", content: new TextEncoder().encode("PDF") };
    expect(composed({ html: "<img src=cid:logo@x>", attachments: [image, pdf] })).toBe(
      `${HEAD}\r\nContent-Type: multipart/mixed; boundary="BOUNDARY"\r\n\r\n` +
        '--BOUNDARY\r\nContent-Type: multipart/related; boundary="BOUNDARY"\r\n\r\n' +
        "--BOUNDARY\r\nContent-Type: text/html; charset=utf-8\r\nContent-Transfer-Encoding: 7bit\r\n\r\n<img src=cid:logo@x>\r\n" +
        `--BOUNDARY\r\n${IMAGE_PART}\r\n` +
        "--BOUNDARY--\r\n" +
        "--BOUNDARY\r\nContent-Type: application/pdf; name*=UTF-8''r%C3%A9sum%C3%A9.pdf\r\n" +
        "Content-Disposition: attachment; filename*=UTF-8''r%C3%A9sum%C3%A9.pdf\r\nContent-Transfer-Encoding: base64\r\n\r\nUERG\r\n" +
        "--BOUNDARY--\r\n",
    );
  });
});

describe("message headers", () => {
  it("come in a fixed order, encoded where needed and with line breaks taken out of written values", () => {
    const message = composed({
      cc: [{ name: "Bob, Jr.", address: "c@x.test" }],
      bcc: [{ name: "Jöhn", address: "d@x.test" }],
      replyTo: { name: null, address: "r@x.test" },
      inReplyTo: "<p@x>\r\nX: y",
      references: ["<a@x>", "<b@x>\n"],
      headers: { "X-A": "b", "X-U": "ü" },
      text: "t",
    });
    expect(message).toBe(
      [
        "From: Alice <alice@example.com>",
        "To: bob@x.test",
        'Cc: "Bob, Jr." <c@x.test>',
        "Bcc: =?UTF-8?B?SsO2aG4=?= <d@x.test>",
        "Reply-To: r@x.test",
        "Subject: Hi",
        "Date: Mon, 07 Dec 2026 10:15:00 +0000",
        "Message-ID: <m@example.com>",
        "In-Reply-To: <p@x>X: y",
        "References: <a@x>",
        " <b@x>",
        "X-A: b",
        "X-U: =?UTF-8?B?w7w=?=",
        "MIME-Version: 1.0",
        PLAIN_7BIT,
        "",
        "t",
        "",
      ].join("\r\n"),
    );
  });
});
