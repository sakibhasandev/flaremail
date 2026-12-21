import { describe, expect, it } from "vitest";
import type { MessageSummary } from "@flaremail/api";
import { listCounts, lookAtOpen, readOnOpen, rowIdsInFolder } from "./conversations";

const INBOX = 1;
const SENT = 2;
const DRAFTS = 3;

describe("readOnOpen", () => {
  const open = { id: "m1", flags: [] as string[] };
  const read = { id: "m2", flags: ["\\Seen"] };
  const unread = { id: "m3", flags: [] as string[] };

  it("marks the open message and its unread messages in the folder on opening", () => {
    expect(readOnOpen([open, read, unread], new Set())).toEqual(["m1", "m3"]);
  });

  it("marks only messages not looked at yet, such as the rest of the thread arriving later", () => {
    expect(readOnOpen([open, read, unread], new Set(["m1"]))).toEqual(["m3"]);
  });

  it("does not mark again a message made unread while it is open", () => {
    const looked = new Set(["m1", "m2", "m3"]);
    expect(readOnOpen([open, { ...read, flags: [] }, unread], looked)).toEqual([]);
  });

  it("does not mark again when a failed request puts the unread flag back", () => {
    // The first opening asked for m1; the request failed and m1 is unread again.
    const looked = new Set(["m1"]);
    expect(readOnOpen([open], looked)).toEqual([]);
  });
});

describe("rowIdsInFolder", () => {
  const row = (folder_id: number, ids: string[]) =>
    ({ id: ids[0]!, folder_id, conversation: { count: ids.length, ids, unread: false, flagged: true, senders: [] } }) as unknown as MessageSummary;

  it("leaves out the conversation's sent reply and draft, as the reader does", () => {
    const m = row(INBOX, ["in2", "sent1", "draft1", "in1"]);
    const thread = [
      { id: "in1", folder_id: INBOX },
      { id: "sent1", folder_id: SENT },
      { id: "in2", folder_id: INBOX },
      { id: "draft1", folder_id: DRAFTS },
    ];
    expect(rowIdsInFolder(m, thread)).toEqual(["in2", "in1"]);
  });

  it("keeps to what the row stands for", () => {
    const m = row(INBOX, ["in2"]);
    expect(rowIdsInFolder(m, [{ id: "in2", folder_id: INBOX }, { id: "in9", folder_id: INBOX }])).toEqual(["in2"]);
  });

  it("keeps the row's own message even when the thread has not caught up", () => {
    expect(rowIdsInFolder(row(INBOX, ["in2", "in1"]), [{ id: "in1", folder_id: INBOX }])).toEqual(["in2", "in1"]);
  });
});

describe("lookAtOpen", () => {
  const unread = (id: string) => ({ id, flags: [] as string[] });
  const read = (id: string) => ({ id, flags: ["\\Seen"] });
  const fresh = { message: true, thread: true };

  it("marks the open message and its unread messages in the folder", () => {
    const { read: marked, looked } = lookAtOpen({ ids: new Set() }, unread("m1"), [unread("m1"), read("m2"), unread("m3")], fresh);
    expect(marked).toEqual(["m1", "m3"]);
    expect([...looked.ids]).toEqual(["m1", "m2", "m3"]);
  });

  it("waits for a fresh copy: a cached one may still say read what was since marked unread elsewhere", () => {
    // Opened again while the cached copy, from when it was read here, is being refetched.
    const stale = lookAtOpen({ ids: new Set() }, read("m1"), [], { message: false, thread: false });
    expect(stale.read).toEqual([]);
    // The refetch shows it unread: it is marked read now.
    expect(lookAtOpen(stale.looked, unread("m1"), [], fresh).read).toEqual(["m1"]);
  });

  it("looks at the thread only once it is fresh too", () => {
    const first = lookAtOpen({ ids: new Set() }, read("m1"), [read("m2")], { message: true, thread: false });
    expect(lookAtOpen(first.looked, read("m1"), [unread("m2")], fresh).read).toEqual(["m2"]);
  });

  it("does not mark again what it has looked at, after it is marked unread or a request fails", () => {
    const opened = lookAtOpen({ ids: new Set() }, unread("m1"), [], fresh);
    expect(lookAtOpen(opened.looked, unread("m1"), [], fresh).read).toEqual([]);
  });

  it("starts again for another message", () => {
    const opened = lookAtOpen({ ids: new Set() }, read("m1"), [unread("m2")], fresh);
    expect(lookAtOpen(opened.looked, unread("m2"), [], fresh).read).toEqual(["m2"]);
  });
});

describe("listCounts", () => {
  it("counts conversations where the server does", () => {
    expect(listCounts({ total: 9, unseen: 4, threads: { total: 5, unseen: 2 } })).toEqual({ total: 5, unseen: 2 });
  });

  it("falls back to the message counts, or none before they load", () => {
    expect(listCounts({ total: 9, unseen: 4 })).toEqual({ total: 9, unseen: 4 });
    expect(listCounts(undefined)).toEqual({ total: 0, unseen: 0 });
  });
});
