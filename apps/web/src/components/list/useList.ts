// What a list of messages works from: its layout, its pages, the rows ticked, and what acting on them moves.

import { useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "@tanstack/react-router";
import { useInfiniteQuery, useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import type { Category, Folder, MessageSummary, SearchSort } from "@flaremail/api";
import { fetchThread, meQuery, messageQuery, messagesQuery, viewLists, type ListParams } from "../../lib/queries";
import { useRemoveMessages } from "../../lib/actions";
import { rowIds, rowIdsInFolder } from "../../lib/conversations";
import { STARRED } from "../../lib/format";
import { categoryPrefs, inboxType as inboxTypePref, TAB_CATEGORIES } from "../../lib/display";
import { useToast } from "../ui";

/** How the list is laid out: inbox tabs, or the inbox split into Unread first or Starred first sections. */
export function useListView(folder: Folder, q: string | undefined, sort: SearchSort, category: Category | undefined) {
  const type = inboxTypePref.use();
  const { tabs: tabPrefs, chips } = categoryPrefs.use();
  const isInbox = folder.role === "inbox" && !q;
  const lists = viewLists(folder, { q, sort, category, type, tabs: TAB_CATEGORIES.filter((c) => tabPrefs.includes(c)) });
  return {
    type,
    chips,
    isInbox,
    starredView: folder.id === STARRED.id,
    // Starred and search results hold messages from any folder, so the list's own folder says nothing about a row's.
    mixesFolders: folder.id === STARRED.id || Boolean(q),
    // Tabs show only with the default inbox type, as in Gmail.
    tabs: isInbox && type === "default" ? TAB_CATEGORIES.filter((c) => tabPrefs.includes(c)) : [],
    // What the list shows: one list, or Unread first and Starred first's two sections.
    lists,
    sectioned: lists.length > 1,
  };
}

export type ListView = ReturnType<typeof useListView>;

/** The list's messages, page by page: one list, or a sectioned inbox's two. */
export function useMessagePages(mailboxId: string, view: ListView) {
  const [first, second] = view.lists as [ListParams, ListParams | undefined];
  const query = useInfiniteQuery(messagesQuery(mailboxId, first));
  const rest = useInfiniteQuery({ ...messagesQuery(mailboxId, second ?? first), enabled: second !== undefined });
  const firstItems = useMemo(() => query.data?.pages.flatMap((p) => p.items) ?? [], [query.data]);
  const restItems = useMemo(() => (second ? (rest.data?.pages.flatMap((p) => p.items) ?? []) : []), [second, rest.data]);
  const messages = useMemo(() => [...firstItems, ...restItems], [firstItems, restItems]);
  return { query, rest, firstItems, restItems, messages };
}

export type MessagePages = ReturnType<typeof useMessagePages>;

/**
 * Gets opening a message under way before the click. The reader's code loads once the list
 * is on screen, rather than on the first click; and a message loads while the pointer rests
 * on its row, as the router does for links, so it is usually there by the time it is
 * clicked. Passing over a row on the way elsewhere loads nothing.
 */
export function useLoadOnIntent(mailboxId: string) {
  const qc = useQueryClient();
  const router = useRouter();
  useEffect(() => {
    void router.loadRouteChunk(router.routesById["/$mailboxId/_mail/$folder/$messageId"]);
  }, [router]);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  return (m: MessageSummary | null) => {
    window.clearTimeout(timer.current);
    if (m) timer.current = window.setTimeout(() => void qc.prefetchQuery(messageQuery(mailboxId, m.id)), 150);
  };
}

/** The rows ticked in the list. Rows that leave the list drop out of it. */
export function useSelection(messages: MessageSummary[]) {
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const rows = messages.filter((m) => selected.has(m.id));
  const all = messages.length > 0 && rows.length === messages.length;
  return {
    rows,
    all,
    has: (id: string) => selected.has(id),
    toggle: (id: string, on = !selected.has(id)) => {
      const next = new Set(selected);
      if (on) next.add(id);
      else next.delete(id);
      setSelected(next);
    },
    toggleAll: () => setSelected(all ? new Set() : new Set(messages.map((m) => m.id))),
    pick: (test: (m: MessageSummary) => boolean) => setSelected(new Set(messages.filter(test).map((m) => m.id))),
    clear: () => setSelected(new Set()),
    drop: (ids: string[]) => setSelected((s) => new Set([...s].filter((id) => !ids.includes(id)))),
  };
}

export type Selection = ReturnType<typeof useSelection>;

export type RemoveMessages = ReturnType<typeof useRemoveMessages>;

/**
 * What moving rows (archive, delete, junk, move, drag) moves: every message they stand
 * for, except in Starred, which mixes folders. There a conversation's row can stand for
 * a reply in Sent or a draft too, so only its messages in the row's own folder move, as
 * when the conversation is open; those are looked up first. Null, with the error shown,
 * when that fails.
 */
export function useMoveIds(mailboxId: string, mixesFolders: boolean) {
  const toast = useToast();
  return async (rows: MessageSummary[]): Promise<string[] | null> => {
    if (!mixesFolders) return rows.flatMap(rowIds);
    try {
      // Read straight from the server, not through the query cache: each move cancels the
      // mailbox's list queries, which would cancel a lookup there for the next move.
      const each = await Promise.all(
        rows.map(async (m) => (rowIds(m).length > 1 ? rowIdsInFolder(m, await fetchThread(mailboxId, m.thread_id)) : rowIds(m))),
      );
      return each.flat();
    } catch (err) {
      toast.error(err);
      return null;
    }
  };
}

export type MoveIds = ReturnType<typeof useMoveIds>;

/** The mailbox's addresses, lowercased, which show as "me". */
export function useOwnAddresses(mailboxId: string): Set<string> {
  const { data: me } = useSuspenseQuery(meQuery);
  return useMemo(() => new Set(me.mailboxes.find((x) => x.id === mailboxId)?.addresses.map((a) => a.toLowerCase())), [me, mailboxId]);
}

/**
 * The folder some rows came from, which decides what acting on them means (Archive is not
 * offered in Archive, Delete deletes for good in Trash): the list's own when given, or else
 * the one they share, as in Starred or search results, which mix folders. Undefined when
 * they share none.
 */
export function sourceFolder(rows: MessageSummary[], folders: Folder[], listFolder: Folder | undefined): Folder | undefined {
  if (listFolder) return listFolder;
  const ids = new Set(rows.map((m) => m.folder_id));
  return ids.size === 1 ? folders.find((f) => ids.has(f.id)) : undefined;
}
