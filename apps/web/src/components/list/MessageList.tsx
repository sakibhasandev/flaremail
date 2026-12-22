// A folder's, a tab's or a search's list of messages, with its toolbar and keyboard shortcuts.

import type { ReactNode } from "react";
import { useNavigate, useParams } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { UNSUBSCRIBED_KEYWORD, type Category, type Folder, type MessageSummary, type SearchSort } from "@flaremail/api";
import { aiSettingsQuery } from "../../lib/queries";
import { useMessageActions, useRemoveMessages, type MessageActions } from "../../lib/actions";
import { listCounts, rowIds, rowStarred, rowUnread } from "../../lib/conversations";
import { displayName, findFolder, folderPathLabel, folderSlug, viewQuery } from "../../lib/format";
import { useHotkeys } from "../../lib/hotkeys";
import { density as densityPref, type Density } from "../../lib/display";
import { CATEGORY_META } from "../categories";
import { ErrorBox } from "../ui";
import { SearchChips } from "./SearchChips";
import { useUnsubscribe } from "../Unsubscribe";
import { startMessageDrag } from "../../lib/drag";
import { HighlightSearch } from "../../lib/highlight";
import { ArrivalScope } from "../../lib/motion";
import { CategoryTabs } from "./CategoryTabs";
import { EmptyFolderBar, FolderEmpty, ListFooter } from "./FolderEmpty";
import { ListLoading, ListSection, LoadMore } from "./ListSection";
import { BulkActions, ListStatus, rangeLabel, SelectMenu } from "./ListToolbar";
import { MessageRow } from "./MessageRow";
import { SplitControl } from "./SplitView";
import {
  sourceFolder,
  useListView,
  useLoadOnIntent,
  useMessagePages,
  useMoveIds,
  useOwnAddresses,
  useSelection,
  type ListView,
  type MessagePages,
  type MoveIds,
  type RemoveMessages,
  type Selection,
} from "./useList";

export function MessageList({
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
