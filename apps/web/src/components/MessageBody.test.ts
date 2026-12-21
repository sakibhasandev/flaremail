import { describe, expect, it } from "vitest";
import type { AttachmentInfo } from "@flaremail/api";
import { cidResolver, frameCsp, nextFrameHeight } from "./MessageBody";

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

  it("loads remote images once the reader allows them only through the Worker, and fonts directly", () => {
    const csp = frameCsp(origin, "/v1/mailboxes/mb1/messages/msg_1/attachments/", true, "/v1/mailboxes/mb1/remote");
    const directive = (name: string) => csp.split("; ").find((d) => d.startsWith(`${name} `));
    expect(directive("img-src")).toBe(
      "img-src data: blob: https://mail.example.com/v1/mailboxes/mb1/messages/msg_1/attachments/ https://mail.example.com/v1/mailboxes/mb1/remote",
    );
    expect(directive("img-src")).not.toMatch(/ (https?:|\*)( |$)/);
    expect(directive("font-src")).toBe("font-src data: https:");
    expect(directive("media-src")).toBe("media-src 'none'");
  });

  it("loads no remote image without a Worker path, or before the reader allows them", () => {
    expect(frameCsp(origin, undefined, true)).toContain("img-src data: blob:;");
    const before = frameCsp(origin, undefined, false, "/v1/mailboxes/mb1/remote");
    expect(before).toContain("img-src data: blob:;");
    expect(before).toContain("font-src data:;");
    expect(frameCsp(origin, undefined, "none", "/v1/mailboxes/mb1/remote")).toContain("img-src 'none';");
  });

  it("keeps the Worker path from ending the source or the directive", () => {
    expect(frameCsp(origin, undefined, true, "/v1/mailboxes/a;b,c d/remote")).toContain("https://mail.example.com/v1/mailboxes/a%3Bb%2Cc%20d/remote;");
  });
});

describe("nextFrameHeight", () => {
  /**
   * Sizes a frame from `from` pixels as the reader does, each time its body changes size,
   * until the height settles. `body` gives how tall the body would have a frame that is
   * `height` tall; frames give bodies 4px of padding above and below.
   */
  const settle = (body: (height: number) => number, from = 120) => {
    let shown = from;
    for (let step = 0; step < 50; step++) {
      const next = nextFrameHeight(shown, body);
      if (next === shown) return shown;
      shown = next;
    }
    throw new Error(`Still changing at ${shown}px`);
  };

  it("fits a body of its own height, taller or shorter", () => {
    expect(settle(() => 58)).toBe(58);
    expect(settle(() => 900)).toBe(900);
    expect(settle(() => 600, 900)).toBe(600);
    expect(settle(() => 12)).toBe(40);
  });

  it("does not keep growing a body whose height follows the frame's", () => {
    // html, body { height: 100% }, or body { height: 100vh }
    expect(settle((h) => h + 8)).toBe(120);
    // ... with more content than fits, which overflows the body
    expect(settle((h) => Math.max(h + 8, 508))).toBe(508);
    // body { min-height: 100vh }
    expect(settle((h) => Math.max(h, 500) + 8)).toBe(508);
    // body { height: 200% }
    expect(settle((h) => 2 * h + 8)).toBe(120);
    // html, body { height: 100% } body { margin-bottom: 20000px }, and 1000000px
    expect(settle((h) => h + 8 + 20_000)).toBe(120);
    expect(settle((h) => h + 8 + 1_000_000)).toBe(120);
  });

  it("grows as late images make the content taller, even by the same amount each time", () => {
    let content = 120;
    const body = () => content + 8;
    for (const at of [428, 728, 1028]) {
      content += 300;
      expect(settle(body, at - 300)).toBe(at);
    }
    // With html, body { height: 100% }, too.
    content = 200;
    const following = (h: number) => Math.max(h + 8, content + 8);
    expect(settle(following)).toBe(208);
    content = 700;
    expect(settle(following, 208)).toBe(708);
  });

  it("does not shrink and grow by turns for a body that grows as the frame shrinks", () => {
    // body { height: calc(2000px - 200vh) }, over 30px of text
    const body = (h: number) => Math.max(Math.max(0, 2000 - 2 * h), 30) + 8;
    expect(settle(body)).toBe(1768);
    expect(settle(body, 1800)).toBe(1800);
  });

  it("stops at a generous cap, past which the message scrolls inside its frame", () => {
    expect(settle(() => 3_700_000)).toBe(500_000);
    expect(settle(() => 400_000)).toBe(400_000);
  });
});
