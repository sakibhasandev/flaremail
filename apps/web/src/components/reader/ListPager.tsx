// Going to the next or previous message of the list that the open one is in.

import { useMemo, useState } from "react";
import { getRouteApi, useNavigate } from "@tanstack/react-router";
import { useInfiniteQuery } from "@tanstack/react-query";
import { ChevronLeft, ChevronRight } from "../icons";
import type { Folder, MessageSummary } from "@flaremail/api";
import { keepInPlace, messagesQuery, pinAt, useSearchSort, viewLists, type ListParams, type PagerPin } from "../../lib/queries";
import { listCounts } from "../../lib/conversations";
import { categoryPrefs, inboxType as inboxTypePref, TAB_CATEGORIES } from "../../lib/display";
import { findFolder } from "../../lib/format";
import { IconButton } from "../ui";

const reader = getRouteApi("/$mailboxId/_mail/$folder/$messageId");

/**
 * Where the open message is in the list behind it, and opening the newer or older one. It is the
 * same list the page behind shows, in the same order, so they follow it: an Unread first or
 * Starred first inbox's first section, then the other. The open message stays where it was
 * when it was opened (see `keepInPlace`).
 */
export function useListPager(mailboxId: string, slug: string, id: string, folders: Folder[]) {
  const navigate = useNavigate();
  const search = reader.useSearch();
  const listFolder = findFolder(folders, slug);
  const prefs = categoryPrefs.use();
  const type = inboxTypePref.use();
  const tabs = TAB_CATEGORIES.filter((c) => prefs.tabs.includes(c));
  const sort = useSearchSort(mailboxId, search.sort);
  const lists = listFolder ? viewLists(listFolder, { q: search.q, sort, category: search.category, type, tabs }) : [{ folder: "inbox" }];
  const [params, restParams] = lists as [ListParams, ListParams | undefined];
  const first = useInfiniteQuery(messagesQuery(mailboxId, params));
  const rest = useInfiniteQuery({ ...messagesQuery(mailboxId, restParams ?? params), enabled: restParams !== undefined });
  const loaded = useMemo(
    (): [MessageSummary[], MessageSummary[]] => [
      first.data?.pages.flatMap((page) => page.items) ?? [],
      restParams ? (rest.data?.pages.flatMap((page) => page.items) ?? []) : [],
    ],
    [first.data, restParams, rest.data],
  );
  const { kept, firstItems, restItems } = useKeptInPlace(loaded, id);
  const items = useMemo(() => [...firstItems, ...restItems], [firstItems, restItems]);
  const position = items.findIndex((item) => item.id === id);
  // The section the open message is in, which loads more at its own end.
  const inFirst = position < firstItems.length;
  const section = inFirst ? first : rest;
  const sectionEnd = inFirst ? firstItems.length : items.length;
  const go = async (step: number) => {
    let next = items[position + step];
    if (step > 0 && position + step >= sectionEnd && section.hasNextPage) {
      const page = await section.fetchNextPage();
      const more = page.data?.pages.flatMap((part) => part.items) ?? [];
      next = keepInPlace(inFirst ? [more, loaded[1]] : [loaded[0], more], kept).flat()[position + step];
    }
    if (!next) return;
    if (folders.some((f) => f.id === next.folder_id && f.role === "drafts")) {
      void navigate({ to: "/$mailboxId/compose", params: { mailboxId }, search: { draft: next.id } });
    } else {
      void navigate({ to: "/$mailboxId/$folder/$messageId", params: { mailboxId, folder: slug, messageId: next.id }, search });
    }
  };
  const total = pagerTotal(params, restParams, listFolder, items.length, first.hasNextPage);
  const hasNext =
    !first.isFetchingNextPage && !rest.isFetchingNextPage && (items[position + 1] !== undefined || (position >= 0 && section.hasNextPage));
  /** The open message's row in the list, and the rows either side, to load ahead. */
  const current = position >= 0 ? items[position] : undefined;
  const neighbors = [items[position - 1], items[position + 1]].filter((x): x is MessageSummary => x !== undefined && position >= 0).map((x) => x.id);
  return { position, total, go, hasNext, current, neighbors };
}

/** The pager's count, the N in "3 of N". A filtered list counts what it has loaded; a whole folder knows its size, sectioned or not. */
function pagerTotal(params: ListParams, restParams: ListParams | undefined, listFolder: Folder | undefined, loaded: number, more: boolean): number | string {
  if (!restParams && (params.q || params.is || params.category)) return `${loaded}${more ? "+" : ""}`;
  if (params.group) return listCounts(listFolder).total;
  return listFolder?.total ?? loaded;
}

/** The lists with the open message kept where it was when it was first found in them (see `keepInPlace`). */
function useKeptInPlace(loaded: [MessageSummary[], MessageSummary[]], id: string) {
  // Where the open message was when it was first found in the lists.
  const [pin, setPin] = useState<PagerPin>();
  const found = pin?.item.id === id ? undefined : pinAt(loaded, id);
  if (found) setPin(found);
  const kept = pin?.item.id === id ? pin : undefined;
  const [firstItems, restItems] = useMemo(() => keepInPlace(loaded, kept), [loaded, kept]);
  return { kept, firstItems, restItems };
}

export function ListPager({ pager }: { pager: ReturnType<typeof useListPager> }) {
  if (pager.position < 0) return null;
  return (
    <div className="ml-auto flex items-center text-xs tabular-nums text-muted">
      <span className="hidden pr-2 sm:inline">{pager.position + 1} of {pager.total}</span>
      <IconButton round label="Previous message" disabled={!pager.position} onClick={() => void pager.go(-1)}><ChevronLeft className="size-5" /></IconButton>
      <IconButton round label="Next message" disabled={!pager.hasNext} onClick={() => void pager.go(1)}><ChevronRight className="size-5" /></IconButton>
    </div>
  );
}
