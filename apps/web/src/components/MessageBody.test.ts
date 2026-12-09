import { describe, expect, it } from "vitest";
import type { AttachmentInfo } from "@flaremail/api";
import { cidResolver, frameCsp } from "./MessageBody";

describe("cidResolver", () => {
  const base = "/v1/mailboxes/mb1/messages/msg_1";
  const attachments = [{ index: 2, content_id: "Logo@Example" }] as AttachmentInfo[];
  const resolve = cidResolver(base, attachments);

  it("finds an attachment by its Content-ID, ignoring case and angle brackets", () => {
    expect(resolve("logo@example")).toBe(`${base}/attachments/2?inline=1`);
    expect(resolve("%3CLogo@Example%3E")).toBe(`${base}/attachments/2?inline=1`);
  });

  it("takes a malformed percent-encoding as it is, rather than throwing", () => {
    expect(() => resolve("%")).not.toThrow();
    expect(resolve("%")).toBeNull();
    expect(resolve("50%off")).toBeNull();
    const odd = cidResolver(base, [{ index: 0, content_id: "50%off" }] as AttachmentInfo[]);
    expect(odd("50%off")).toBe(`${base}/attachments/0?inline=1`);
  });
});

describe("frameCsp", () => {
  const origin = "https://mail.example.com";

  it("loads images on this site only from the message's own attachments", () => {
    const csp = frameCsp(origin, "/v1/mailboxes/mb1/messages/msg_1/attachments/", false);
    expect(csp).toContain("img-src data: blob: https://mail.example.com/v1/mailboxes/mb1/messages/msg_1/attachments/;");
    expect(csp).not.toMatch(/https:\/\/mail\.example\.com[;\s]/);
    expect(csp).toContain("media-src 'none'");
  });

  it("names no URL on this site without attachments", () => {
    expect(frameCsp(origin, undefined, false)).toContain("img-src data: blob:;");
  });

  it("keeps a path from ending the source or the directive", () => {
    expect(frameCsp(origin, "/a;b,c d/", false)).toContain("https://mail.example.com/a%3Bb%2Cc%20d/;");
  });

  it("loads no image from anywhere for spam", () => {
    const csp = frameCsp(origin, "/v1/mailboxes/mb1/messages/msg_1/attachments/", "none");
    expect(csp).toContain("img-src 'none';");
    expect(csp).not.toContain("attachments");
    expect(csp).toContain("media-src 'none'");
  });

  it("allows remote content once the reader does", () => {
    expect(frameCsp(origin, undefined, true)).toContain("img-src data: blob: https: http:");
  });
});
