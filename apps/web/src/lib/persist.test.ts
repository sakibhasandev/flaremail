import { describe, expect, it, vi } from "vitest";
import type { DehydratedState } from "@tanstack/react-query";
import { ApiError } from "./api";
import { KEPT_MESSAGES, kindOf, onQueryError, prune } from "./persist";
import {
  aiSettingsQuery,
  apiKeysQuery,
  appPasswordsQuery,
  assistantConversationsQuery,
  contactsQuery,
  foldersQuery,
  keys,
  mailboxDetailQuery,
  meQuery,
  messageQuery,
  messagesQuery,
  suggestedRepliesQuery,
  tabPreviewQuery,
  threadQuery,
  threadSummaryQuery,
  usersQuery,
} from "./queries";

type Query = DehydratedState["queries"][number];

/** A query as dehydrate gives it, fetched `at` with `data`. */
function query(queryKey: readonly unknown[], data: unknown, at = 1, extra: Partial<Query["state"]> = {}): Query {
  return {
    queryKey,
    queryHash: JSON.stringify(queryKey),
    dehydratedAt: 100,
    state: {
      data,
      dataUpdateCount: 1,
      dataUpdatedAt: at,
      error: null,
      errorUpdateCount: 0,
      errorUpdatedAt: 0,
      fetchFailureCount: 0,
      fetchFailureReason: null,
      fetchMeta: null,
      isInvalidated: false,
      status: "success",
      fetchStatus: "idle",
      ...extra,
    },
  };
}

const me = { mailboxes: [{ id: "mbx_a" }, { id: "mbx_b" }] };
const list = { folder: "1", group: "thread" } as const;

describe("kindOf", () => {
  it("keeps what opening the inbox needs", () => {
    expect(kindOf(meQuery.queryKey)).toBe("me");
    expect(kindOf(foldersQuery("mbx_a").queryKey)).toBe("folders");
    expect(kindOf(aiSettingsQuery("mbx_a").queryKey)).toBe("ai");
    expect(kindOf(messagesQuery("mbx_a", list).queryKey)).toBe("list");
    expect(kindOf(messagesQuery("mbx_a", { folder: "1", group: "thread", is: "unread" }).queryKey)).toBe("list");
    expect(kindOf(tabPreviewQuery("mbx_a", "1", "promotions").queryKey)).toBe("tab-preview");
    expect(kindOf(threadQuery("mbx_a", "t1").queryKey)).toBe("thread");
    expect(kindOf(messageQuery("mbx_a", "m1").queryKey)).toBe("message");
  });

  it("keeps no searches, credentials, admin lists or AI answers", () => {
    for (const key of [
      messagesQuery("mbx_a", { folder: "all", q: "invoice" }).queryKey,
      apiKeysQuery.queryKey,
      appPasswordsQuery.queryKey,
      usersQuery.queryKey,
      keys.admin,
      contactsQuery("mbx_a").queryKey,
      mailboxDetailQuery("mbx_a").queryKey,
      threadSummaryQuery("mbx_a", "t1").queryKey,
      suggestedRepliesQuery("mbx_a", "m1").queryKey,
      assistantConversationsQuery("mbx_a").queryKey,
      keys.mailbox("mbx_a"),
    ]) {
      expect(kindOf(key), JSON.stringify(key)).toBeNull();
    }
  });
});

