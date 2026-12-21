import { useContext, useEffect, useMemo, useRef, useState, type DragEvent, type KeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { createFileRoute, Link, notFound, Outlet, useNavigate, useParams, useRouter } from "@tanstack/react-router";
import { useInfiniteQuery, useMutation, useQuery, useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import {
  Archive,
  ChevronDown,
  Copy,
  Folder as FolderIcon,
  Inbox,
  FileText,
  Send,
  MailOpen,
  Mail,
  Package,
  Paperclip,
  RefreshCw,
  Search,
  ShieldAlert,
  SplitHorizontal,
  SplitVertical,
  CaretDown,
  Star,
  Trash2,
  X,
} from "../../../components/icons";
import {
  CATEGORIES,
  UNSUBSCRIBED_KEYWORD,
  type AttachmentPreview,
  type Category,
  type ConversationSummary,
  type EmptyFolderResult,
  type Folder,
  type FolderRole,
  type MessageSummary,
  type SearchSort,
} from "@flaremail/api";
import { api } from "../../../lib/api";
import {
  aiSettingsQuery,
  fetchThread,
  foldersQuery,
  keys,
  mbPath,
  meQuery,
  messageQuery,
  messagesQuery,
  tabPreviewQuery,
  useSearchSort,
  viewLists,
  type ListParams,
} from "../../../lib/queries";
import { useMessageActions, useRemoveMessages, type MessageActions } from "../../../lib/actions";
import { listCounts, rowIds, rowIdsInFolder, rowStarred, rowUnread } from "../../../lib/conversations";
import { displayName, findFolder, folderLabel, folderPathLabel, folderSlug, formatUsage, hasFlag, listDate, STARRED, viewQuery } from "../../../lib/format";
import { useHotkeys } from "../../../lib/hotkeys";
import { LiveStatusContext } from "../../../lib/live";
import {
  categoryPrefs,
  density as densityPref,
  inboxType as inboxTypePref,
  lastSplit,
  paneSize,
  readingPane,
  setReadingPane,
  TAB_CATEGORIES,
  type Density,
  type ReadingPane,
} from "../../../lib/display";
import { useMediaQuery, WIDE } from "../../../components/Shell";
import { CATEGORY_META } from "../../../components/categories";
import { Toggle } from "@base-ui/react/toggle";
import {
  CheckboxControl,
  Collapse,
  cx,
  EmptyState,
  ErrorBox,
  IconButton,
  Menu,
  MenuItem,
  MenuRadioGroup,
  MenuRadioItem,
  MenuTrigger,
  PlainButton,
  Spinner,
  Tip,
  useConfirm,
  useToast,
} from "../../../components/ui";
import { MoveMenu } from "../../../components/MoveMenu";
import { SearchChips } from "../../../components/SearchChips";
import { useUnsubscribe } from "../../../components/Unsubscribe";
import { endMessageDrag, startMessageDrag, useDropTargets } from "../../../lib/drag";
import { FileIcon } from "../../../components/FileIcon";
import { freshCode, showsDetails, trackingLink, useCopy } from "../../../components/KeyDetails";
import { HighlightSearch, Marked } from "../../../lib/highlight";
import { ArrivalScope, useArrival } from "../../../lib/motion";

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

/**
 * Gmail's split: the list and the open message side by side, or one above the other,
 * with a divider to drag (or move with the arrow keys) between them.
 */
function SplitView({ direction, list, reader }: { direction: Exclude<ReadingPane, "none">; list: ReactNode; reader: ReactNode }) {
  const size = paneSize.use()[direction];
  const box = useRef<HTMLDivElement>(null);
  const vertical = direction === "vertical";
  const resize = (percent: number) => {
    const next = Math.round(Math.min(80, Math.max(20, percent)));
    if (next !== paneSize.get()[direction]) paneSize.set({ ...paneSize.get(), [direction]: next });
  };
  const drag = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || !box.current) return;
    e.preventDefault();
    const rect = box.current.getBoundingClientRect();
    const handle = e.currentTarget;
    handle.setPointerCapture(e.pointerId);
    const move = (ev: PointerEvent) =>
      resize(vertical ? ((ev.clientX - rect.left) / rect.width) * 100 : ((ev.clientY - rect.top) / rect.height) * 100);
    const stop = () => {
      handle.removeEventListener("pointermove", move);
      handle.removeEventListener("pointerup", stop);
      handle.removeEventListener("pointercancel", stop);
    };
    handle.addEventListener("pointermove", move);
    handle.addEventListener("pointerup", stop);
    handle.addEventListener("pointercancel", stop);
  };
  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const step = { ArrowLeft: -2, ArrowUp: -2, ArrowRight: 2, ArrowDown: 2 }[e.key];
    if (step === undefined || (vertical ? e.key.startsWith("ArrowU") || e.key.startsWith("ArrowD") : e.key.startsWith("ArrowL") || e.key.startsWith("ArrowR"))) return;
    e.preventDefault();
    resize(size + step);
  };
  return (
    <div className="flex min-w-0 flex-1 flex-col">
      <div ref={box} className={cx("flex min-h-0 flex-1 overflow-hidden rounded-2xl bg-surface", vertical ? "flex-row" : "flex-col")}>
        <section className="@container flex min-h-0 min-w-0 shrink-0 flex-col" style={vertical ? { width: `${size}%` } : { height: `${size}%` }}>
          {list}
        </section>
        <div
          role="separator"
          aria-label="Resize the reading pane"
          aria-orientation={vertical ? "vertical" : "horizontal"}
          aria-valuenow={size}
          aria-valuemin={20}
          aria-valuemax={80}
          tabIndex={0}
          onPointerDown={drag}
          onKeyDown={onKey}
          className={cx(
            "relative z-10 shrink-0 touch-none bg-line outline-none transition-colors duration-150 ease-smooth hover:bg-accent focus-visible:bg-accent",
            vertical ? "w-px cursor-col-resize" : "h-px cursor-row-resize",
          )}
        >
          {/* A wider grip than the line itself. */}
          <span aria-hidden className={cx("absolute", vertical ? "inset-y-0 -right-1.5 -left-1.5" : "inset-x-0 -top-1.5 -bottom-1.5")} />
        </div>
        <section className="pane-solid flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">{reader}</section>
      </div>
    </div>
  );
}

/** The reading pane before a message is opened. */
function NothingOpen() {
  return (
    <div className="flex flex-1 animate-fade-in flex-col items-center justify-center gap-3 p-6 text-center text-muted">
      <Mail className="size-16 text-faint" />
      <p className="text-sm">No message selected</p>
    </div>
  );
}

