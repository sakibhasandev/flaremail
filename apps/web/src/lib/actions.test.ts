import { describe, expect, it, vi } from "vitest";
import { QueryClient, type InfiniteData } from "@tanstack/react-query";
import type { ConversationSummary, Folder, MessageDetail, MessageSummary, Page } from "@flaremail/api";
import { beginBatch, deletesForever, endBatch, failBatch, removeAfterAsking, showBatch, undoCategories, undoMoves, type BatchVars } from "./actions";
import { keys, type ListParams } from "./queries";

const INBOX = 1;
const SENT = 2;
const ARCHIVE = 5;

describe("undoMoves", () => {
  it("puts each message back in the folder it came from", () => {
    const items = [
      { id: "in1", folder_id: INBOX, new_id: "in1" },
      { id: "sent1", folder_id: SENT, new_id: "sent1" },
      { id: "in2", folder_id: INBOX, new_id: "in2" },
    ];
    expect(undoMoves(items, ARCHIVE)).toEqual(
      new Map([
        [INBOX, ["in1", "in2"]],
        [SENT, ["sent1"]],
      ]),
    );
  });

  it("leaves alone what was already in the folder moved to", () => {
    expect(undoMoves([{ id: "a1", folder_id: ARCHIVE, new_id: "a1" }], ARCHIVE).size).toBe(0);
  });

  it("follows a message the move gave a new ID", () => {
    expect(undoMoves([{ id: "old", folder_id: INBOX, new_id: "new" }], ARCHIVE)).toEqual(new Map([[INBOX, ["new"]]]));
  });
});

describe("undoCategories", () => {
  it("puts each message back in the tab it came from, Primary for none", () => {
    const items = [
      { id: "p1", previous_category: "promotions" as const },
      { id: "n1", previous_category: null },
      { id: "p2", previous_category: "promotions" as const },
      { id: "n2" },
    ];
    expect(undoCategories(items, "social")).toEqual(
      new Map([
        ["promotions", ["p1", "p2"]],
        ["primary", ["n1", "n2"]],
      ]),
    );
  });

  it("leaves alone what was already in the tab moved to", () => {
    expect(undoCategories([{ id: "s1", previous_category: "social" }], "social").size).toBe(0);
    expect(undoCategories([{ id: "n1", previous_category: null }], "primary").size).toBe(0);
  });
});

