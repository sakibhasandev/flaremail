// Sending's pieces: how Email Sending errors become API errors, how a raw
// message's header is prepared, and the attachments of a JSON send.

import { beforeAll, describe, expect, it } from "vitest";
import type { ApiErrorBody, Mailbox, MessageDetail, SendResult } from "@flaremail/api";
import { CloudflareApiError } from "../src/cloudflare/api";
import { ApiError } from "@flaremail/core/lib/errors";
import { sendingError } from "../src/cloudflare/email";
import { prepareRaw } from "@flaremail/core/mail/send";
import { aliceMailbox, json, mime, web } from "./helpers";

/** The parts of an API error a client sees. */
const seen = (err: unknown) => {
  const e = sendingError(err);
  return { status: e.status, code: e.code, text: e.text, details: e.details };
};

/** An error as the Email Sending binding throws it, with its code. */
const bindingError = (code: string, message = "msg") => Object.assign(new Error(message), { code });

describe("Email Sending errors", () => {
  it("map each binding code to its API error", () => {
    expect(seen(bindingError("E_RATE_LIMIT_EXCEEDED"))).toEqual({
      status: 429,
      code: "rate_limited",
      text: "Email Sending's rate limit was reached. Try again shortly.",
      details: undefined,
    });
    expect(seen(bindingError("E_DAILY_LIMIT_EXCEEDED"))).toEqual({
      status: 429,
      code: "cloudflare_limit_reached",
      text: "The account's daily sending quota is used up.",
      details: undefined,
    });
    expect(seen(bindingError("E_RECIPIENT_SUPPRESSED"))).toEqual({
      status: 422,
      code: "recipient_suppressed",
      text: "A recipient is on the suppression list.",
      details: { detail: "msg" },
    });
    for (const code of ["E_SENDER_NOT_VERIFIED", "E_SENDER_DOMAIN_NOT_AVAILABLE", "E_SENDER_DOMAIN_NOT_CONFIGURED", "E_EMAIL_SENDING_NOT_READY"]) {
      expect(seen(bindingError(code))).toEqual({
        status: 422,
        code: "sender_not_allowed",
        text: "Email Sending is not ready for this sender: msg",
        details: undefined,
      });
    }
    for (const code of ["E_RECIPIENT_NOT_ALLOWED", "E_RECIPIENT_PLAN_RESTRICTED"]) {
      expect(seen(bindingError(code))).toEqual({
        status: 422,
        code: "sender_not_allowed",
        text: "Email Sending does not allow this recipient: msg",
        details: undefined,
      });
    }
    expect(seen(bindingError("E_CONTENT_TOO_LARGE"))).toEqual({
      status: 413,
      code: "payload_too_large",
      text: "The message is larger than 25 MiB.",
      details: undefined,
    });
    for (const code of ["E_HEADER_INVALID", "E_VALIDATION_ERROR", "E_FIELD_MISSING", "E_TOO_MANY"]) {
      expect(seen(bindingError(code))).toEqual({ status: 400, code: "bad_request", text: "Email Sending refused the message: msg", details: { code } });
    }
    expect(seen(bindingError("E_SOMETHING_ELSE"))).toEqual({
      status: 502,
      code: "sending_failed",
      text: "Sending failed: msg",
      details: { code: "E_SOMETHING_ELSE" },
    });
  });

  it("find a REST error's code in its text, taking the first rule that matches", () => {
    expect(seen(new CloudflareApiError("Cloudflare API POST /x: Rate limited (E_RATE_LIMIT_EXCEEDED)", 429, []))).toMatchObject({
      status: 429,
      code: "rate_limited",
    });
    expect(seen(new CloudflareApiError("E_HEADER_X then E_RECIPIENT_SUPPRESSED", 400, []))).toEqual({
      status: 422,
      code: "recipient_suppressed",
      text: "A recipient is on the suppression list.",
      details: { detail: "E_HEADER_X then E_RECIPIENT_SUPPRESSED" },
    });
    // Only a binding error's own code is read for a prefix.
    expect(seen(new CloudflareApiError("Cloudflare API POST /x: bad (E_HEADER_X)", 400, []))).toEqual({
      status: 502,
      code: "sending_failed",
      text: "Sending failed: Cloudflare API POST /x: bad (E_HEADER_X)",
      details: { code: "cloudflare_api_error" },
    });
  });

  it("treat a TypeError without a code as a refused message, and pass other API errors through", () => {
    expect(seen(new TypeError("to is required"))).toEqual({
      status: 400,
      code: "bad_request",
      text: "Email Sending refused the message: to is required",
      details: undefined,
    });
    expect(seen(Object.assign(new TypeError("x"), { code: "E_TOO_MANY" }))).toMatchObject({ status: 400, details: { code: "E_TOO_MANY" } });
    expect(seen(new Error("boom"))).toEqual({ status: 502, code: "sending_failed", text: "Sending failed: boom", details: undefined });
    expect(seen("weird")).toEqual({ status: 502, code: "sending_failed", text: "Sending failed: weird", details: undefined });
    const own = new ApiError(403, "forbidden", "no");
    expect(sendingError(own)).toBe(own);
  });
});