/** Gmail's reading pane control: the button turns the split on and off; the arrow picks which split. */
function SplitControl() {
  const pane = readingPane.use();
  const last = lastSplit.use();
  const shown = pane === "none" ? last : pane;
  const Icon = shown === "horizontal" ? SplitHorizontal : SplitVertical;
  return (
    <div className="ml-1 flex items-center">
      <IconButton
        round
        label="Toggle split pane mode"
        tooltip={pane === "none" ? "Show the reading pane" : "Hide the reading pane"}
        render={<Toggle pressed={pane !== "none"} onPressedChange={(on) => setReadingPane(on ? last : "none")} />}
      >
        <Icon className="size-5" />
      </IconButton>
      <Menu
        align="end"
        trigger={
          <IconButton label="Split pane mode" className="-ml-1 w-5" render={<MenuTrigger />}>
            <CaretDown className="size-5" />
          </IconButton>
        }
      >
        <MenuRadioGroup value={pane} onValueChange={(v) => setReadingPane(v as ReadingPane)}>
          <MenuRadioItem value="none">No split</MenuRadioItem>
          <MenuRadioItem value="vertical">Vertical split</MenuRadioItem>
          <MenuRadioItem value="horizontal">Horizontal split</MenuRadioItem>
        </MenuRadioGroup>
      </Menu>
    </div>
  );
}

