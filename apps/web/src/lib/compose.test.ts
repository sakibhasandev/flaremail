import { afterEach, describe, expect, it, vi } from "vitest";
import type { AttachmentInfo, EmailAddress, Mailbox, MessageDetail } from "@flaremail/api";
import { draftState, fetchAttachments, forwardState, replyState } from "./compose";

// richtext.ts sets up DOMPurify on import, which needs a DOM. These messages are plain
// text, so nothing here sanitizes HTML.
vi.mock("dompurify", () => ({ default: () => ({ addHook: () => undefined }) }));

const mailbox = { addresses: ["me@example.com", "sales@example.com"] } as Mailbox;
const addr = (address: string, name: string | null = null): EmailAddress => ({ name, address });
const ME = addr("me@example.com");
const ANN = addr("ann@example.org", "Ann");
const BOB = addr("bob@example.org");
const CAT = addr("cat@example.org");

const message = (m: Partial<MessageDetail> = {}) =>
  ({
    id: "m1",
    subject: "Lunch",
    from: ANN,
    to: [ME],
    cc: [],
    bcc: [],
    reply_to: [],
    references: [],
    message_id: "<m1@example.org>",
    in_reply_to: null,
    text: "See you there.",
    html: null,
    date: Date.UTC(2026, 0, 2),
    received_at: Date.UTC(2026, 0, 2),
    ...m,
  }) as MessageDetail;

describe("replyState", () => {
  it("replies to the sender, from the address the message was sent to", () => {
    const s = replyState(message({ to: [addr("Sales@Example.com")] }), mailbox, false);
    expect(s).toMatchObject({ from: "sales@example.com", to: "Ann <ann@example.org>", cc: "", bcc: "", subject: "Re: Lunch" });
    expect(s).toMatchObject({ inReplyTo: "<m1@example.org>", references: ["<m1@example.org>"], replyToMessageId: "m1" });
    expect(s.html).toBe("<div><br></div>");
    expect(s.quote).toContain("Ann &#60;ann@example.org&#62; wrote:");
    expect(s.quote).toContain("See you there.");
  });

  it("goes to Reply-To when the message has one", () => {
    expect(replyState(message({ reply_to: [BOB] }), mailbox, false).to).toBe("bob@example.org");
  });

  it("goes to nobody when the message names no sender", () => {
    expect(replyState(message({ from: null }), mailbox, false).to).toBe("");
  });

  it("replies from the mailbox's first address when the message was not sent to it, as from Bcc of a list", () => {
    expect(replyState(message({ to: [CAT] }), mailbox, false).from).toBe("me@example.com");
    expect(replyState(message({ to: [CAT], bcc: [addr("sales@example.com")] }), mailbox, false).from).toBe("sales@example.com");
    expect(replyState(message({ to: [CAT] }), { addresses: [] as string[] } as Mailbox, false).from).toBe("");
  });

  it("replies to all others in To and Cc once each, leaving out the mailbox's own addresses", () => {
    const m = message({ to: [ME, BOB, addr("sales@example.com")], cc: [addr("BOB@example.org"), CAT, ANN] });
    expect(replyState(m, mailbox, true)).toMatchObject({ to: "Ann <ann@example.org>", cc: "bob@example.org, cat@example.org" });
  });

  it("continues to the recipients of a message the mailbox sent", () => {
    const sent = message({ from: addr("sales@example.com"), to: [BOB, CAT], cc: [ANN, BOB] });
    expect(replyState(sent, mailbox, false)).toMatchObject({ from: "sales@example.com", to: "bob@example.org, cat@example.org", cc: "" });
    expect(replyState(sent, mailbox, true)).toMatchObject({ to: "bob@example.org, cat@example.org", cc: "Ann <ann@example.org>" });
    // The mailbox's own addresses among them stay, and it replies from the one it was sent to.
    const toSelf = message({ from: addr("sales@example.com"), to: [BOB, ME] });
    expect(replyState(toSelf, mailbox, false)).toMatchObject({ from: "me@example.com", to: "bob@example.org, me@example.com" });
  });

  it("keeps the mailbox's own address when it is the only one to reply to, as a note to self", () => {
    expect(replyState(message({ from: ME, reply_to: [] }), mailbox, false).to).toBe("me@example.com");
    expect(replyState(message({ reply_to: [ME, ANN] }), mailbox, false).to).toBe("Ann <ann@example.org>");
  });

  it("keeps a Re: subject as it is, and starts with the text given", () => {
    const s = replyState(message({ subject: "RE: Lunch" }), mailbox, false, "Sounds good.");
    expect(s.subject).toBe("RE: Lunch");
    expect(s.html).toBe("<div>Sounds good.</div><div><br></div>");
  });

  it("adds the message to its references, keeping the last 20", () => {
    const refs = Array.from({ length: 25 }, (_, i) => `<r${i}@example.org>`);
    const s = replyState(message({ references: refs }), mailbox, false);
    expect(s.references).toHaveLength(20);
    expect(s.references!.at(-1)).toBe("<m1@example.org>");
    expect(s.references![0]).toBe("<r6@example.org>");
  });

  it("leaves out In-Reply-To and the reference for a message without an ID", () => {
    const s = replyState(message({ message_id: null, references: ["<r1@example.org>"] }), mailbox, false);
    expect(s.inReplyTo).toBeUndefined();
    expect(s.references).toEqual(["<r1@example.org>"]);
  });
});