describe("showBatch", () => {
  const MB = "mb1";
  const INBOX: ListParams = { folder: "1", group: "thread" };

  const msg = (id: string, flags: string[] = [], more: Partial<MessageSummary> = {}) => ({ id, flags, category: null, ...more }) as MessageSummary;
  const thread = (id: string, ids: string[], c: Partial<ConversationSummary> = {}) =>
    msg(id, [], { conversation: { count: ids.length, ids, unread: false, flagged: false, senders: [], ...c } });
  const pages = (...lists: MessageSummary[][]): InfiniteData<Page<MessageSummary>> => ({
    pages: lists.map((items) => ({ items, next_cursor: null })),
    pageParams: lists.map(() => undefined),
  });

  /** A query cache holding one list per `lists` entry, by its params, and the open messages given. */
  function cache(lists: [ListParams, InfiniteData<Page<MessageSummary>> | MessageSummary[]][], open: MessageDetail[] = []) {
    const qc = new QueryClient();
    for (const [params, data] of lists) qc.setQueryData([...keys.messages(MB), params], data);
    for (const m of open) qc.setQueryData(keys.message(MB, m.id), m);
    const run = (v: BatchVars) => showBatch(qc, MB, v);
    const list = (params: ListParams) => {
      const data = qc.getQueryData<InfiniteData<Page<MessageSummary>> | MessageSummary[]>([...keys.messages(MB), params]);
      return Array.isArray(data) ? data : data?.pages.flatMap((p) => p.items);
    };
    const message = (id: string) => qc.getQueryData<MessageDetail>(keys.message(MB, id));
    return { qc, run, list, message };
  }

  describe("flags", () => {
    it("marks messages read in the lists and in their open copies", () => {
      const open = { ...msg("m1", ["$Junk"]) } as MessageDetail;
      const { run, list, message } = cache([[INBOX, pages([msg("m1", ["$Junk"]), msg("m2")], [msg("m3")])]], [open]);
      run({ ids: ["m1", "m3", "gone"], action: "flags", flags: { add: ["\\Seen"] } });
      expect(list(INBOX)!.map((m) => m.flags)).toEqual([["$Junk", "\\Seen"], [], ["\\Seen"]]);
      expect(message("m1")!.flags).toEqual(["$Junk", "\\Seen"]);
      // A message that is not open stays out of the cache.
      expect(message("gone")).toBeUndefined();
    });

    it("updates a list held as a plain array too", () => {
      const { run, list } = cache([[INBOX, [msg("m1")]]]);
      run({ ids: ["m1"], action: "flags", flags: { add: ["\\Flagged"] } });
      expect(list(INBOX)![0]!.flags).toEqual(["\\Flagged"]);
    });

    it("adds and removes flags whatever their case, without doubling one", () => {
      const { run, list } = cache([[INBOX, [msg("m1", ["\\seen", "$Junk"])]]]);
      run({ ids: ["m1"], action: "flags", flags: { add: ["\\Seen", "$NotJunk"], remove: ["$junk"] } });
      expect(list(INBOX)![0]!.flags).toEqual(["\\seen", "$NotJunk"]);
    });

    it("replaces every flag with `set`", () => {
      const { run, list } = cache([[INBOX, [msg("m1", ["\\Seen", "$Junk"])]]]);
      run({ ids: ["m1"], action: "flags", flags: { set: ["\\Flagged"] } });
      expect(list(INBOX)![0]!.flags).toEqual(["\\Flagged"]);
    });

    it("leaves a row alone when the change is not about its conversation", () => {
      const row = thread("t1", ["t1", "t2"], { unread: true });
      const { run, list } = cache([[INBOX, [row, msg("m1")]]]);
      run({ ids: ["m1"], action: "flags", flags: { add: ["\\Seen"] } });
      expect(list(INBOX)![0]).toEqual(row);
    });

    it("keeps a conversation unread until all its messages are read, and makes it unread when any is", () => {
      const { run, list } = cache([[INBOX, [thread("t1", ["t1", "t2"], { unread: true })]]]);
      run({ ids: ["t2"], action: "flags", flags: { add: ["\\Seen"] } });
      expect(list(INBOX)![0]!.conversation!.unread).toBe(true);
      run({ ids: ["t1", "t2"], action: "flags", flags: { add: ["\\Seen"] } });
      expect(list(INBOX)![0]!.conversation!.unread).toBe(false);
      run({ ids: ["t2"], action: "flags", flags: { remove: ["\\Seen"] } });
      expect(list(INBOX)![0]!.conversation!.unread).toBe(true);
    });

    it("stars a conversation when any of its messages is starred, and unstars it once none is", () => {
      const { run, list } = cache([[INBOX, [thread("t1", ["t1", "t2"])]]]);
      run({ ids: ["t2"], action: "flags", flags: { add: ["\\flagged"] } });
      expect(list(INBOX)![0]!.conversation!.flagged).toBe(true);
      run({ ids: ["t1"], action: "flags", flags: { remove: ["\\Flagged"] } });
      expect(list(INBOX)![0]!.conversation!.flagged).toBe(true);
      run({ ids: ["t1", "t2"], action: "flags", flags: { remove: ["\\Flagged"] } });
      expect(list(INBOX)![0]!.conversation!.flagged).toBe(false);
    });

    it("reads `set` as adding the flags it has and removing the rest", () => {
      const { run, list } = cache([[INBOX, [thread("t1", ["t1", "t2"], { unread: true, flagged: true })]]]);
      run({ ids: ["t1", "t2"], action: "flags", flags: { set: ["\\Seen"] } });
      expect(list(INBOX)![0]!.conversation).toMatchObject({ unread: false, flagged: false });
      run({ ids: ["t1"], action: "flags", flags: { set: ["\\Flagged"] } });
      expect(list(INBOX)![0]!.conversation).toMatchObject({ unread: true, flagged: true });
    });

    it("changes nothing without a flag change", () => {
      const row = msg("m1");
      const { run, list } = cache([[INBOX, [row]]]);
      run({ ids: ["m1"], action: "flags" });
      expect(list(INBOX)![0]).toBe(row);
    });
  });

  describe("move and delete", () => {
    it("drops a row once all it stands for has gone, and shortens a conversation that keeps some", () => {
      const { run, list } = cache([[INBOX, pages([msg("m1"), thread("t1", ["t1", "t2", "t3"]), thread("u1", ["u1", "u2"]), msg("m2")])]]);
      run({ ids: ["m1", "t2", "u1", "u2"], action: "move", toFolderId: 5 });
      const rows = list(INBOX)!;
      expect(rows.map((m) => m.id)).toEqual(["t1", "m2"]);
      expect(rows[0]!.conversation!.ids).toEqual(["t1", "t3"]);
    });

    it("leaves a conversation none of whose messages went as it was", () => {
      const row = thread("t1", ["t1", "t2"]);
      const { run, list } = cache([[INBOX, [row, msg("m1")]]]);
      run({ ids: ["m1"], action: "delete" });
      expect(list(INBOX)).toEqual([row]);
      expect(list(INBOX)![0]).toBe(row);
    });
  });

  describe("a change the server refuses", () => {
    const STAR: BatchVars = { ids: ["m2"], action: "flags", flags: { add: ["\\Flagged"] } };
    const ARCHIVE_M1: BatchVars = { ids: ["m1"], action: "move", toFolderId: 5 };
    const rows = (list: MessageSummary[] | undefined) => list!.map((m) => [m.id, m.flags]);

    it("is taken back, the lists and the open message as they were", () => {
      const open = msg("m1") as MessageDetail;
      const { qc, list, message } = cache([[INBOX, pages([msg("m1"), msg("m2")])]], [open]);
      const read = beginBatch(qc, MB, { ids: ["m1"], action: "flags", flags: { add: ["\\Seen"] } });
      expect(message("m1")!.flags).toEqual(["\\Seen"]);
      failBatch(qc, read);
      endBatch(qc, read);
      expect(rows(list(INBOX))).toEqual([
        ["m1", []],
        ["m2", []],
      ]);
      expect(message("m1")).toEqual(open);
    });

    it("leaves a later change that is still on its way as shown", () => {
      const { qc, list } = cache([[INBOX, pages([msg("m1"), msg("m2")])]]);
      const archive = beginBatch(qc, MB, ARCHIVE_M1);
      const star = beginBatch(qc, MB, STAR);
      expect(rows(list(INBOX))).toEqual([["m2", ["\\Flagged"]]]);
      failBatch(qc, archive);
      endBatch(qc, archive);
      expect(rows(list(INBOX))).toEqual([
        ["m1", []],
        ["m2", ["\\Flagged"]],
      ]);
      // The star is refused as well: the archive it was shown on top of does not come back.
      failBatch(qc, star);
      endBatch(qc, star);
      expect(rows(list(INBOX))).toEqual([
        ["m1", []],
        ["m2", []],
      ]);
    });

    it("leaves a later change the server already accepted as shown", () => {
      const { qc, list } = cache([[INBOX, pages([msg("m1"), msg("m2")])]]);
      const archive = beginBatch(qc, MB, ARCHIVE_M1);
      const star = beginBatch(qc, MB, STAR);
      endBatch(qc, star);
      failBatch(qc, archive);
      endBatch(qc, archive);
      expect(rows(list(INBOX))).toEqual([
        ["m1", []],
        ["m2", ["\\Flagged"]],
      ]);
    });

    it("leaves an earlier change alone, whether or not the server has answered it", () => {
      const { qc, list } = cache([[INBOX, pages([msg("m1"), msg("m2")])]]);
      const star = beginBatch(qc, MB, STAR);
      const archive = beginBatch(qc, MB, ARCHIVE_M1);
      failBatch(qc, archive);
      endBatch(qc, archive);
      expect(rows(list(INBOX))).toEqual([
        ["m1", []],
        ["m2", ["\\Flagged"]],
      ]);
      endBatch(qc, star);
      // Nothing is kept once every change has its answer: a later failure goes back to the cache as it is then.
      const again = beginBatch(qc, MB, ARCHIVE_M1);
      failBatch(qc, again);
      endBatch(qc, again);
      expect(rows(list(INBOX))).toEqual([
        ["m1", []],
        ["m2", ["\\Flagged"]],
      ]);
    });

    it("does not touch another mailbox's lists, or show its changes again", () => {
      const { qc, list } = cache([[INBOX, pages([msg("m1"), msg("m2")])]]);
      const other = [...keys.messages("mb2"), INBOX];
      qc.setQueryData(other, [msg("m1"), msg("x1")]);
      const archive = beginBatch(qc, MB, ARCHIVE_M1);
      const elsewhere = beginBatch(qc, "mb2", { ids: ["m1"], action: "delete" });
      failBatch(qc, archive);
      expect(list(INBOX)!.map((m) => m.id)).toEqual(["m1", "m2"]);
      expect(qc.getQueryData<MessageSummary[]>(other)!.map((m) => m.id)).toEqual(["x1"]);
      failBatch(qc, elsewhere);
      expect(qc.getQueryData<MessageSummary[]>(other)!.map((m) => m.id)).toEqual(["m1", "x1"]);
    });
  });

  describe("categorize", () => {
    const PRIMARY: ListParams = { folder: "1", group: "thread", category: "primary,updates" };
    const SOCIAL: ListParams = { folder: "1", group: "thread", category: "social" };
    const SEARCH: ListParams = { folder: "all", q: "invoice", category: "primary" };

    it("drops messages from the tabs they leave, and shows the new category elsewhere", () => {
      const lists: [ListParams, MessageSummary[]][] = [
        [PRIMARY, [msg("m1"), msg("m2")]],
        [SOCIAL, [msg("s1", [], { category: "social" })]],
        [INBOX, [msg("m1"), msg("m2")]],
        [SEARCH, [msg("m1")]],
      ];
      const { run, list } = cache(lists);
      run({ ids: ["m1"], action: "categorize", category: "social" });
      expect(list(PRIMARY)!.map((m) => m.id)).toEqual(["m2"]);
      expect(list(SOCIAL)!.map((m) => [m.id, m.category])).toEqual([["s1", "social"]]);
      expect(list(INBOX)!.map((m) => [m.id, m.category])).toEqual([
        ["m1", "social"],
        ["m2", null],
      ]);
      // A search is not one tab's list, whatever its params say.
      expect(list(SEARCH)!.map((m) => [m.id, m.category])).toEqual([["m1", "social"]]);
    });

    it("shows a message moved to Primary as in no category", () => {
      const { run, list } = cache([
        [PRIMARY, [msg("p1", [], { category: "promotions" })]],
        [SOCIAL, [msg("s1", [], { category: "social" })]],
      ]);
      run({ ids: ["p1", "s1"], action: "categorize", category: "primary" });
      expect(list(PRIMARY)!.map((m) => [m.id, m.category])).toEqual([["p1", null]]);
      expect(list(SOCIAL)).toEqual([]);
    });

    it("changes nothing without a category", () => {
      const row = msg("m1");
      const { run, list } = cache([[INBOX, [row]]]);
      run({ ids: ["m1"], action: "categorize" });
      run({ ids: ["m1"], action: "copy", toFolderId: 5 });
      expect(list(INBOX)![0]).toBe(row);
    });
  });
});