/** How the list is laid out: inbox tabs, or the inbox split into Unread first or Starred first sections. */
function useListView(folder: Folder, q: string | undefined, sort: SearchSort, category: Category | undefined) {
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

type ListView = ReturnType<typeof useListView>;

/** The list's messages, page by page: one list, or a sectioned inbox's two. */
function useMessagePages(mailboxId: string, view: ListView) {
  const [first, second] = view.lists as [ListParams, ListParams | undefined];
  const query = useInfiniteQuery(messagesQuery(mailboxId, first));
  const rest = useInfiniteQuery({ ...messagesQuery(mailboxId, second ?? first), enabled: second !== undefined });
  const firstItems = useMemo(() => query.data?.pages.flatMap((p) => p.items) ?? [], [query.data]);
  const restItems = useMemo(() => (second ? (rest.data?.pages.flatMap((p) => p.items) ?? []) : []), [second, rest.data]);
  const messages = useMemo(() => [...firstItems, ...restItems], [firstItems, restItems]);
  return { query, rest, firstItems, restItems, messages };
}

type MessagePages = ReturnType<typeof useMessagePages>;

/** What loading more of a list needs: an infinite query's. */
interface Pageable {
  hasNextPage: boolean;
  isFetchingNextPage: boolean;
  fetchNextPage: () => unknown;
}

/**
 * The end of a list, or of one section of a sectioned inbox: while it is in view, the
 * next page loads, with a spinner while it does.
 */
function LoadMore({ list }: { list: Pageable }) {
  const [el, setEl] = useState<HTMLDivElement | null>(null);
  const { hasNextPage, isFetchingNextPage, fetchNextPage } = list;
  useEffect(() => {
    if (!el || !hasNextPage || isFetchingNextPage) return;
    // Observing again after each page loads checks again whether the end is still in view.
    const io = new IntersectionObserver((entries) => {
      if (entries[0]?.isIntersecting) void fetchNextPage();
    });
    io.observe(el);
    return () => io.disconnect();
  }, [el, hasNextPage, isFetchingNextPage, fetchNextPage]);
  return (
    <>
      <div ref={setEl} className="h-px shrink-0" />
      {isFetchingNextPage && (
        <div className="flex animate-fade-in justify-center p-4">
          <Spinner />
        </div>
      )}
    </>
  );
}

/**
 * Gets opening a message under way before the click. The reader's code loads once the list
 * is on screen, rather than on the first click; and a message loads while the pointer rests
 * on its row, as the router does for links, so it is usually there by the time it is
 * clicked. Passing over a row on the way elsewhere loads nothing.
 */
function useLoadOnIntent(mailboxId: string) {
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
function useSelection(messages: MessageSummary[]) {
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

type Selection = ReturnType<typeof useSelection>;

type RemoveMessages = ReturnType<typeof useRemoveMessages>;

/**
 * What moving rows (archive, delete, junk, move, drag) moves: every message they stand
 * for, except in Starred, which mixes folders. There a conversation's row can stand for
 * a reply in Sent or a draft too, so only its messages in the row's own folder move, as
 * when the conversation is open; those are looked up first. Null, with the error shown,
 * when that fails.
 */
function useMoveIds(mailboxId: string, mixesFolders: boolean) {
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

type MoveIds = ReturnType<typeof useMoveIds>;

/** The mailbox's addresses, lowercased, which show as "me". */
function useOwnAddresses(mailboxId: string): Set<string> {
  const { data: me } = useSuspenseQuery(meQuery);
  return useMemo(() => new Set(me.mailboxes.find((x) => x.id === mailboxId)?.addresses.map((a) => a.toLowerCase())), [me, mailboxId]);
}

/**
 * The folder some rows came from, which decides what acting on them means (Archive is not
 * offered in Archive, Delete deletes for good in Trash): the list's own when given, or else
 * the one they share, as in Starred or search results, which mix folders. Undefined when
 * they share none.
 */
function sourceFolder(rows: MessageSummary[], folders: Folder[], listFolder: Folder | undefined): Folder | undefined {
  if (listFolder) return listFolder;
  const ids = new Set(rows.map((m) => m.folder_id));
  return ids.size === 1 ? folders.find((f) => ids.has(f.id)) : undefined;
}

function MessageList({
  mailboxId,
  folder,
  folders,
  q,
  sort,
  category,
  splitAvailable,
}: {
  mailboxId: string;
  folder: Folder;
  folders: Folder[];
  q?: string;
  /** How search results are ordered. */
  sort: SearchSort;
  category?: Category;
  /** Wide enough for a reading pane, so its control shows. */
  splitAvailable: boolean;
}) {
  const navigate = useNavigate();
  const openId = useParams({ strict: false }).messageId;
  const density = densityPref.use();
  const view = useListView(folder, q, sort, category);
  const pages = useMessagePages(mailboxId, view);
  const ai = useQuery(aiSettingsQuery(mailboxId));
  const { query, messages } = pages;
  const selection = useSelection(messages);
  const actions = useMessageActions(mailboxId, folders);
  const removeMessages = useRemoveMessages(actions);
  const moveIds = useMoveIds(mailboxId, view.mixesFolders);
  const unsubscribe = useUnsubscribe(mailboxId);
  const ownAddresses = useOwnAddresses(mailboxId);
  const intent = useLoadOnIntent(mailboxId);

  const open = (m: MessageSummary) => {
    if (findFolder(folders, "drafts")?.id === m.folder_id) {
      void navigate({ to: "/$mailboxId/compose", params: { mailboxId }, search: { draft: m.id } });
      return;
    }
    void navigate({
      to: "/$mailboxId/$folder/$messageId",
      params: { mailboxId, folder: folderSlug(folder), messageId: m.id },
      search: (prev) => prev,
    });
  };

  const openIndex = messages.findIndex((m) => m.id === openId);
  useHotkeys({
    j: () => {
      const next = messages[openIndex + 1] ?? (openIndex < 0 ? messages[0] : undefined);
      if (next) open(next);
    },
    k: () => {
      const prev = messages[openIndex - 1];
      if (prev) open(prev);
    },
    c: () => void navigate({ to: "/$mailboxId/compose", params: { mailboxId } }),
    x: () => {
      if (openId !== undefined) selection.toggle(openId);
    },
  });

  const renderRow = rowRenderer({
    mailboxId, folder, folders, q, category, view, density, openId, selection, actions, removeMessages, moveIds, unsubscribe, ownAddresses, open, intent,
  });

  // Gmail's filter chips, on every list but the inbox and its categories. They change the
  // view's query, such as `in:trash`, and a query back to that is the view itself again.
  const ownQuery = viewQuery(folder).trim();
  const showChips = Boolean(q) || folder.role !== "inbox";
  const applyQuery = (next: string) => {
    const query = next.trim();
    void navigate({
      to: "/$mailboxId/$folder",
      params: { mailboxId, folder: folderSlug(folder) },
      // A new search keeps the order chosen for the last.
      search: query && query !== ownQuery ? { q: query, ...(sort === "newest" && ai.data?.semantic_search && { sort: "newest" as const }) } : {},
    });
  };
  // Search by meaning orders search results best first, as Gmail does; newest first is a choice.
  const sortChoice =
    q && ai.data?.semantic_search
      ? {
          value: sort,
          onChange: (next: SearchSort) =>
            void navigate({
              to: "/$mailboxId/$folder",
              params: { mailboxId, folder: folderSlug(folder) },
              search: { q, ...(next === "newest" && { sort: "newest" as const }) },
            }),
        }
      : undefined;

  return (
    // The list opened again shows its rows as they are; rows that arrive later fade in.
    <ArrivalScope>
      <header className="border-b border-line px-2">
        {showChips && <SearchChips query={q ?? ownQuery} apply={applyQuery} messages={messages} sort={sortChoice} />}
        <div className="flex min-h-12 flex-wrap items-center gap-1">
          <SelectMenu selection={selection} />
          {selection.rows.length === 0 ? (
            <ListStatus query={query} count={view.sectioned ? null : rangeLabel(pages, folder, q, category, view)} />
          ) : (
            <BulkActions
              folders={folders}
              rows={selection.rows}
              from={sourceFolder(selection.rows, folders, view.mixesFolders ? undefined : folder)}
              actions={actions}
              removeMessages={removeMessages}
              moveIds={moveIds}
              clear={selection.clear}
            />
          )}
          {splitAvailable && <SplitControl />}
        </div>
        <ListHeading
          mailboxId={mailboxId}
          folder={folder}
          tabs={view.tabs}
          category={category}
          title={q ? "Search results" : folderPathLabel(folder)}
          onDropOn={(to, ids) => {
            void actions.categorize(ids, to);
            selection.drop(ids);
          }}
        />
      </header>

      <HighlightSearch q={q}>
      <div className="mail-list scroll-pane flex min-h-0 flex-1 flex-col">
        {(folder.role === "trash" || folder.role === "junk") && !q && folder.total > 0 && (
          <EmptyFolderBar
            mailboxId={mailboxId}
            folder={folder}
            role={folder.role}
            // A message open from the folder is gone too.
            onEmptied={() => openId !== undefined && void navigate({ to: "/$mailboxId/$folder", params: { mailboxId, folder: folderSlug(folder) } })}
          />
        )}
        <ListBody folder={folder} q={q} category={category} view={view} pages={pages} renderRow={renderRow} />
        {/* A sectioned inbox's sections each load more at their own end. */}
        {!view.sectioned && <LoadMore list={pages.query} />}
        <ListFooter mailboxId={mailboxId} folders={folders} />
      </div>
      </HighlightSearch>
    </ArrivalScope>
  );
}

/** What each row of the list needs from the list. */
interface RowEnv {
  mailboxId: string;
  folder: Folder;
  folders: Folder[];
  q?: string;
  category?: Category;
  view: ListView;
  density: Density;
  openId?: string;
  selection: Selection;
  actions: MessageActions;
  removeMessages: RemoveMessages;
  moveIds: MoveIds;
  unsubscribe: ReturnType<typeof useUnsubscribe>;
  ownAddresses: Set<string>;
  open: (m: MessageSummary) => void;
  intent: (m: MessageSummary | null) => void;
}

function rowRenderer({ mailboxId, folder, folders, category, view, density, openId, selection, actions, removeMessages, moveIds, unsubscribe, ownAddresses, open, intent }: RowEnv) {
  const sentLike = folder.role === "sent" || folder.role === "drafts";
  return (m: MessageSummary) => {
    const own = folders.find((f) => f.id === m.folder_id) ?? folder;
    const unread = rowUnread(m);
    const starred = rowStarred(m);
    const ids = rowIds(m);
    return (
      <MessageRow
        key={m.id}
        m={m}
        unread={unread}
        starred={starred}
        ownAddresses={ownAddresses}
        folders={folders}
        showFolder={view.mixesFolders}
        sentLike={sentLike}
        density={density}
        // A category named on the row, unless the list is that category's own.
        chip={m.category && view.chips.includes(m.category) && m.category !== category ? m.category : undefined}
        active={m.id === openId}
        selected={selection.has(m.id)}
        onSelect={(on) => selection.toggle(m.id, on)}
        onOpen={() => open(m)}
        onIntent={(on) => intent(on ? m : null)}
        // As in Gmail: a star goes on the newest message, and comes off them all.
        onStar={() => actions.setFlagged(starred ? ids : [m.id], !starred)}
        onArchive={own.role === "archive" ? undefined : () => void moveIds([m]).then((moved) => moved && actions.archive(moved))}
        deleteLabel={own.role === "trash" ? "Delete forever" : "Delete"}
        onDelete={() => void moveIds([m]).then((moved) => moved && removeMessages(moved, own))}
        onToggleRead={() => actions.setRead(ids, unread)}
        onUnsubscribe={
          m.list_unsubscribe && !m.flags.includes(UNSUBSCRIBED_KEYWORD)
            ? () => void unsubscribe.run(m.id, displayName(m.from), m.list_unsubscribe!)
            : undefined
        }
        unsubscribing={unsubscribe.pendingId === m.id}
        onDragStart={(e) => {
          // A selected row brings the whole selection, as in Gmail; any other row goes alone.
          const rows = selection.has(m.id) ? selection.rows : [m];
          const from = sourceFolder(rows, folders, view.mixesFolders ? undefined : folder);
          startMessageDrag(e, { mailboxId, label: dragLabel(rows, view.mixesFolders), ids: () => moveIds(rows), from });
        }}
      />
    );
  };
}

/** The chip under the pointer: how many messages, or in Starred, where that is looked up on dropping, conversations. */
function dragLabel(rows: MessageSummary[], mixesFolders: boolean): string {
  if (mixesFolders && rows.some((m) => rowIds(m).length > 1)) return `Move ${rows.length} ${rows.length === 1 ? "conversation" : "conversations"}`;
  const n = rows.flatMap(rowIds).length;
  return `Move ${n} ${n === 1 ? "message" : "messages"}`;
}

/** The Select all box, and its menu of which rows to tick. */
function SelectMenu({ selection }: { selection: Selection }) {
  return (
    <div className="mr-1 flex items-center rounded-md hover:bg-hover has-data-popup-open:bg-hover">
      <span className="grid size-8 place-items-center">
        <CheckboxControl
          aria-label="Select all"
          checked={selection.all}
          indeterminate={selection.rows.length > 0 && !selection.all}
          onCheckedChange={() => selection.toggleAll()}
        />
      </span>
      <Menu
        trigger={
          <IconButton round label="Select" className="-ml-1.5 w-5 hover:bg-transparent" render={<MenuTrigger />}>
            <ChevronDown className="size-3.5" />
          </IconButton>
        }
      >
        <MenuItem onClick={() => selection.pick(() => true)}>All</MenuItem>
        <MenuItem onClick={selection.clear}>None</MenuItem>
        <MenuItem onClick={() => selection.pick((m) => !rowUnread(m))}>Read</MenuItem>
        <MenuItem onClick={() => selection.pick(rowUnread)}>Unread</MenuItem>
        <MenuItem onClick={() => selection.pick(rowStarred)}>Starred</MenuItem>
        <MenuItem onClick={() => selection.pick((m) => !rowStarred(m))}>Unstarred</MenuItem>
      </Menu>
    </div>
  );
}

/**
 * With nothing selected: Refresh, and how many rows the list shows of how many (`count`, when
 * known). Refresh turns to a spinner while a refresh it started runs; the list refreshing by
 * itself, as when it opens again or new mail comes, shows nothing, as in Gmail.
 */
function ListStatus({ query, count }: { query: MessagePages["query"]; count: string | null }) {
  const [refreshing, setRefreshing] = useState(false);
  return (
    <>
      {refreshing ? (
        <Spinner className="mx-2" />
      ) : (
        <IconButton
          round
          label="Refresh"
          onClick={() => {
            setRefreshing(true);
            void query.refetch().finally(() => setRefreshing(false));
          }}
        >
          <RefreshCw className="size-5" />
        </IconButton>
      )}
      {count !== null && <span className="ml-auto px-2 text-xs tabular-nums text-muted">{count}</span>}
    </>
  );
}

/** Like "1–50 of 120", or "50+ results" for a search. Null while there is nothing to count. */
function rangeLabel(pages: MessagePages, folder: Folder, q: string | undefined, category: Category | undefined, view: ListView): string | null {
  const { query, messages } = pages;
  if (query.isPending || query.isError || messages.length === 0) return null;
  const shown = messages.length;
  const more = query.hasNextPage ? "+" : "";
  if (q) return `${shown}${more} ${shown === 1 && !query.hasNextPage ? "result" : "results"}`;
  if (view.starredView) return `1–${shown} of ${shown}${more}`;
  return `1–${shown} of ${Math.max(listTotal(folder, category, view.tabs), shown)}`;
}

/**
 * What to do with the selected rows, each bringing its conversation (see `useMoveIds`). The
 * actions follow the folder the rows came from, so Delete deletes for good only in Trash.
 */
function BulkActions({
  folders,
  rows,
  from,
  actions,
  removeMessages,
  moveIds,
  clear,
}: {
  folders: Folder[];
  rows: MessageSummary[];
  /** The folder the rows came from, or undefined when they came from several. */
  from: Folder | undefined;
  actions: MessageActions;
  removeMessages: RemoveMessages;
  moveIds: MoveIds;
  clear: () => void;
}) {
  const ids = rows.flatMap(rowIds);
  const anyUnread = rows.some(rowUnread);
  /** Moves the rows with `fn`, then clears the selection, unless `fn` resolves false (Delete forever not confirmed). */
  const moveRows = (fn: (ids: string[]) => Promise<unknown>) =>
    void moveIds(rows).then(async (moved) => {
      if (moved && (await fn(moved)) !== false) clear();
    });
  return (
    <>
      <span className="animate-fade-in pr-1 text-sm text-muted">{rows.length} selected</span>
      <div className="flex flex-1 animate-[slide-in-from-right_220ms_var(--ease-smooth)_backwards] items-center justify-end">
        {from?.role !== "archive" && (
          <IconButton round label="Archive" onClick={() => moveRows(actions.archive)}>
            <Archive className="size-5" />
          </IconButton>
        )}
        {from?.role === "junk" ? (
          <IconButton round label="Not junk" onClick={() => moveRows(actions.notJunk)}>
            <Inbox className="size-5" />
          </IconButton>
        ) : (
          <IconButton round label="Move to Junk" onClick={() => moveRows(actions.junk)}>
            <ShieldAlert className="size-5" />
          </IconButton>
        )}
        <IconButton round
          label={from?.role === "trash" ? "Delete forever" : "Delete"}
          onClick={() => moveRows((moved) => removeMessages(moved, from))}
        >
          <Trash2 className="size-5" />
        </IconButton>
        <IconButton round
          label={anyUnread ? "Mark as read" : "Mark as unread"}
          onClick={() => {
            actions.setRead(ids, anyUnread);
            clear();
          }}
        >
          {anyUnread ? <MailOpen className="size-5" /> : <Mail className="size-5" />}
        </IconButton>
        <MoveMenu folders={folders} exclude={from?.id} onPick={(f) => moveRows((moved) => actions.move(moved, f))} />
        <IconButton round label="Clear selection" onClick={clear}>
          <X className="size-5" />
        </IconButton>
      </div>
    </>
  );
}

/** Under the toolbar: the inbox's tabs, or else a heading only screen readers announce. */
function ListHeading({
  mailboxId,
  folder,
  tabs,
  category,
  title,
  onDropOn,
}: {
  mailboxId: string;
  folder: Folder;
  tabs: Category[];
  category: Category | undefined;
  title: string;
  onDropOn: (category: Category | "primary", ids: string[]) => void;
}) {
  if (tabs.length > 0 && (!category || tabs.includes(category))) {
    return <CategoryTabs mailboxId={mailboxId} folder={folder} tabs={tabs} current={category ?? "primary"} onDropOn={onDropOn} />;
  }
  // Gmail shows no title over the list: the sidebar and the search box name the view.
  return <h1 className="sr-only">{category ? CATEGORY_META[category].label : title}</h1>;
}

/** The rows, or why there are none yet. */
function ListBody({
  folder,
  q,
  category,
  view,
  pages,
  renderRow,
}: {
  folder: Folder;
  q: string | undefined;
  category: Category | undefined;
  view: ListView;
  pages: MessagePages;
  renderRow: (m: MessageSummary) => ReactNode;
}) {
  const { query, messages } = pages;
  if (view.sectioned) return <InboxSections folder={folder} type={view.type} pages={pages} renderRow={renderRow} />;
  if (query.isPending) return <ListLoading />;
  if (query.isError) {
    return (
      <div className="p-3">
        <ErrorBox error={query.error} onRetry={() => void query.refetch()} />
      </div>
    );
  }
  if (messages.length > 0) {
    return (
      <div role="list" aria-label="Messages">
        {messages.map(renderRow)}
      </div>
    );
  }
  // An inbox tab, or a category's own list, says which.
  const tab =
    view.isInbox && (category || view.tabs.length > 0)
      ? { name: CATEGORY_META[category ?? "primary"].label, isTab: !category || view.tabs.includes(category) }
      : undefined;
  return <FolderEmpty role={q ? "search" : view.starredView ? "starred" : folder.role} tab={tab} />;
}

/** An Unread first or Starred first inbox: those messages, then everything else. */
function InboxSections({
  folder,
  type,
  pages,
  renderRow,
}: {
  folder: Folder;
  type: ListView["type"];
  pages: MessagePages;
  renderRow: (m: MessageSummary) => ReactNode;
}) {
  const starred = type === "starred";
  const counts = listCounts(folder);
  return (
    <>
      <ListSection
        title={starred ? "Starred" : "Unread"}
        count={starred ? `${pages.firstItems.length}${pages.query.hasNextPage ? "+" : ""}` : String(counts.unseen)}
        query={pages.query}
        empty={starred ? "No starred messages. Star a message to keep it up here." : "You've read everything in your inbox."}
      >
        {pages.firstItems.map(renderRow)}
      </ListSection>
      <ListSection
        title="Everything else"
        count={starred ? undefined : String(Math.max(counts.total - counts.unseen, 0))}
        query={pages.rest}
        empty="Nothing else here."
      >
        {pages.restItems.map(renderRow)}
      </ListSection>
    </>
  );
}

function MessageRow({
  m,
  unread,
  starred: flagged,
  ownAddresses,
  folders,
  showFolder,
  sentLike,
  density,
  chip,
  active,
  selected,
  onSelect,
  onOpen,
  onStar,
  onArchive,
  deleteLabel,
  onDelete,
  onToggleRead,
  onUnsubscribe,
  unsubscribing,
  onDragStart,
  onIntent,
}: {
  m: MessageSummary;
  /** The row's, which for a conversation is any of its messages'. */
  unread: boolean;
  starred: boolean;
  /** The mailbox's addresses, which show as "me". */
  ownAddresses: Set<string>;
  folders: Folder[];
  showFolder: boolean;
  sentLike: boolean;
  density: Density;
  chip?: Category;
  active: boolean;
  selected: boolean;
  onSelect: (on: boolean) => void;
  onOpen: () => void;
  onStar: () => void;
  /** Left out where archiving does not apply. */
  onArchive?: () => void;
  deleteLabel: string;
  onDelete: () => void;
  onToggleRead: () => void;
  /** Mail from a list: Gmail's Unsubscribe among the hover actions. */
  onUnsubscribe?: () => void;
  unsubscribing?: boolean;
  /** Dragging the row onto a folder in the sidebar moves it. */
  onDragStart: (e: DragEvent<HTMLDivElement>) => void;
  /** The pointer came to rest on the row (true), or left it (false). */
  onIntent: (on: boolean) => void;
}) {
  const own = folders.find((f) => f.id === m.folder_id);
  // In search results each message shows what its own folder would show.
  const outgoing = showFolder ? own?.role === "sent" || own?.role === "drafts" : sentLike;
  const copy = useCopy();
  const code = showsDetails(own?.role) ? freshCode(m) : null;
  const track = showsDetails(own?.role) ? trackingLink(m.details) : null;
  // Only the default density shows attachments under the message.
  const files = density === "default" ? (m.attachment_preview ?? []) : [];
  const compact = density === "compact";
  // Dropped once the fade has played: shown again after a message is closed, the list would replay it.
  const [entering, setEntering] = useState(useArrival());
  return (
    <div
      role="listitem"
      data-entering={entering || undefined}
      onAnimationEnd={(e) => e.target === e.currentTarget && setEntering(false)}
      className={cx(
        "mail-row group relative flex cursor-pointer items-center gap-3 border-b border-line/70 px-4 hover:z-10 hover:bg-row-hover",
        compact ? "py-1 sm:min-h-8" : "py-2 sm:min-h-10",
        rowBackground(active || selected, unread),
      )}
      onClick={onOpen}
      onPointerEnter={(e) => e.pointerType === "mouse" && onIntent(true)}
      onPointerLeave={() => onIntent(false)}
      draggable
      onDragStart={onDragStart}
      onDragEnd={endMessageDrag}
    >
      <RowMarks m={m} selected={selected} onSelect={onSelect} flagged={flagged} onStar={onStar} top={files.length > 0} />
      <PlainButton onClick={(e) => { e.stopPropagation(); onOpen(); }}
        className="grid min-w-0 flex-1 grid-cols-[minmax(0,1fr)_auto] items-baseline gap-x-3 text-left @2xl:grid-cols-[12.5rem_minmax(0,1fr)_auto]">
        <RowFrom m={m} outgoing={outgoing} ownAddresses={ownAddresses} unread={unread} />
        <RowSubject m={m} outgoing={outgoing} folder={showFolder ? own : undefined} chip={chip} code={code} unread={unread} />
        <RowDate m={m} unread={unread} paperclip={m.has_attachments && files.length === 0} />
        {files.length > 0 && <RowAttachments files={files} />}
      </PlainButton>
      <RowActions
        compact={compact}
        unread={unread}
        onArchive={onArchive}
        deleteLabel={deleteLabel}
        onDelete={onDelete}
        onToggleRead={onToggleRead}
        onUnsubscribe={onUnsubscribe}
        unsubscribing={unsubscribing}
        onCopyCode={code ? () => copy(code, "Code") : undefined}
        track={track}
      />
    </div>
  );
}

function rowBackground(highlighted: boolean, unread: boolean): string {
  if (highlighted) return "bg-selected";
  return unread ? "bg-surface" : "bg-read-row";
}

/** The row's tick box and star, which act on the row without opening it. */
function RowMarks({
  m,
  selected,
  onSelect,
  flagged,
  onStar,
  top,
}: {
  m: MessageSummary;
  selected: boolean;
  onSelect: (on: boolean) => void;
  flagged: boolean;
  onStar: () => void;
  /** At the top of a row tall with attachments, rather than in the middle. */
  top: boolean;
}) {
  return (
    <div className={cx("flex shrink-0 flex-col items-center gap-1 sm:flex-row sm:gap-2", top && "self-start")} onClick={(e) => e.stopPropagation()}>
      <CheckboxControl aria-label={`Select ${m.subject || "message"}`} checked={selected} onCheckedChange={onSelect} />
      <Toggle
        aria-label="Star"
        pressed={flagged}
        onPressedChange={onStar}
        className="rounded-full p-1 transition-[background-color,scale] duration-150 ease-smooth hover:bg-hover active:scale-75"
      >
        <Star filled={flagged} className={cx("size-[18px] transition-colors duration-150", flagged ? "text-amber-400" : "text-faint")} />
      </Toggle>
    </div>
  );
}

/** Who the row is from, and how many messages its conversation has. */
function RowFrom({ m, outgoing, ownAddresses, unread }: { m: MessageSummary; outgoing: boolean; ownAddresses: Set<string>; unread: boolean }) {
  const count = m.conversation?.count ?? 1;
  return (
    <span className={cx("truncate", unread ? "font-semibold text-fg" : "text-read-fg")}>
      <RowCorrespondents m={m} outgoing={outgoing} ownAddresses={ownAddresses} />
      {count > 1 && <span className="ml-1.5 text-xs font-normal text-muted tabular-nums">{count}</span>}
    </span>
  );
}

// On devices that hover, the row's actions take the date's place while the
// pointer is over the row or keyboard focus is in it.
const REVEAL_ACTIONS = "sm:group-hover:flex sm:group-has-[:focus-visible]:flex";
const HIDE_FOR_ACTIONS = "sm:group-hover:invisible sm:group-has-[:focus-visible]:invisible";

/** Who the row is from, or for mail sent from here, who it went to. */
function RowCorrespondents({ m, outgoing, ownAddresses }: { m: MessageSummary; outgoing: boolean; ownAddresses: Set<string> }) {
  if (outgoing) {
    return m.to.length ? <>To: <Marked text={m.to.map((a) => displayName(a)).join(", ")} part="recipients" /></> : "To: (no recipients)";
  }
  if (m.conversation && m.conversation.senders.length > 1) {
    return <SenderNames senders={m.conversation.senders} ownAddresses={ownAddresses} />;
  }
  return <Marked text={displayName(m.from)} part="sender" />;
}

/** The subject and the start of the text, after any Draft mark, folder and category. */
function RowSubject({
  m,
  outgoing,
  folder,
  chip,
  code,
  unread,
}: {
  m: MessageSummary;
  outgoing: boolean;
  /** The row's folder, where the list mixes folders. */
  folder: Folder | undefined;
  chip: Category | undefined;
  /** A new sign-in code found in the message, which the row's actions copy. */
  code: string | null;
  unread: boolean;
}) {
  return (
    <span className="col-span-2 row-start-2 flex min-w-0 items-baseline gap-1.5 @2xl:col-span-1 @2xl:col-start-2 @2xl:row-start-1">
      {hasFlag(m.flags, "\\Draft") && !outgoing && <span className="text-xs text-danger">Draft</span>}
      {folder && <span className="truncate rounded bg-hover px-1.5 text-xs">{folderLabel(folder)}</span>}
      {chip && <span className="shrink-0 rounded bg-hover px-1.5 text-xs text-fg">{CATEGORY_META[chip].label}</span>}
      {code && <span className="shrink-0 rounded border border-line-strong px-1.5 font-mono text-xs tracking-wider text-fg" aria-label={`Code ${code}`}>{code}</span>}
      <span className={cx("truncate", unread ? "font-semibold text-fg" : "text-read-fg")}>{m.subject ? <Marked text={m.subject} part="subject" /> : "(no subject)"}</span>
      {m.snippet && <span className="hidden min-w-0 flex-1 truncate text-muted sm:block">– <Marked text={m.snippet} part="body" /></span>}
    </span>
  );
}

function RowDate({ m, unread, paperclip }: { m: MessageSummary; unread: boolean; paperclip: boolean }) {
  return (
    <span className={cx("col-start-2 row-start-1 flex items-center gap-2 @2xl:col-start-3", HIDE_FOR_ACTIONS)}>
      {paperclip && <Paperclip className="size-3.5 text-muted" aria-label="Has attachments" />}
      <time className={cx("text-xs", unread ? "font-semibold" : "text-muted")} dateTime={new Date(m.received_at).toISOString()}>
        {listDate(m.date ?? m.received_at)}
      </time>
    </span>
  );
}

function RowAttachments({ files }: { files: AttachmentPreview[] }) {
  return (
    <span className="col-span-2 row-start-3 flex min-w-0 items-center gap-2 overflow-hidden pt-1.5 pb-0.5 @2xl:col-span-1 @2xl:col-start-2 @2xl:row-start-2" aria-label={`Attachments: ${files.map((f) => f.filename).join(", ")}`}>
      {/* Two chips fit a phone's width, three a wider screen's. */}
      {files.slice(0, 3).map((f, i) => <AttachmentChip key={i} file={f} hideOnPhone={i === 2} />)}
      {files.length > 2 && <span className={cx("shrink-0 text-xs text-muted", files.length === 3 && "sm:hidden")}>
        <span className="sm:hidden">+{files.length - 2}</span>
        <span className="hidden sm:inline">+{files.length - 3}</span>
      </span>}
    </span>
  );
}

/** A text action among a row's hover actions, as Gmail shows Unsubscribe. */
const ROW_PILL = "mr-1.5 inline-flex h-7 shrink-0 items-center rounded-md border border-line-strong px-2.5 text-[13px] font-medium hover:bg-hover";

/** The row's own actions, shown in place of its date while it is hovered or focused. */
function RowActions({
  compact,
  unread,
  onArchive,
  deleteLabel,
  onDelete,
  onToggleRead,
  onUnsubscribe,
  unsubscribing,
  onCopyCode,
  track,
}: {
  compact: boolean;
  unread: boolean;
  onArchive?: () => void;
  deleteLabel: string;
  onDelete: () => void;
  onToggleRead: () => void;
  onUnsubscribe?: () => void;
  unsubscribing?: boolean;
  /** A new sign-in code in the message: Copy code among the actions. */
  onCopyCode?: () => void;
  /** A tracking number whose carrier flaremail knows: Track package among the actions. */
  track?: { url: string; carrier: string } | null;
}) {
  return (
    <div
      className={cx(
        // Shown again from display: none on each hover, so the fade replays.
        "absolute top-0 right-2 hidden animate-[fade-in_120ms_var(--ease-smooth)_backwards] items-center gap-0.5 bg-inherit pl-2",
        compact ? "h-8" : "h-10",
        REVEAL_ACTIONS,
      )}
      onClick={(e) => e.stopPropagation()}
    >
      {onCopyCode && (
        <PlainButton onClick={onCopyCode} className={cx(ROW_PILL, "gap-1.5")}>
          <Copy className="size-4" />
          Copy code
        </PlainButton>
      )}
      {track && (
        <a href={track.url} target="_blank" rel="noopener noreferrer" className={cx(ROW_PILL, "gap-1.5")} aria-label={`Track package with ${track.carrier}`}>
          <Package className="size-4" />
          Track package
        </a>
      )}
      {onUnsubscribe && (
        <PlainButton
          onClick={onUnsubscribe}
          disabled={unsubscribing}
          className={cx(ROW_PILL, "disabled:opacity-60")}
        >
          {unsubscribing ? "Unsubscribing…" : "Unsubscribe"}
        </PlainButton>
      )}
      {onArchive && (
        <IconButton label="Archive" round onClick={onArchive}>
          <Archive className="size-5" />
        </IconButton>
      )}
      <IconButton label={deleteLabel} round onClick={onDelete}>
        <Trash2 className="size-5" />
      </IconButton>
      <IconButton label={unread ? "Mark as read" : "Mark as unread"} round onClick={onToggleRead}>
        {unread ? <MailOpen className="size-5" /> : <Mail className="size-5" />}
      </IconButton>
    </div>
  );
}

/**
 * A conversation's senders as Gmail names them: first names, "me" for the
 * mailbox, the unread ones bold, and a long list shortened to its first and
 * last two.
 */
function SenderNames({ senders, ownAddresses }: { senders: ConversationSummary["senders"]; ownAddresses: Set<string> }) {
  const named = senders.map((s) => ({
    name: ownAddresses.has(s.address.toLowerCase()) ? "me" : displayName(s).split(/\s+/)[0]!,
    unread: s.unread,
  }));
  const shown = named.length > 3 ? [named[0]!, null, ...named.slice(-2)] : named;
  return (
    <>
      {shown.map((s, i) => (
        <span key={i}>
          {i > 0 && (s && shown[i - 1] ? ", " : " ")}
          {s ? <span className={s.unread ? "font-semibold" : "font-normal"}>{s.name}</span> : ".."}
        </span>
      ))}
    </>
  );
}

function AttachmentChip({ file, hideOnPhone }: { file: AttachmentPreview; hideOnPhone?: boolean }) {
  return (
    <span className={cx("h-8 max-w-48 min-w-0 shrink items-center gap-2 rounded-full border border-line-strong px-3 text-[13px] text-fg", hideOnPhone ? "hidden sm:inline-flex" : "inline-flex")}>
      <FileIcon type={file.content_type} filename={file.filename} />
      <span className="truncate">{file.filename}</span>
    </span>
  );
}

/** While the first page of a list loads. */
function ListLoading() {
  return (
    <div role="status" aria-label="Loading messages" className="flex animate-fade-in justify-center px-4 py-10">
      <Spinner className="size-6" />
    </div>
  );
}

/** How many rows the list holds in all: a tab's, Primary's, or the folder's. */
function listTotal(folder: Folder, category: Category | undefined, tabs: Category[]): number {
  const counts = folder.role === "drafts" ? folder : listCounts(folder);
  if (category) return listCounts(folder.categories?.[category]).total;
  if (tabs.length === 0) return counts.total;
  return counts.total - tabs.reduce((sum, c) => sum + listCounts(folder.categories?.[c]).total, 0);
}

/** When an inbox tab was last clicked. The tab it opens draws its underline in; one shown any other way just has it. */
let tabClickedAt = -Infinity;

/** The inbox's tabs: Primary, then each category shown as a tab, with how many are unread. */
function CategoryTabs({
  mailboxId,
  folder,
  tabs,
  current,
  onDropOn,
}: {
  mailboxId: string;
  folder: Folder;
  tabs: Category[];
  current: Category | "primary";
  /** Moves the messages dropped on a tab into it. */
  onDropOn: (category: Category | "primary", ids: string[]) => void;
}) {
  const dropTarget = useDropTargets(mailboxId);
  // Dropped once drawn: shown again after a message is closed, the tab would draw it again.
  const [drawing, setDrawing] = useState(() => performance.now() - tabClickedAt < 1000);
  return (
    <nav aria-label="Inbox categories" className="flex overflow-x-auto">
      {(["primary", ...tabs] as const).map((c) => {
        const meta = CATEGORY_META[c];
        const Icon = meta.icon;
        const active = c === current;
        const unseen = c === "primary" ? 0 : listCounts(folder.categories?.[c]).unseen;
        return (
          <Link
            key={c}
            to="/$mailboxId/$folder"
            params={{ mailboxId, folder: "inbox" }}
            search={c === "primary" ? {} : { category: c }}
            aria-current={active ? "page" : undefined}
            onClick={() => (tabClickedAt = performance.now())}
            onAnimationEnd={() => active && setDrawing(false)}
            // Messages from the inbox dropped here move to this tab.
            {...dropTarget(
              c,
              (drag) => !active && drag.from?.id === folder.id,
              (drag) => void drag.ids().then((ids) => ids && onDropOn(c, ids)),
            )}
            className={cx(
              "relative flex h-14 max-w-64 min-w-fit flex-1 items-center gap-4 px-4 text-sm transition-colors duration-150 ease-smooth hover:bg-hover sm:min-w-0",
              "data-drop:bg-accent-soft data-drop:text-fg",
              active
                ? cx(
                    "font-semibold after:absolute after:inset-x-0 after:bottom-0 after:h-[3px] after:origin-bottom after:rounded-t-full after:bg-current",
                    drawing && "after:animate-[tab-underline_260ms_var(--ease-smooth)_backwards]",
                    meta.color,
                  )
                : "text-muted",
            )}
          >
            <Icon className="size-5 shrink-0" filled={active} />
            <span className="flex min-w-0 flex-col">
              <span className="flex min-w-0 items-center gap-2">
                <span className={cx("truncate", unseen > 0 && !active && "font-semibold text-fg")}>{meta.label}</span>
                {unseen > 0 && !active && (
                  <span className={cx("shrink-0 rounded-full px-1.5 text-[11px] leading-4 font-semibold", meta.badge)}>{unseen} new</span>
                )}
              </span>
              {c !== "primary" && unseen > 0 && !active && <TabPreview mailboxId={mailboxId} folder={folder} category={c} />}
            </span>
          </Link>
        );
      })}
    </nav>
  );
}

/** Under a tab's name: who sent its newest unread mail, and the newest subject. */
function TabPreview({ mailboxId, folder, category }: { mailboxId: string; folder: Folder; category: Category }) {
  const { data: items = [] } = useQuery(tabPreviewQuery(mailboxId, String(folder.id), category));
  if (items.length === 0) return null;
  const senders = [...new Set(items.map((m) => displayName(m.from)))].join(", ");
  return (
    <span className="hidden max-w-48 truncate text-xs font-normal text-muted lg:block">
      {senders} – {items[0]!.subject || "(no subject)"}
    </span>
  );
}

/** One of the two parts of an Unread first or Starred first inbox, which can be folded away. */
function ListSection({
  title,
  count,
  query,
  empty,
  children,
}: {
  title: string;
  count?: string;
  query: { isPending: boolean; isError: boolean; error: unknown; refetch: () => unknown; hasNextPage: boolean; isFetchingNextPage: boolean; fetchNextPage: () => unknown };
  empty: string;
  children: ReactNode[];
}) {
  const [open, setOpen] = useState(true);
  return (
    <section aria-label={title}>
      <div className="pane-sticky sticky top-0 z-20 flex h-11 items-center border-b border-line/70 bg-surface px-2">
        <PlainButton
          aria-expanded={open}
          onClick={() => setOpen(!open)}
          className="flex items-center gap-2 rounded-md px-2 py-1 text-sm font-medium transition-colors duration-150 ease-smooth hover:bg-hover"
        >
          <ChevronDown className={cx("size-4 transition-transform duration-200 ease-smooth", !open && "-rotate-90")} aria-hidden />
          {title}
        </PlainButton>
        {count !== undefined && <span className="ml-auto px-2 text-xs tabular-nums text-muted">{count}</span>}
      </div>
      <Collapse open={open}>
        {query.isPending ? (
          <ListLoading />
        ) : query.isError ? (
          <div className="p-3">
            <ErrorBox error={query.error} onRetry={() => void query.refetch()} />
          </div>
        ) : children.length === 0 ? (
          <SectionEmpty>{empty}</SectionEmpty>
        ) : (
          <>
            <div role="list" aria-label={title}>
              {children}
            </div>
            <LoadMore list={query} />
          </>
        )}
      </Collapse>
    </section>
  );
}

/** What a section of the inbox says when it holds nothing. */
function SectionEmpty({ children }: { children: ReactNode }) {
  return <p className={cx("px-6 py-5 text-sm text-muted", useArrival() && "animate-fade-in")}>{children}</p>;
}

const EMPTY: Record<FolderRole | "search" | "starred" | "custom", { icon: typeof Inbox; title: string; body: string }> = {
  inbox: { icon: Inbox, title: "Your inbox is empty", body: "New mail will appear here as it arrives." },
  drafts: { icon: FileText, title: "No drafts", body: "Messages you start and don't send are kept here." },
  sent: { icon: Send, title: "No sent messages", body: "Mail you send will appear here." },
  archive: { icon: Archive, title: "Nothing archived", body: "Archive takes mail out of your inbox without deleting it." },
  junk: { icon: ShieldAlert, title: "No junk here", body: "Mail that looks like spam, or fails sender checks, is moved here." },
  trash: { icon: Trash2, title: "Trash is empty", body: "Deleted mail waits here until you delete it forever." },
  starred: { icon: Star, title: "No starred messages", body: "Star a message to give it a special status and find it here." },
  search: { icon: Search, title: "No messages found", body: "Try other words, or search a sender with from:name." },
  custom: { icon: FolderIcon, title: "No messages have this label", body: "Move messages here to keep them together." },
};

function FolderEmpty({ role, tab }: { role: FolderRole | "search" | "starred" | null; tab?: { name: string; isTab: boolean } }) {
  const { icon: Icon, ...text } = EMPTY[role ?? "custom"];
  const title = tab ? (tab.isTab ? `Your ${tab.name} tab is empty` : `No ${tab.name} messages`) : text.title;
  const body = tab ? "Mail sorted here appears as it arrives." : text.body;
  return (
    <EmptyState
      icon={
        <span className="grid size-16 place-items-center rounded-full bg-subtle">
          <Icon className="size-7" />
        </span>
      }
      title={title}
    >
      {body}
    </EmptyState>
  );
}

/** What the bar over Trash and Junk says, as Gmail's over Bin and Spam. */
const EMPTY_FOLDER = {
  trash: {
    note: "Messages stay in Trash until you delete them.",
    button: "Empty Trash now",
    title: "Empty Trash?",
    confirm: "Empty Trash",
    pending: "Emptying Trash…",
  },
  junk: {
    note: "Messages stay in Junk until you delete them.",
    button: "Delete all junk messages now",
    title: "Delete all junk messages?",
    confirm: "Delete all",
    pending: "Deleting junk messages…",
  },
} as const;

/**
 * Above the messages in Trash or Junk: Gmail's Empty Bin now and Delete all spam messages
 * now, which delete everything there for good after asking. flaremail keeps mail in both
 * until it is deleted, so that is what the bar says.
 */
function EmptyFolderBar({
  mailboxId,
  folder,
  role,
  onEmptied,
}: {
  mailboxId: string;
  folder: Folder;
  role: keyof typeof EMPTY_FOLDER;
  onEmptied: () => void;
}) {
  const words = EMPTY_FOLDER[role];
  const name = folderLabel(folder);
  const qc = useQueryClient();
  const toast = useToast();
  const confirm = useConfirm();
  const empty = useMutation({
    mutationFn: () => api<EmptyFolderResult>(`${mbPath(mailboxId)}/folders/${folder.id}/empty`, { method: "POST" }),
    onSuccess: ({ deleted }) => {
      onEmptied();
      toast.info(deleted === 1 ? "1 message deleted forever." : `${deleted} messages deleted forever.`);
    },
    onError: (err) => toast.error(err),
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: keys.messages(mailboxId) });
      void qc.invalidateQueries({ queryKey: keys.folders(mailboxId) });
    },
  });
  const run = async () => {
    const ok = await confirm({
      title: words.title,
      description:
        folder.total === 1
          ? `The message in ${name} will be deleted forever. This cannot be undone.`
          : `All ${folder.total} messages in ${name} will be deleted forever. This cannot be undone.`,
      confirmLabel: words.confirm,
      danger: true,
    });
    if (ok) empty.mutate();
  };
  return (
    <div className="flex flex-wrap items-center justify-center gap-x-3 gap-y-1 border-b border-line/70 px-4 py-3 text-center text-sm text-muted">
      <span>{words.note}</span>
      {empty.isPending ? (
        <span role="status" className="inline-flex items-center gap-2 font-medium text-fg">
          <Spinner /> {words.pending}
        </span>
      ) : (
        <PlainButton onClick={() => void run()} className="rounded font-medium text-accent hover:underline">
          {words.button}
        </PlainButton>
      )}
    </div>
  );
}

/** Below the list: storage used against the quota, and whether live updates are connected. */
function ListFooter({ mailboxId, folders }: { mailboxId: string; folders: Folder[] }) {
  const { data: me } = useSuspenseQuery(meQuery);
  const live = useContext(LiveStatusContext);
  const quota = me.mailboxes.find((m) => m.id === mailboxId)?.quota_bytes ?? null;
  const used = folders.reduce((sum, f) => sum + f.size, 0);
  const share = quota ? Math.min(1, used / quota) : null;
  return (
    <footer className="mt-auto flex flex-wrap items-end justify-between gap-x-6 gap-y-3 px-4 pt-8 pb-4 text-xs text-muted">
      <div className="flex flex-col gap-1.5">
        {share !== null && (
          <div
            role="meter"
            aria-label="Storage used"
            aria-valuemin={0}
            aria-valuemax={quota!}
            aria-valuenow={Math.min(used, quota!)}
            className="h-1 w-56 overflow-hidden rounded-full bg-line"
          >
            <div
              className={cx("h-full rounded-full", share > 0.9 ? "bg-danger" : share > 0.75 ? "bg-warn" : "bg-faint")}
              style={{ width: `${Math.max(share * 100, 1)}%` }}
            />
          </div>
        )}
        <span className="tabular-nums">
          {formatUsage(used, quota)}
        </span>
      </div>
      <Tip label="Live updates" side="top">
        <span className="flex items-center gap-1.5">
          <span className={cx("size-1.5 rounded-full", live === "live" ? "bg-ok" : live === "connecting" ? "bg-warn" : "bg-danger")} />
          {live === "live" ? "Up to date" : live === "connecting" ? "Connecting…" : "Offline, retrying"}
        </span>
      </Tip>
    </footer>
  );
}
