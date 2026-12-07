import { useContext, useEffect, useMemo, useRef, useState, type DragEvent, type KeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { createFileRoute, Link, notFound, Outlet, useNavigate, useParams } from "@tanstack/react-router";
import { useInfiniteQuery, useQuery, useSuspenseQuery } from "@tanstack/react-query";
import {
  Archive,
  ChevronDown,
  Folder as FolderIcon,
  Inbox,
  FileText,
  Send,
  MailOpen,
  Mail,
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
import { CATEGORIES, UNSUBSCRIBED_KEYWORD, type AttachmentPreview, type Category, type ConversationSummary, type Folder, type FolderRole, type MessageSummary } from "@flaremail/api";
import { foldersQuery, listParams, meQuery, messagesQuery, tabPreviewQuery } from "../../../lib/queries";
import { useMessageActions } from "../../../lib/actions";
import { listCounts, rowIds, rowStarred, rowUnread } from "../../../lib/conversations";
import { displayName, findFolder, folderLabel, folderPathLabel, folderSlug, formatBytes, hasFlag, listDate, STARRED } from "../../../lib/format";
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
} from "../../../components/ui";
import { MoveMenu } from "../../../components/MoveMenu";
import { useUnsubscribe } from "../../../components/Unsubscribe";
import { endMessageDrag, startMessageDrag, useDropTargets } from "../../../lib/drag";
import { FileIcon } from "../../../components/FileIcon";
import { HighlightSearch, Marked } from "../../../lib/highlight";

interface ListSearch {
  q?: string;
  /** In the inbox: a category's tab, or its own list when it has no tab. */
  category?: Category;
}

export const Route = createFileRoute("/mail/$mailboxId/$folder")({
  validateSearch: (search: Record<string, unknown>): ListSearch => ({
    q: typeof search.q === "string" && search.q.trim() ? search.q : undefined,
    category: CATEGORIES.includes(search.category as Category) ? (search.category as Category) : undefined,
  }),
  loader: async ({ context, params }) => {
    const folders = await context.queryClient.ensureQueryData(foldersQuery(params.mailboxId));
    if (!findFolder(folders, params.folder)) throw notFound();
  },
  component: FolderView,
});

function FolderView() {
  const { mailboxId, folder: slug } = Route.useParams();
  const { q, category } = Route.useSearch();
  const messageId = useParams({ strict: false }).messageId;
  const { data: folders } = useSuspenseQuery(foldersQuery(mailboxId));
  const { data: me } = useSuspenseQuery(meQuery);
  // The split needs room: on narrow screens the message takes the list's place.
  const wide = useMediaQuery(WIDE);
  const pane = readingPane.use();
  const split = wide ? pane : "none";
  const folder = findFolder(folders, slug);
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
  if (!folder) return null;
  const list = (
    <MessageList
      key={`${slug}:${q ?? ""}:${category ?? ""}`}
      mailboxId={mailboxId}
      folder={folder}
      folders={folders}
      q={q}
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
            "relative z-10 shrink-0 touch-none bg-line outline-none hover:bg-accent focus-visible:bg-accent",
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
    <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center text-muted">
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

function MessageList({
  mailboxId,
  folder,
  folders,
  q,
  category,
  splitAvailable,
}: {
  mailboxId: string;
  folder: Folder;
  folders: Folder[];
  q?: string;
  category?: Category;
  /** Wide enough for a reading pane, so its control shows. */
  splitAvailable: boolean;
}) {
  const navigate = useNavigate();
  const params = useParams({ strict: false });
  const openId = params.messageId;
  const density = densityPref.use();
  const type = inboxTypePref.use();
  const { tabs: tabPrefs, chips } = categoryPrefs.use();
  const isInbox = folder.role === "inbox" && !q;
  const starredView = folder.id === STARRED.id;
  // Tabs show only with the default inbox type, as in Gmail.
  const tabs = isInbox && type === "default" ? TAB_CATEGORIES.filter((c) => tabPrefs.includes(c)) : [];
  // Unread first and Starred first split the inbox into two sections.
  const sectioned = isInbox && type !== "default" && !category;
  const [firstIs, restIs] = type === "starred" ? (["starred", "unstarred"] as const) : (["unread", "read"] as const);
  const list = listParams(folder, { q, category, tabs });
  const query = useInfiniteQuery(messagesQuery(mailboxId, sectioned ? { ...list, is: firstIs } : list));
  const rest = useInfiniteQuery({ ...messagesQuery(mailboxId, { ...list, is: restIs }), enabled: sectioned });
  const firstItems = useMemo(() => query.data?.pages.flatMap((p) => p.items) ?? [], [query.data]);
  const restItems = useMemo(() => (sectioned ? (rest.data?.pages.flatMap((p) => p.items) ?? []) : []), [sectioned, rest.data]);
  const messages = useMemo(() => [...firstItems, ...restItems], [firstItems, restItems]);
  // The list that grows as the page scrolls: the last one shown.
  const scrolling = sectioned ? rest : query;
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const actions = useMessageActions(mailboxId, folders);
  const unsubscribe = useUnsubscribe(mailboxId);
  const confirm = useConfirm();
  const sentLike = folder.role === "sent" || folder.role === "drafts";
  const { data: me } = useSuspenseQuery(meQuery);
  const ownAddresses = useMemo(
    () => new Set(me.mailboxes.find((x) => x.id === mailboxId)?.addresses.map((a) => a.toLowerCase())),
    [me, mailboxId],
  );


  // Keep the selection to messages still in the list.
  const visibleSelected = messages.filter((m) => selected.has(m.id)).map((m) => m.id);
  const allSelected = messages.length > 0 && visibleSelected.length === messages.length;

  const open = (m: MessageSummary) => {
    if (findFolder(folders, "drafts")?.id === m.folder_id) {
      void navigate({ to: "/mail/$mailboxId/compose", params: { mailboxId }, search: { draft: m.id } });
      return;
    }
    void navigate({
      to: "/mail/$mailboxId/$folder/$messageId",
      params: { mailboxId, folder: folderSlug(folder), messageId: m.id },
      search: (prev) => prev,
    });
  };

  // Infinite scroll.
  const sentinel = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = sentinel.current;
    if (!el) return;
    const io = new IntersectionObserver((entries) => {
      if (entries[0]?.isIntersecting && scrolling.hasNextPage && !scrolling.isFetchingNextPage) void scrolling.fetchNextPage();
    });
    io.observe(el);
    return () => io.disconnect();
  }, [scrolling]);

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
    c: () => void navigate({ to: "/mail/$mailboxId/compose", params: { mailboxId } }),
    x: () => {
      if (openId === undefined) return;
      const next = new Set(selected);
      if (next.has(openId)) next.delete(openId);
      else next.add(openId);
      setSelected(next);
    },
  });

  const bulk = visibleSelected;
  // Each selected row brings its whole conversation.
  const bulkIds = messages.filter((m) => selected.has(m.id)).flatMap(rowIds);
  // Where the selection came from, for Undo. Starred mixes folders: Undo needs them all in one.
  const bulkFolders = new Set(messages.filter((m) => selected.has(m.id)).map((m) => m.folder_id));
  const bulkFrom = !starredView ? folder : bulkFolders.size === 1 ? folders.find((f) => bulkFolders.has(f.id)) : undefined;
  const clear = () => setSelected(new Set());
  const pick = (test: (m: MessageSummary) => boolean) => setSelected(new Set(messages.filter(test).map((m) => m.id)));
  /** Moves to Trash, or after asking deletes for good when `from` is Trash. Resolves false when not confirmed. */
  const removeMessages = async (ids: string[], from: Folder | undefined) => {
    if (from?.role === "trash") {
      const ok = await confirm({
        title: ids.length === 1 ? "Delete this message forever?" : `Delete ${ids.length} messages forever?`,
        description: "This cannot be undone.",
        confirmLabel: "Delete forever",
        danger: true,
      });
      if (!ok) return false;
    }
    await actions.remove(ids, from);
    return true;
  };
  const anyUnread = messages.some((m) => selected.has(m.id) && rowUnread(m));
  const title = q ? "Search results" : folderPathLabel(folder);

  const renderRow = (m: MessageSummary) => {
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
        showFolder={Boolean(q) || starredView}
        sentLike={sentLike}
        density={density}
        // A category named on the row, unless the list is that category's own.
        chip={m.category && chips.includes(m.category) && m.category !== category ? m.category : undefined}
        active={m.id === openId}
        selected={selected.has(m.id)}
        onSelect={(on) => {
          const next = new Set(selected);
          if (on) next.add(m.id);
          else next.delete(m.id);
          setSelected(next);
        }}
        onOpen={() => open(m)}
        // As in Gmail: a star goes on the newest message, and comes off them all.
        onStar={() => actions.setFlagged(starred ? ids : [m.id], !starred)}
        onArchive={own.role === "archive" ? undefined : () => void actions.archive(ids, own)}
        deleteLabel={own.role === "trash" ? "Delete forever" : "Delete"}
        onDelete={() => void removeMessages(ids, own)}
        onToggleRead={() => actions.setRead(ids, unread)}
        onUnsubscribe={
          m.list_unsubscribe && !m.flags.includes(UNSUBSCRIBED_KEYWORD)
            ? () => void unsubscribe.run(m.id, displayName(m.from), m.list_unsubscribe!)
            : undefined
        }
        unsubscribing={unsubscribe.pendingId === m.id}
        onDragStart={(e) => {
          // A selected row brings the whole selection, as in Gmail; any other row goes alone.
          const rows = selected.has(m.id) ? messages.filter((x) => selected.has(x.id)) : [m];
          const sources = new Set(rows.map((x) => x.folder_id));
          const from = !starredView && !q ? folder : sources.size === 1 ? folders.find((f) => sources.has(f.id)) : undefined;
          startMessageDrag(e, { mailboxId, ids: rows.flatMap(rowIds), from });
        }}
      />
    );
  };

  return (
    <>
      <header className="border-b border-line px-2">
        <div className="flex min-h-12 flex-wrap items-center gap-1">
          <div className="mr-1 flex items-center rounded-md hover:bg-hover has-data-popup-open:bg-hover">
            <span className="grid size-8 place-items-center">
              <CheckboxControl
                aria-label="Select all"
                checked={allSelected}
                indeterminate={bulk.length > 0 && !allSelected}
                onCheckedChange={() => setSelected(allSelected ? new Set() : new Set(messages.map((m) => m.id)))}
              />
            </span>
            <Menu
              trigger={
                <IconButton round label="Select" className="-ml-1.5 w-5 hover:bg-transparent" render={<MenuTrigger />}>
                  <ChevronDown className="size-3.5" />
                </IconButton>
              }
            >
              <MenuItem onClick={() => pick(() => true)}>All</MenuItem>
              <MenuItem onClick={clear}>None</MenuItem>
              <MenuItem onClick={() => pick((m) => !rowUnread(m))}>Read</MenuItem>
              <MenuItem onClick={() => pick(rowUnread)}>Unread</MenuItem>
              <MenuItem onClick={() => pick(rowStarred)}>Starred</MenuItem>
              <MenuItem onClick={() => pick((m) => !rowStarred(m))}>Unstarred</MenuItem>
            </Menu>
          </div>
          {bulk.length === 0 ? (
            <>
              {query.isFetching && !query.isFetchingNextPage ? (
                <Spinner className="mx-2" />
              ) : (
                <IconButton round label="Refresh" onClick={() => void query.refetch()}>
                  <RefreshCw className="size-5" />
                </IconButton>
              )}
              {!sectioned && !query.isPending && !query.isError && messages.length > 0 && (
                <span className="ml-auto px-2 text-xs tabular-nums text-muted">
                  {q
                    ? `${messages.length}${query.hasNextPage ? "+" : ""} ${messages.length === 1 && !query.hasNextPage ? "result" : "results"}`
                    : starredView
                      ? `1–${messages.length} of ${messages.length}${query.hasNextPage ? "+" : ""}`
                      : `1–${messages.length} of ${Math.max(listTotal(folder, category, tabs), messages.length)}`}
                </span>
              )}
            </>
          ) : (
            <>
              <span className="pr-1 text-sm text-muted">{bulk.length} selected</span>
              <div className="flex flex-1 items-center justify-end">
                {folder.role !== "archive" && (
                  <IconButton round label="Archive" onClick={() => void actions.archive(bulkIds, bulkFrom).then(clear)}>
                    <Archive className="size-5" />
                  </IconButton>
                )}
                {folder.role === "junk" ? (
                  <IconButton round label="Not junk" onClick={() => void actions.notJunk(bulkIds).then(clear)}>
                    <Inbox className="size-5" />
                  </IconButton>
                ) : (
                  <IconButton round label="Move to Junk" onClick={() => void actions.junk(bulkIds, bulkFrom).then(clear)}>
                    <ShieldAlert className="size-5" />
                  </IconButton>
                )}
                <IconButton round
                  label={folder.role === "trash" ? "Delete forever" : "Delete"}
                  onClick={() => void removeMessages(bulkIds, bulkFrom).then((done) => done && clear())}
                >
                  <Trash2 className="size-5" />
                </IconButton>
                <IconButton round
                  label={anyUnread ? "Mark as read" : "Mark as unread"}
                  onClick={() => {
                    actions.setRead(bulkIds, anyUnread);
                    clear();
                  }}
                >
                  {anyUnread ? <MailOpen className="size-5" /> : <Mail className="size-5" />}
                </IconButton>
                <MoveMenu
                  folders={folders}
                  exclude={folder.id}
                  onPick={(f) => void actions.move(bulkIds, f, { undoFrom: bulkFrom }).then(clear)}
                />
                <IconButton round label="Clear selection" onClick={clear}>
                  <X className="size-5" />
                </IconButton>
              </div>
            </>
          )}
          {splitAvailable && <SplitControl />}
        </div>
        {tabs.length > 0 && (!category || tabs.includes(category)) ? (
          <CategoryTabs
            mailboxId={mailboxId}
            folder={folder}
            tabs={tabs}
            current={category ?? "primary"}
            onDropOn={(to, ids) => {
              void actions.categorize(ids, to);
              setSelected((s) => new Set([...s].filter((id) => !ids.includes(id))));
            }}
          />
        ) : (
          // Gmail shows no title over the list: the sidebar and the search box name the view.
          <h1 className="sr-only">{category ? CATEGORY_META[category].label : title}</h1>
        )}
      </header>

      <HighlightSearch q={q}>
      <div className="scroll-pane flex min-h-0 flex-1 flex-col">
        {sectioned ? (
          <>
            <ListSection
              title={type === "starred" ? "Starred" : "Unread"}
              count={type === "starred" ? `${firstItems.length}${query.hasNextPage ? "+" : ""}` : String(listCounts(folder).unseen)}
              query={query}
              empty={type === "starred" ? "No starred messages. Star a message to keep it up here." : "You've read everything in your inbox."}
            >
              {firstItems.map(renderRow)}
            </ListSection>
            <ListSection
              title="Everything else"
              count={type === "starred" ? undefined : String(Math.max(listCounts(folder).total - listCounts(folder).unseen, 0))}
              query={rest}
              empty="Nothing else here."
            >
              {restItems.map(renderRow)}
            </ListSection>
          </>
        ) : query.isPending ? (
          <ListSkeleton />
        ) : query.isError ? (
          <div className="p-3">
            <ErrorBox error={query.error} onRetry={() => void query.refetch()} />
          </div>
        ) : messages.length === 0 ? (
          <FolderEmpty
            role={q ? "search" : starredView ? "starred" : folder.role}
            // An inbox tab, or a category's own list, says which.
            tab={isInbox && (category || tabs.length > 0) ? { name: CATEGORY_META[category ?? "primary"].label, isTab: !category || tabs.includes(category) } : undefined}
          />
        ) : (
          <div role="list" aria-label="Messages">
            {messages.map(renderRow)}
          </div>
        )}
        <div ref={sentinel} className="h-px shrink-0" />
        {scrolling.isFetchingNextPage && (
          <div className="flex justify-center p-4">
            <Spinner />
          </div>
        )}
        <ListFooter mailboxId={mailboxId} folders={folders} />
      </div>
      </HighlightSearch>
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
}) {
  const own = folders.find((f) => f.id === m.folder_id);
  // In search results each message shows what its own folder would show.
  const outgoing = showFolder ? own?.role === "sent" || own?.role === "drafts" : sentLike;
  const conversation = m.conversation;
  const who = outgoing ? (
    m.to.length ? <>To: <Marked text={m.to.map((a) => displayName(a)).join(", ")} part="recipients" /></> : "To: (no recipients)"
  ) : conversation && conversation.senders.length > 1 ? (
    <SenderNames senders={conversation.senders} ownAddresses={ownAddresses} />
  ) : (
    <Marked text={displayName(m.from)} part="sender" />
  );
  const folder = showFolder ? own : undefined;
  // Only the default density shows attachments under the message.
  const files = density === "default" ? (m.attachment_preview ?? []) : [];
  const compact = density === "compact";
  // On devices that hover, the row's actions take the date's place while the
  // pointer is over the row or keyboard focus is in it.
  const revealActions = "sm:group-hover:flex sm:group-has-[:focus-visible]:flex";
  const hideForActions = "sm:group-hover:invisible sm:group-has-[:focus-visible]:invisible";
  return (
    <div
      role="listitem"
      className={cx(
        "mail-row group relative flex cursor-pointer items-center gap-3 border-b border-line/70 px-4 hover:z-10 hover:bg-row-hover",
        compact ? "py-1 sm:min-h-8" : "py-2 sm:min-h-10",
        active || selected ? "bg-selected" : unread ? "bg-surface" : "bg-read-row",
      )}
      onClick={onOpen}
      draggable
      onDragStart={onDragStart}
      onDragEnd={endMessageDrag}
    >
      <div className={cx("flex shrink-0 flex-col items-center gap-1 sm:flex-row sm:gap-2", files.length > 0 && "self-start")} onClick={(e) => e.stopPropagation()}>
        <CheckboxControl aria-label={`Select ${m.subject || "message"}`} checked={selected} onCheckedChange={onSelect} />
        <Toggle aria-label="Star" pressed={flagged} onPressedChange={onStar} className="rounded-full p-1 hover:bg-hover">
          <Star filled={flagged} className={cx("size-[18px]", flagged ? "text-amber-400" : "text-faint")} />
        </Toggle>
      </div>
      <PlainButton onClick={(e) => { e.stopPropagation(); onOpen(); }}
        className="grid min-w-0 flex-1 grid-cols-[minmax(0,1fr)_auto] items-baseline gap-x-3 text-left @2xl:grid-cols-[12.5rem_minmax(0,1fr)_auto]">
        <span className={cx("truncate", unread ? "font-semibold text-fg" : "text-read-fg")}>
          {who}
          {conversation && conversation.count > 1 && (
            <span className="ml-1.5 text-xs font-normal text-muted tabular-nums">{conversation.count}</span>
          )}
        </span>
        <span className="col-span-2 row-start-2 flex min-w-0 items-baseline gap-1.5 @2xl:col-span-1 @2xl:col-start-2 @2xl:row-start-1">
          {hasFlag(m.flags, "\\Draft") && !outgoing && <span className="text-xs text-danger">Draft</span>}
          {folder && <span className="truncate rounded bg-hover px-1.5 text-xs">{folderLabel(folder)}</span>}
          {chip && <span className="shrink-0 rounded bg-hover px-1.5 text-xs text-fg">{CATEGORY_META[chip].label}</span>}
          <span className={cx("truncate", unread ? "font-semibold text-fg" : "text-read-fg")}>{m.subject ? <Marked text={m.subject} part="subject" /> : "(no subject)"}</span>
          {m.snippet && <span className="hidden min-w-0 flex-1 truncate text-muted sm:block">– <Marked text={m.snippet} part="body" /></span>}
        </span>
        <span className={cx("col-start-2 row-start-1 flex items-center gap-2 @2xl:col-start-3", hideForActions)}>
          {m.has_attachments && files.length === 0 && <Paperclip className="size-3.5 text-muted" aria-label="Has attachments" />}
          <time className={cx("text-xs", unread ? "font-semibold" : "text-muted")} dateTime={new Date(m.received_at).toISOString()}>
            {listDate(m.date ?? m.received_at)}
          </time>
        </span>
        {files.length > 0 && (
          <span className="col-span-2 row-start-3 flex min-w-0 items-center gap-2 overflow-hidden pt-1.5 pb-0.5 @2xl:col-span-1 @2xl:col-start-2 @2xl:row-start-2" aria-label={`Attachments: ${files.map((f) => f.filename).join(", ")}`}>
            {/* Two chips fit a phone's width, three a wider screen's. */}
            {files.slice(0, 3).map((f, i) => <AttachmentChip key={i} file={f} hideOnPhone={i === 2} />)}
            {files.length > 2 && <span className={cx("shrink-0 text-xs text-muted", files.length === 3 && "sm:hidden")}>
              <span className="sm:hidden">+{files.length - 2}</span>
              <span className="hidden sm:inline">+{files.length - 3}</span>
            </span>}
          </span>
        )}
      </PlainButton>
      <div
        className={cx("absolute top-0 right-2 hidden items-center gap-0.5 bg-inherit pl-2", compact ? "h-8" : "h-10", revealActions)}
        onClick={(e) => e.stopPropagation()}
      >
        {onUnsubscribe && (
          <PlainButton
            onClick={onUnsubscribe}
            disabled={unsubscribing}
            className="mr-1.5 h-7 shrink-0 rounded-md border border-line-strong px-2.5 text-[13px] font-medium hover:bg-hover disabled:opacity-60"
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

/** Placeholder rows while the first page loads, shaped like the rows to come. */
function ListSkeleton({ rows = 8 }: { rows?: number }) {
  return (
    <div role="status" aria-label="Loading messages">
      {[44, 70, 56, 82, 38, 64, 50, 74].slice(0, rows).map((width, i) => (
        <div key={i} className="flex h-10 items-center gap-3 border-b border-line/70 px-4">
          <span className="size-4 shrink-0 rounded-[4px] bg-subtle" />
          <span className="size-4 shrink-0 rounded-full bg-subtle" />
          <span className="h-3 w-28 shrink-0 animate-pulse rounded-full bg-subtle @2xl:w-40" />
          <span className="flex min-w-0 flex-1">
            <span className="h-3 animate-pulse rounded-full bg-subtle" style={{ width: `${width}%` }} />
          </span>
          <span className="h-3 w-10 shrink-0 animate-pulse rounded-full bg-subtle" />
        </div>
      ))}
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
            to="/mail/$mailboxId/$folder"
            params={{ mailboxId, folder: "inbox" }}
            search={c === "primary" ? {} : { category: c }}
            aria-current={active ? "page" : undefined}
            // Messages from the inbox dropped here move to this tab.
            {...dropTarget(
              c,
              (drag) => !active && drag.from?.id === folder.id,
              (drag) => onDropOn(c, drag.ids),
            )}
            className={cx(
              "relative flex h-14 max-w-64 min-w-fit flex-1 items-center gap-4 px-4 text-sm hover:bg-hover sm:min-w-0",
              "data-drop:bg-accent-soft data-drop:text-fg",
              active
                ? cx("font-semibold after:absolute after:inset-x-0 after:bottom-0 after:h-[3px] after:rounded-t-full after:bg-current", meta.color)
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
          className="flex items-center gap-2 rounded-md px-2 py-1 text-sm font-medium hover:bg-hover"
        >
          <ChevronDown className={cx("size-4 transition-transform", !open && "-rotate-90")} aria-hidden />
          {title}
        </PlainButton>
        {count !== undefined && <span className="ml-auto px-2 text-xs tabular-nums text-muted">{count}</span>}
      </div>
      {open &&
        (query.isPending ? (
          <ListSkeleton rows={3} />
        ) : query.isError ? (
          <div className="p-3">
            <ErrorBox error={query.error} onRetry={() => void query.refetch()} />
          </div>
        ) : children.length === 0 ? (
          <p className="px-6 py-5 text-sm text-muted">{empty}</p>
        ) : (
          <div role="list" aria-label={title}>
            {children}
          </div>
        ))}
    </section>
  );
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

/** Below the list: storage used against the quota, and whether live updates are connected. */
function ListFooter({ mailboxId, folders }: { mailboxId: string; folders: Folder[] }) {
  const { data: me } = useSuspenseQuery(meQuery);
  const live = useContext(LiveStatusContext);
  const quota = me.mailboxes.find((m) => m.id === mailboxId)?.quota_bytes ?? null;
  const used = folders.reduce((sum, f) => sum + f.size, 0);
  const share = quota ? Math.min(1, used / quota) : null;
  const percent = share === null ? "" : share > 0 && share < 0.01 ? "Less than 1%" : `${Math.round(share * 100)}%`;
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
          {share !== null ? `${percent} of ${formatBytes(quota!)} used` : `${formatBytes(used)} used`}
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
