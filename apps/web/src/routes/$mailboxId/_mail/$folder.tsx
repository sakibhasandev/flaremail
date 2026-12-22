import { useEffect } from "react";
import { createFileRoute, notFound, Outlet, useParams } from "@tanstack/react-router";
import { useSuspenseQuery } from "@tanstack/react-query";
import { CATEGORIES, type Category, type Folder } from "@flaremail/api";
import { aiSettingsQuery, foldersQuery, meQuery, useSearchSort } from "../../../lib/queries";
import { listCounts } from "../../../lib/conversations";
import { findFolder, folderPathLabel } from "../../../lib/format";
import { categoryPrefs, inboxType as inboxTypePref, readingPane } from "../../../lib/display";
import { useMediaQuery, WIDE } from "../../../components/Shell";
import { cx } from "../../../components/ui";
import { MessageList } from "../../../components/list/MessageList";
import { NothingOpen, SplitView } from "../../../components/list/SplitView";

interface ListSearch {
  q?: string;
  /** In the inbox: a category's tab, or its own list when it has no tab. */
  category?: Category;
  /** Search results newest first, chosen over the best matches first that search by meaning gives. */
  sort?: "newest";
}

export const Route = createFileRoute("/$mailboxId/_mail/$folder")({
  validateSearch: (search: Record<string, unknown>): ListSearch => ({
    q: typeof search.q === "string" && search.q.trim() ? search.q : undefined,
    category: CATEGORIES.includes(search.category as Category) ? (search.category as Category) : undefined,
    sort: search.sort === "newest" ? "newest" : undefined,
  }),
  loader: async ({ context, params }) => {
    const [folders] = await Promise.all([
      context.queryClient.ensureQueryData(foldersQuery(params.mailboxId)),
      // Whether search by meaning is on decides how search results are ordered, so it is known
      // before a search is first listed. Without it, searches list newest first.
      context.queryClient.ensureQueryData(aiSettingsQuery(params.mailboxId)).catch(() => undefined),
    ]);
    if (!findFolder(folders, params.folder)) throw notFound();
  },
  component: FolderView,
});

function FolderView() {
  const { mailboxId, folder: slug } = Route.useParams();
  const { q, category, sort: chosenSort } = Route.useSearch();
  const sort = useSearchSort(mailboxId, chosenSort);
  const messageId = useParams({ strict: false }).messageId;
  const { data: folders } = useSuspenseQuery(foldersQuery(mailboxId));
  const folder = findFolder(folders, slug);
  useListTitle(mailboxId, folder, q);
  // The split needs room: on narrow screens the message takes the list's place.
  const wide = useMediaQuery(WIDE);
  const pane = readingPane.use();
  const split = wide ? pane : "none";
  if (!folder) return null;
  const list = (
    <MessageList
      key={`${slug}:${q ?? ""}:${category ?? ""}:${sort}`}
      mailboxId={mailboxId}
      folder={folder}
      folders={folders}
      q={q}
      sort={sort}
      category={folder.role === "inbox" && !q ? category : undefined}
      splitAvailable={wide}
    />
  );
  if (split !== "none") {
    return <SplitView direction={split} list={list} reader={messageId !== undefined ? <Outlet /> : <NothingOpen />} />;
  }
  return (
    <div className="flex min-w-0 flex-1 flex-col">
      <section className={cx("@container min-h-0 flex-1 flex-col bg-surface md:rounded-2xl md:overflow-hidden", messageId === undefined ? "flex" : "hidden")}>
        {list}
      </section>
      {messageId !== undefined && <section className="pane-solid min-h-0 flex-1 bg-surface md:overflow-hidden md:rounded-2xl"><Outlet /></section>}
    </div>
  );
}

/** Titles the browser tab after the open list while it is shown. */
function useListTitle(mailboxId: string, folder: Folder | undefined, q: string | undefined) {
  const { data: me } = useSuspenseQuery(meQuery);
  const mailbox = me.mailboxes.find((m) => m.id === mailboxId);
  // With inbox tabs, the inbox's count is Primary's, as in the sidebar.
  const { tabs: tabPrefs } = categoryPrefs.use();
  const tabsShown = inboxTypePref.use() === "default" ? tabPrefs : [];
  const unseen = listCounts(folder).unseen - tabsShown.reduce((sum, c) => sum + listCounts(folder?.categories?.[c]).unseen, 0);
  // Like "Inbox (3) - alice@example.com - flaremail".
  const pageTitle = folder
    ? `${q ? "Search results" : folderPathLabel(folder)}${folder.role === "inbox" && unseen > 0 ? ` (${unseen})` : ""}` +
      ` - ${mailbox?.addresses[0] ?? mailbox?.display_name ?? ""} - flaremail`
    : "flaremail";
  useEffect(() => {
    document.title = pageTitle;
    return () => {
      document.title = "flaremail";
    };
  }, [pageTitle]);
}