describe("prune", () => {
  const state = (queries: Query[]): DehydratedState => ({ mutations: [], queries });

  it("keeps a list's first page only", () => {
    const pages = { pages: [{ items: [1] }, { items: [2] }, { items: [3] }], pageParams: [undefined, "c1", "c2"] };
    const [kept] = prune(state([query(messagesQuery("mbx_a", list).queryKey, pages)])).queries;
    expect(kept?.state.data).toEqual({ pages: [{ items: [1] }], pageParams: [undefined] });
  });

  it("keeps only the messages and conversations fetched last", () => {
    const messages = Array.from({ length: KEPT_MESSAGES + 5 }, (_, i) => query(messageQuery("mbx_a", `m${i}`).queryKey, { id: `m${i}` }, i));
    const threads = Array.from({ length: KEPT_MESSAGES + 2 }, (_, i) => query(threadQuery("mbx_a", `t${i}`).queryKey, [], i));
    const kept = prune(state([...messages, ...threads])).queries;
    const ids = kept.filter((q) => kindOf(q.queryKey) === "message").map((q) => q.queryKey[3]);
    expect(ids).toHaveLength(KEPT_MESSAGES);
    expect(ids).not.toContain("m0");
    expect(ids).toContain(`m${KEPT_MESSAGES + 4}`);
    expect(kept.filter((q) => kindOf(q.queryKey) === "thread")).toHaveLength(KEPT_MESSAGES);
  });

  it("drops mailboxes the person no longer has", () => {
    const kept = prune(
      state([query(meQuery.queryKey, me), query(foldersQuery("mbx_a").queryKey, []), query(foldersQuery("mbx_gone").queryKey, [])]),
    ).queries;
    expect(kept.map((q) => q.queryKey)).toEqual([["me"], ["mailbox", "mbx_a", "folders"]]);
  });

  it("drops what the copy does not keep, and what has no data", () => {
    const kept = prune(
      state([
        query(apiKeysQuery.queryKey, [{ id: "key" }]),
        query(messagesQuery("mbx_a", { folder: "all", q: "secret" }).queryKey, { pages: [], pageParams: [] }),
        query(foldersQuery("mbx_a").queryKey, undefined, 0, { status: "pending" }),
      ]),
    ).queries;
    expect(kept).toEqual([]);
  });

  it("keeps the data, not a failed refresh's error, which the browser could not store", () => {
    const failed = query(foldersQuery("mbx_a").queryKey, [{ id: 1 }], 5, {
      error: new ApiError(500, "internal", "Something went wrong."),
      fetchFailureCount: 2,
      fetchFailureReason: new Error("offline"),
      fetchStatus: "fetching",
    });
    const [kept] = prune(state([failed])).queries;
    expect(kept?.state).toMatchObject({ data: [{ id: 1 }], dataUpdatedAt: 5, error: null, fetchFailureCount: 0, fetchFailureReason: null, fetchStatus: "idle" });
    expect(() => structuredClone(kept)).not.toThrow();
  });
});

describe("onQueryError", () => {
  const refused = new ApiError(403, "forbidden", "Not a flaremail user.");
  /** Whether the page loaded again after `error` in the query. */
  async function reloads(error: unknown, q: { queryKey: readonly unknown[]; state: { data: unknown } }): Promise<boolean> {
    const reload = vi.fn();
    vi.stubGlobal("window", { location: { reload } });
    try {
      onQueryError(error, q);
      await new Promise((resolve) => setTimeout(resolve, 0));
      return reload.mock.calls.length > 0;
    } finally {
      vi.unstubAllGlobals();
    }
  }

  it("loads the page again when the server refuses the person the copy showed", async () => {
    expect(await reloads(refused, { queryKey: meQuery.queryKey, state: { data: me } })).toBe(true);
    expect(await reloads(new ApiError(401, "unauthorized", "Sign in."), { queryKey: meQuery.queryKey, state: { data: me } })).toBe(true);
  });

  it("leaves to the page a refusal with nothing shown, and any other failure", async () => {
    // Nothing was shown from the copy: the page shows why, and loading it again would loop.
    expect(await reloads(refused, { queryKey: meQuery.queryKey, state: { data: undefined } })).toBe(false);
    expect(await reloads(refused, { queryKey: foldersQuery("mbx_a").queryKey, state: { data: [] } })).toBe(false);
    expect(await reloads(new ApiError(500, "internal", "x"), { queryKey: meQuery.queryKey, state: { data: me } })).toBe(false);
    expect(await reloads(new TypeError("Failed to fetch"), { queryKey: meQuery.queryKey, state: { data: me } })).toBe(false);
  });
});