describe("forwardState", () => {
  it("forwards from the address the message came in at, naming the original in References", () => {
    const s = forwardState(message({ to: [CAT], cc: [addr("sales@example.com")] }), mailbox, []);
    expect(s).toMatchObject({ from: "sales@example.com", to: "", subject: "Fwd: Lunch", forwarded: true, references: ["<m1@example.org>"] });
  });

  it("replies from a message the mailbox sent", () => {
    expect(forwardState(message({ from: addr("Sales@example.com"), to: [CAT] }), mailbox, []).from).toBe("sales@example.com");
  });
});

describe("draftState", () => {
  const draft = (m: Partial<MessageDetail>) => message({ from: ME, to: [ANN], cc: [BOB], bcc: [CAT], text: "Half done", ...m });

  it("reopens a draft as it was saved", () => {
    const s = draftState(draft({ in_reply_to: "<x@example.org>", references: ["<x@example.org>"] }), mailbox, []);
    expect(s).toMatchObject({
      from: "me@example.com",
      to: "Ann <ann@example.org>",
      cc: "bob@example.org",
      bcc: "cat@example.org",
      subject: "Lunch",
      html: "Half done",
      quote: null,
      inReplyTo: "<x@example.org>",
      references: ["<x@example.org>"],
    });
  });

  it("sends from the draft's address while the mailbox has it, and from its first otherwise", () => {
    expect(draftState(draft({ from: addr("Sales@Example.com") }), mailbox, []).from).toBe("sales@example.com");
    expect(draftState(draft({ from: addr("old@example.com") }), mailbox, []).from).toBe("me@example.com");
    expect(draftState(draft({ from: null }), mailbox, []).from).toBe("me@example.com");
    expect(draftState(draft({ from: null }), { addresses: [] as string[] } as Mailbox, []).from).toBe("");
  });

  it("leaves out In-Reply-To and References the draft does not have", () => {
    const s = draftState(draft({ in_reply_to: null, references: [], text: null }), mailbox, []);
    expect(s.inReplyTo).toBeUndefined();
    expect(s.references).toBeUndefined();
    expect(s.html).toBe("");
  });
});

describe("fetchAttachments", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("downloads each attachment, keeping inline images inline", async () => {
    const fetchMock = vi.fn(async (_url: string) => new Response(new Uint8Array([104, 105])));
    vi.stubGlobal("fetch", fetchMock);
    const list: AttachmentInfo[] = [
      { index: 0, filename: "a.pdf", content_type: "application/pdf", size: 2, disposition: "attachment", content_id: null },
      { index: 1, filename: null, content_type: "image/png", size: 2, disposition: "inline", content_id: "logo" },
      // Inline without a Content-ID cannot be shown in the body, so it goes as an attachment.
      { index: 2, filename: "c.png", content_type: "image/png", size: 2, disposition: "inline", content_id: null },
    ];
    const out = await fetchAttachments("/v1/mailboxes/mb/messages/m1", list);
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([0, 1, 2].map((i) => `/v1/mailboxes/mb/messages/m1/attachments/${i}`));
    expect(out.map(({ key: _key, ...a }) => a)).toEqual([
      { filename: "a.pdf", content_type: "application/pdf", size: 2, content: "aGk=", content_id: undefined, disposition: "attachment" },
      { filename: "attachment-1", content_type: "image/png", size: 2, content: "aGk=", content_id: "logo", disposition: "inline" },
      { filename: "c.png", content_type: "image/png", size: 2, content: "aGk=", content_id: undefined, disposition: "attachment" },
    ]);
    expect(new Set(out.map((a) => a.key)).size).toBe(3);
  });
});