describe("raw messages", () => {
  const raw = (...lines: string[]) => mime(lines);
  const outgoing = (lines: string[]) => new TextDecoder().decode(prepareRaw(raw(...lines)).outgoing);

  it("keep structural, allowed and X- fields with their folded lines, and leave out the rest", () => {
    const prepared = prepareRaw(
      raw(
        "From: Alice <alice@example.com>",
        "To: bob@x.test",
        "Bcc: hidden@x.test",
        "Received: from x",
        " by y",
        "X-Custom: yes",
        " folded",
        "X-Bad Name: no",
        "DKIM-Signature: v=1;",
        "\tb=abc",
        "Content-Type: text/plain",
        "Subject: =?utf-8?q?h=C3=A9?=",
        "NoColonLine",
        ": empty name",
        "",
        "body",
        "",
      ),
    );
    const text = new TextDecoder().decode(prepared.outgoing);
    const added = /^Message-ID: (<[A-Za-z0-9_-]+@example\.com>)\r\nDate: \w{3}, \d{2} \w{3} \d{4} \d{2}:\d{2}:\d{2} \+0000\r\n\r\nbody\r\n$/;
    const kept = "From: Alice <alice@example.com>\r\nTo: bob@x.test\r\nX-Custom: yes\r\n folded\r\nContent-Type: text/plain\r\nSubject: =?utf-8?q?h=C3=A9?=\r\n";
    expect(text.startsWith(kept)).toBe(true);
    const tail = added.exec(text.slice(kept.length));
    expect(tail).not.toBeNull();
    // The subject is kept decoded, for the Outbound list, webhooks and notices; the wire keeps it as written.
    expect(prepared).toMatchObject({ from: "alice@example.com", messageId: tail![1], subject: "hé" });
  });

  it("keep a Message-ID and Date that are there, and the body's bytes as they are", () => {
    const body = new Uint8Array([0xe9, 0x0d, 0x0a, 0xff]);
    const head = new TextEncoder().encode("From: Alice <alice@example.com>\nMessage-ID: <id@example.com>\nDate: Mon, 07 Dec 2026 16:00:00 +0000\n\n");
    const message = new Uint8Array([...head, ...body]);
    const prepared = prepareRaw(message);
    expect(prepared.messageId).toBe("<id@example.com>");
    expect(prepared.subject).toBe("");
    const expectedHead = "From: Alice <alice@example.com>\r\nMessage-ID: <id@example.com>\r\nDate: Mon, 07 Dec 2026 16:00:00 +0000\r\n\r\n";
    expect([...prepared.outgoing]).toEqual([...new TextEncoder().encode(expectedHead), ...body]);
  });

  it("need exactly one From address and one of each field allowed once", () => {
    expect(() => outgoing(["From: a@x.test", "To: b@x.test", "To: c@x.test", "", "x"])).toThrow("The message has more than one To field.");
    expect(() => outgoing(["From: a@x.test, b@x.test", "", "x"])).toThrow("The message needs exactly one From address.");
    expect(() => outgoing(["To: a@x.test", "", "x"])).toThrow("The message needs exactly one From address.");
    expect(() => outgoing(["From: a@x.test", "Subject: a\rBcc: b@x.test", "", "x"])).toThrow("carriage return that does not end a line");
  });
});

describe("attachments of a JSON send", () => {
  let mailbox: Mailbox;
  beforeAll(async () => {
    ({ mailbox } = await aliceMailbox());
  });
  const send = (body: unknown) => web(`/v1/mailboxes/${mailbox.id}/send`, { method: "POST", body });
  const message = { from: "alice@example.com", to: ["bob@sender.test"], subject: "Files" };

  it("are refused without a filename, a content type or base64 content", async () => {
    for (const attachment of [
      { content_type: "text/plain", content: "YWJj" },
      { filename: "a.txt", content: "YWJj" },
      { filename: "a.txt", content_type: "text/plain", content: 5 },
    ]) {
      const res = await send({ ...message, text: "t", attachments: [attachment] });
      expect(res.status).toBe(400);
      expect(((await res.json()) as ApiErrorBody).error.message).toBe("Each attachment needs filename, content_type and base64 content.");
    }
  });

  it("go out and into the Sent copy, with an inline image beside the HTML", async () => {
    const sent = await json<SendResult>(
      send({
        ...message,
        html: '<p>See <img src="cid:logo"></p>',
        attachments: [
          { filename: "a.txt", content_type: "text/plain", content: btoa("abc") },
          { filename: "logo.png", content_type: "image/png", content: btoa("PNG"), disposition: "inline", content_id: "logo" },
        ],
      }),
    );
    const copy = await json<MessageDetail>(web(`/v1/mailboxes/${mailbox.id}/messages/${sent.sent_copy!.id}`));
    // The image comes first, in the multipart/related that holds the HTML.
    expect(copy.attachments).toMatchObject([
      { filename: "logo.png", content_type: "image/png", size: 3, disposition: "inline", content_id: "logo" },
      { filename: "a.txt", content_type: "text/plain", size: 3, disposition: "attachment", content_id: null },
    ]);
  });
});