describe("removeAfterAsking", () => {
  const trash = { id: 6, name: "Trash", role: "trash" } as Folder;
  const inbox = { id: 1, name: "INBOX", role: "inbox" } as Folder;
  const folders = [inbox, trash];
  const setup = (answer: boolean) => {
    const confirm = vi.fn(async (_options: { title: string }) => answer);
    const remove = vi.fn(async (_ids: string[], _from?: Folder) => undefined);
    const actions = { remove, deletesForever: (from: Folder | undefined) => deletesForever(folders, from) };
    return { confirm, remove, run: (ids: string[], from: Folder | undefined) => removeAfterAsking(confirm, actions, ids, from) };
  };

  it("asks before deleting from Trash for good, and deletes nothing when not confirmed", async () => {
    const { confirm, remove, run } = setup(false);
    expect(await run(["m1", "m2"], trash)).toBe(false);
    expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ title: "Delete these 2 messages forever?", danger: true }));
    expect(remove).not.toHaveBeenCalled();
  });

  it("deletes once confirmed", async () => {
    const { confirm, remove, run } = setup(true);
    expect(await run(["m1"], trash)).toBe(true);
    expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ title: "Delete this message forever?" }));
    expect(remove).toHaveBeenCalledWith(["m1"], trash);
  });

  it("moves to Trash from elsewhere without asking", async () => {
    const { confirm, remove, run } = setup(false);
    expect(await run(["m1"], inbox)).toBe(true);
    expect(confirm).not.toHaveBeenCalled();
    expect(remove).toHaveBeenCalledWith(["m1"], inbox);
  });
});

describe("deletesForever", () => {
  const trash = { id: 6, role: "trash" } as Folder;
  const inbox = { id: 1, role: "inbox" } as Folder;

  it("is so from Trash, or anywhere in a mailbox without one", () => {
    expect(deletesForever([inbox, trash], trash)).toBe(true);
    expect(deletesForever([inbox, trash], inbox)).toBe(false);
    expect(deletesForever([inbox, trash], undefined)).toBe(false);
    expect(deletesForever([inbox], inbox)).toBe(true);
  });
});
