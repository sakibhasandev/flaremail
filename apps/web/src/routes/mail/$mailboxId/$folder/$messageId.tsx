import { Component, Fragment, Suspense, useEffect, useMemo, useRef, useState, useTransition, type ReactNode } from "react";
import { createFileRoute, Link, useNavigate, type ErrorComponentProps } from "@tanstack/react-router";
import { useInfiniteQuery, useMutation, useQuery, useQueryClient, useQueryErrorResetBoundary, useSuspenseQuery } from "@tanstack/react-query";
import {
  AlertTriangle,
  Archive,
  ArrowLeft,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  ChevronsDownUp,
  CircleCheck,
  CircleMinus,
  CircleX,
  ExternalLink,
  Printer,
  Ban,
  Download,
  Forward,
  Inbox,
  Mail,
  MoreVertical,
  Paperclip,
  Reply,
  ReplyAll,
  ShieldAlert,
  Star,
  Trash2,
} from "../../../../components/icons";
import {
  UNSUBSCRIBED_KEYWORD,
  type AttachmentInfo,
  type EmailAddress,
  type Folder,
  type MessageDetail,
  type MessageSummary,
} from "@flaremail/api";
import {
  foldersQuery,
  keepInPlace,
  meQuery,
  messagesQuery,
  mbPath,
  messageQuery,
  pinAt,
  sendersQuery,
  threadQuery,
  viewLists,
  type ListParams,
  type PagerPin,
} from "../../../../lib/queries";
import { listCounts, lookAtOpen, type Looked } from "../../../../lib/conversations";
import { categoryPrefs, inboxType as inboxTypePref, TAB_CATEGORIES } from "../../../../lib/display";
import { useMessageActions, type MessageActions } from "../../../../lib/actions";
import { api } from "../../../../lib/api";
import { displayName, findFolder, formatBytes, fullDate, hasFlag, listDate, folderLabel, folderSlug } from "../../../../lib/format";
import { showImagesByDefault, trustedImageSenders } from "../../../../lib/prefs";
import { useHotkeys } from "../../../../lib/hotkeys";
import { BodySkeleton, HtmlBody, TextBody, RemoteImagesBanner, cidResolver } from "../../../../components/MessageBody";
import { MoveMenu } from "../../../../components/MoveMenu";
import { detailOption, useUnsubscribe } from "../../../../components/Unsubscribe";
import { FileIcon } from "../../../../components/FileIcon";
import { HighlightSearch, Marked } from "../../../../lib/highlight";
import { Popover } from "@base-ui/react/popover";
import { Toggle } from "@base-ui/react/toggle";
import {
  Avatar,
  cx,
  ErrorBox,
  IconButton,
  Menu,
  MenuItem,
  MenuLinkItem,
  MenuTrigger,
  PlainButton,
  Separator,
  Tip,
  useConfirm,
  useToast,
} from "../../../../components/ui";

export const Route = createFileRoute("/mail/$mailboxId/$folder/$messageId")({
  loader: ({ context, params }) => {
    void context.queryClient.prefetchQuery(messageQuery(params.mailboxId, params.messageId));
  },
  component: Reader,
  // One message that cannot be shown leaves the rest of the app, and the list, as they are.
  errorComponent: ReaderError,
});

function ReaderError({ error, reset }: ErrorComponentProps) {
  const { mailboxId, folder } = Route.useParams();
  const search = Route.useSearch();
  return (
    <div className="flex flex-col items-start gap-3 p-6">
      <ErrorBox error={error} title="This message could not be shown." onRetry={reset} />
      <Link to="/mail/$mailboxId/$folder" params={{ mailboxId, folder }} search={search} className="text-sm font-medium text-accent hover:underline">
        Back to list
      </Link>
    </div>
  );
}

/**
 * The open message. Its frame (the way back, and the pager) shows at once; the message
 * itself suspends while it loads, in a boundary of its own, so opening one, however large,
 * answers the click straight away with what the list already knows of it, rather than
 * leaving the page as it was until the message is ready.
 */
function Reader() {
  const { mailboxId, folder: slug, messageId: id } = Route.useParams();
  const navigate = useNavigate();
  const search = Route.useSearch();
  const { data: folders } = useSuspenseQuery(foldersQuery(mailboxId));
  const pager = useListPager(mailboxId, slug, id, folders);
  const { reset } = useQueryErrorResetBoundary();
  const close = () => void navigate({ to: "/mail/$mailboxId/$folder", params: { mailboxId, folder: slug }, search });
  // Escape goes back while the message loads too; the message adds the other shortcuts.
  useHotkeys({ Escape: close });

  // The messages either side load in the background, so the pager and j and k open them at once.
  const qc = useQueryClient();
  const neighbors = pager.neighbors.join(",");
  useEffect(() => {
    for (const next of neighbors ? neighbors.split(",") : []) void qc.prefetchQuery(messageQuery(mailboxId, next));
  }, [qc, mailboxId, neighbors]);

  return (
    // Keyed, so each message gets a new boundary: one that shows its stand-in at once,
    // where an old one would keep the last message on screen while this one loads.
    <MessageBoundary
      key={id}
      fallback={(error, retry) => (
        <ReaderFrame close={close} pager={pager}>
          <div className="p-6">
            <ErrorBox
              error={error}
              title="This message could not be opened."
              onRetry={() => {
                reset();
                retry();
              }}
            />
          </div>
        </ReaderFrame>
      )}
    >
      <Suspense fallback={<ReaderSkeleton close={close} pager={pager} />}>
        <OpenMessage mailboxId={mailboxId} id={id} folders={folders} pager={pager} close={close} />
      </Suspense>
    </MessageBoundary>
  );
}

/** Catches a message that cannot be loaded, leaving the reader's frame and the list in place. */
class MessageBoundary extends Component<
  { fallback: (error: unknown, retry: () => void) => ReactNode; children: ReactNode },
  { error: { value: unknown } | null }
> {
  state: { error: { value: unknown } | null } = { error: null };
  static getDerivedStateFromError(error: unknown) {
    return { error: { value: error } };
  }
  render() {
    const { error } = this.state;
    return error ? this.props.fallback(error.value, () => this.setState({ error: null })) : this.props.children;
  }
}

/** The way back to the list and the pager, above whatever the reader shows. */
function ReaderFrame({ close, pager, children }: { close: () => void; pager: ReturnType<typeof useListPager>; children: ReactNode }) {
  return (
    <div className="flex h-full flex-col">
      <div className="flex min-h-12 shrink-0 items-center gap-0.5 px-2 py-1">
        <IconButton round label="Back to list" onClick={close}>
          <ArrowLeft className="size-5" />
        </IconButton>
        <ListPager pager={pager} />
      </div>
      {children}
    </div>
  );
}

/** The reader while its message loads: its subject and sender as the list has them, and lines for its text. */
function ReaderSkeleton({ close, pager }: { close: () => void; pager: ReturnType<typeof useListPager> }) {
  const m = pager.current;
  const bar = "block animate-pulse rounded-full bg-subtle";
  return (
    <ReaderFrame close={close} pager={pager}>
      <div className="reader-paper flex min-h-0 flex-1 flex-col">
        <div aria-busy="true" aria-label="Loading message" className="scroll-pane min-h-0 flex-1 animate-fade-in px-3 pb-5 sm:px-5">
          <div className="pt-5 pb-3 sm:ml-13">
            {m ? (
              <p className="text-[22px] leading-snug wrap-anywhere">{m.subject || "(no subject)"}</p>
            ) : (
              <span className={cx(bar, "my-1.5 h-5 w-2/3")} />
            )}
          </div>
          <div className="flex items-start gap-4 pt-4 pb-2">
            {m ? <Avatar name={displayName(m.from)} /> : <span className="size-9 shrink-0 animate-pulse rounded-full bg-subtle" />}
            <div className="flex min-w-0 flex-1 flex-col gap-2 pt-0.5">
              {m ? <span className="truncate font-semibold">{displayName(m.from)}</span> : <span className={cx(bar, "h-3.5 w-40")} />}
              <span className={cx(bar, "h-3 w-24")} />
            </div>
            {m && <span className="shrink-0 text-xs text-muted">{listDate(m.date ?? m.received_at)}</span>}
          </div>
          <BodySkeleton className="sm:ml-13" />
        </div>
      </div>
    </ReaderFrame>
  );
}

function OpenMessage({
  mailboxId,
  id,
  folders,
  pager,
  close,
}: {
  mailboxId: string;
  id: string;
  folders: Folder[];
  pager: ReturnType<typeof useListPager>;
  close: () => void;
}) {
  const navigate = useNavigate();
  const search = Route.useSearch();
  const message = useSuspenseQuery(messageQuery(mailboxId, id));
  const m = message.data;
  const thread = useQuery(threadQuery(mailboxId, m.thread_id));
  const actions = useMessageActions(mailboxId, folders);

  const folder = folders.find((f) => f.id === m.folder_id);
  // What Archive, Delete and Move act on: the conversation's messages in this message's folder, as in Gmail.
  const inFolder = useMemo(() => (thread.data ?? []).filter((t) => t.folder_id === m.folder_id), [m, thread.data]);
  const ids = [m.id, ...inFolder.map((t) => t.id).filter((x) => x !== m.id)];
  useMarkRead(m, inFolder, actions, { message: !message.isFetching, thread: thread.isSuccess && !thread.isFetching });

  const compose = (mode: ComposeMode) =>
    void navigate({
      to: "/mail/$mailboxId/compose",
      params: { mailboxId },
      search: mode === "forward" ? { forward: m.id } : { reply: m.id, all: mode === "all" ? true : undefined },
    });

  useHotkeys({
    r: () => compose("reply"),
    a: () => compose("all"),
    f: () => compose("forward"),
    e: () => folder?.role !== "archive" && void actions.archive(ids).then(close),
    "#": () => void actions.remove(ids, folder).then(close),
    s: () => actions.setFlagged([m.id], !hasFlag(m.flags, "\\Flagged")),
    u: () => {
      actions.setRead([m.id], false);
      close();
    },
  });

  return (
    <div className="flex h-full flex-col">
      <ReaderToolbar mailboxId={mailboxId} message={m} folder={folder} folders={folders} ids={ids} actions={actions} close={close}>
        <ListPager pager={pager} />
      </ReaderToolbar>

      <div className="reader-paper flex min-h-0 flex-1 flex-col">
        <div key={m.id} className="reader-content scroll-pane min-h-0 flex-1 animate-rise-in px-3 pb-5 sm:px-5">
          {/* Opened from search results, the message marks what the search found, as in Gmail. */}
          <HighlightSearch q={search.q}>
            <Conversation mailboxId={mailboxId} message={m} folder={folder} thread={thread.data ?? []} folders={folders} />
          </HighlightSearch>
        </div>
        <ReplyBar message={m} compose={compose} />
      </div>
    </div>
  );
}

type ComposeMode = "reply" | "all" | "forward";

/**
 * Opening a conversation marks it read: the message, and its unread messages in the same
 * folder, which arrive a moment later with the thread. Each message is looked at once per
 * opening, so marking it unread while it is open, or a failed request putting its flag
 * back, does not mark it read again. Only fresh copies are looked at, so a cached copy
 * from before it was marked unread elsewhere does not count (see `lookAtOpen`).
 */
function useMarkRead(m: MessageDetail | undefined, inFolder: MessageSummary[], actions: MessageActions, fresh: { message: boolean; thread: boolean }) {
  const looked = useRef<Looked>({ ids: new Set() });
  const { message: messageFresh, thread: threadFresh } = fresh;
  useEffect(() => {
    if (!m) return;
    const next = lookAtOpen(looked.current, m, inFolder, { message: messageFresh, thread: threadFresh });
    looked.current = next.looked;
    if (next.read.length) actions.setRead(next.read, true);
  }, [m, inFolder, actions, messageFresh, threadFresh]);
}

/**
 * Where the open message is in the list behind it, and opening the newer or older one. It is the
 * same list the page behind shows, in the same order, so they follow it: an Unread first or
 * Starred first inbox's first section, then the other. The open message stays where it was
 * when it was opened (see `keepInPlace`).
 */
function useListPager(mailboxId: string, slug: string, id: string, folders: Folder[]) {
  const navigate = useNavigate();
  const search = Route.useSearch();
  const listFolder = findFolder(folders, slug);
  const prefs = categoryPrefs.use();
  const type = inboxTypePref.use();
  const tabs = TAB_CATEGORIES.filter((c) => prefs.tabs.includes(c));
  const lists = listFolder ? viewLists(listFolder, { q: search.q, category: search.category, type, tabs }) : [{ folder: "inbox" }];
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
  // Where the open message was when it was first found in the lists.
  const [pin, setPin] = useState<PagerPin>();
  const found = pin?.item.id === id ? undefined : pinAt(loaded, id);
  if (found) setPin(found);
  const kept = pin?.item.id === id ? pin : undefined;
  const [firstItems, restItems] = useMemo(() => keepInPlace(loaded, kept), [loaded, kept]);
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
      void navigate({ to: "/mail/$mailboxId/compose", params: { mailboxId }, search: { draft: next.id } });
    } else {
      void navigate({ to: "/mail/$mailboxId/$folder/$messageId", params: { mailboxId, folder: slug, messageId: next.id }, search });
    }
  };
  // A filtered list counts what it has loaded; a whole folder knows its size, sectioned or not.
  const counted = !restParams && (params.q || params.is || params.category);
  const total = counted
    ? `${items.length}${first.hasNextPage ? "+" : ""}`
    : params.group
      ? listCounts(listFolder).total
      : (listFolder?.total ?? items.length);
  const hasNext =
    !first.isFetchingNextPage && !rest.isFetchingNextPage && (items[position + 1] !== undefined || (position >= 0 && section.hasNextPage));
  /** The open message's row in the list, and the rows either side, to load ahead. */
  const current = position >= 0 ? items[position] : undefined;
  const neighbors = [items[position - 1], items[position + 1]].filter((x): x is MessageSummary => x !== undefined && position >= 0).map((x) => x.id);
  return { position, total, go, hasNext, current, neighbors };
}

function ListPager({ pager }: { pager: ReturnType<typeof useListPager> }) {
  if (pager.position < 0) return null;
  return (
    <div className="ml-auto flex items-center text-xs tabular-nums text-muted">
      <span className="hidden pr-2 sm:inline">{pager.position + 1} of {pager.total}</span>
      <IconButton round label="Previous message" disabled={!pager.position} onClick={() => void pager.go(-1)}><ChevronLeft className="size-5" /></IconButton>
      <IconButton round label="Next message" disabled={!pager.hasNext} onClick={() => void pager.go(1)}><ChevronRight className="size-5" /></IconButton>
    </div>
  );
}

/** Above the open message: back to the list, and what to do with the conversation. `children` go at the end. */
function ReaderToolbar({
  mailboxId,
  message: m,
  folder,
  folders,
  ids,
  actions,
  close,
  children,
}: {
  mailboxId: string;
  message: MessageDetail;
  folder: Folder | undefined;
  folders: Folder[];
  /** What the actions act on. */
  ids: string[];
  actions: MessageActions;
  close: () => void;
  children: ReactNode;
}) {
  const confirm = useConfirm();
  const remove = async () => {
    if (folder?.role === "trash") {
      const ok = await confirm({
        title: ids.length === 1 ? "Delete this message forever?" : `Delete these ${ids.length} messages forever?`,
        description: "This cannot be undone.",
        confirmLabel: "Delete forever",
        danger: true,
      });
      if (!ok) return;
    }
    void actions.remove(ids, folder).then(close);
  };
  return (
    <div className="flex min-h-12 shrink-0 flex-wrap items-center gap-0.5 px-2 py-1">
      <IconButton round label="Back to list" onClick={close}>
        <ArrowLeft className="size-5" />
      </IconButton>
      {folder?.role !== "archive" && (
        <IconButton round label="Archive (e)" onClick={() => void actions.archive(ids).then(close)}>
          <Archive className="size-5" />
        </IconButton>
      )}
      {folder?.role === "junk" ? (
        <NotJunkButton mailboxId={mailboxId} message={m} onDone={() => void actions.notJunk(ids).then(close)} />
      ) : (
        <IconButton round label="Move to Junk" onClick={() => void actions.junk(ids).then(close)}>
          <ShieldAlert className="size-5" />
        </IconButton>
      )}
      <IconButton round label={folder?.role === "trash" ? "Delete forever" : "Delete (#)"} onClick={() => void remove()}>
        <Trash2 className="size-5" />
      </IconButton>
      <MoveMenu folders={folders} exclude={m.folder_id} onPick={(f) => void actions.move(ids, f).then(close)} />
      <Separator />
      <IconButton round
        label="Mark as unread (u)"
        onClick={() => {
          actions.setRead([m.id], false);
          close();
        }}
      >
        <Mail className="size-5" />
      </IconButton>
      <MoreMenu mailboxId={mailboxId} message={m} />
      {children}
    </div>
  );
}

/** Under the open message: Reply, Reply all when it went to others too, and Forward. */
function ReplyBar({ message: m, compose }: { message: MessageDetail; compose: (mode: ComposeMode) => void }) {
  return (
    <div className="flex shrink-0 flex-wrap gap-2 border-t border-line px-3 py-3 sm:pl-[72px] print:hidden">
      <ComposeButton icon={<Reply className="size-4" />} label="Reply" onClick={() => compose("reply")} />
      {m.to.length + m.cc.length > 1 && (
        <ComposeButton icon={<ReplyAll className="size-4" />} label="Reply all" onClick={() => compose("all")} />
      )}
      <ComposeButton icon={<Forward className="size-4" />} label="Forward" onClick={() => compose("forward")} />
    </div>
  );
}

function ComposeButton({ icon, label, onClick }: { icon: React.ReactNode; label: string; onClick: () => void }) {
  return (
    <PlainButton
      onClick={onClick}
      className="inline-flex h-9 items-center gap-2 rounded-full border border-line-strong px-4 text-sm font-medium transition-[background-color,scale] duration-150 ease-smooth hover:bg-subtle active:scale-[0.97]"
    >
      {icon}
      {label}
    </PlainButton>
  );
}

/** The fewest messages in a row worth folding into a count. */
const FOLD_AT = 3;

/**
 * The open message among the rest of its conversation, as Gmail shows a long one:
 * the first, the newest and the open message stay in view, and a run of others
 * between them folds into a circled count until it is clicked. It opens folded
 * every time, and Collapse all folds it again.
 */
function Conversation({
  mailboxId,
  message: m,
  folder,
  thread,
  folders,
}: {
  mailboxId: string;
  message: MessageDetail;
  folder: Folder | undefined;
  thread: MessageSummary[];
  folders: Folder[];
}) {
  // Messages a click on a count has shown, and those opened in full.
  const [unfolded, setUnfolded] = useState<ReadonlySet<string>>(() => new Set());
  const [opened, setOpened] = useState<ReadonlySet<string>>(() => new Set());
  const collapseAll = () => {
    setUnfolded(new Set());
    setOpened(new Set());
  };
  const setOpen = (id: string, open: boolean) =>
    setOpened((s) => {
      const next = new Set(s);
      if (open) next.add(id);
      else next.delete(id);
      return next;
    });

  const others = thread.filter((t) => t.id !== m.id).sort((a, b) => a.received_at - b.received_at);
  const earlier = others.filter((t) => t.received_at <= m.received_at);
  const later = others.filter((t) => t.received_at > m.received_at);
  // Unread messages in the same folder open with it, as in Gmail. Opening marks them read, so this looks before that lands.
  const unreadKey = others.filter((t) => t.folder_id === m.folder_id && !hasFlag(t.flags, "\\Seen")).map((t) => t.id).join(",");
  useEffect(() => {
    if (unreadKey) setOpened((s) => new Set([...s, ...unreadKey.split(",")]));
  }, [unreadKey]);
  const keep = (t: MessageSummary) => t === earlier[0] || t === later.at(-1) || unfolded.has(t.id) || opened.has(t.id);
  const item = (t: MessageSummary) => (
    <ThreadItem
      key={t.id}
      mailboxId={mailboxId}
      summary={t}
      folders={folders}
      open={opened.has(t.id)}
      onOpenChange={(open) => setOpen(t.id, open)}
    />
  );

  const rows = (items: MessageSummary[]) => {
    const out: ReactNode[] = [];
    let run: MessageSummary[] = [];
    const flush = () => {
      if (run.length >= FOLD_AT) {
        const ids = run.map((t) => t.id);
        out.push(
          <FoldedMessages key={`fold-${ids[0]}`} count={ids.length} onOpen={() => setUnfolded((s) => new Set([...s, ...ids]))} />,
        );
      } else {
        out.push(...run.map(item));
      }
      run = [];
    };
    for (const t of items) {
      if (keep(t)) {
        flush();
        out.push(item(t));
      } else {
        run.push(t);
      }
    }
    flush();
    return out;
  };

  return (
    <>
      <div className="flex items-start gap-2 pt-5 pb-3 sm:ml-13">
        <div className="min-w-0 flex-1">
          <h1 className="inline text-[22px] leading-snug font-normal wrap-anywhere">{m.subject ? <Marked text={m.subject} part="subject" /> : "(no subject)"}</h1>
          {folder && <Link to="/mail/$mailboxId/$folder" params={{ mailboxId, folder: folderSlug(folder) }} className="ml-2 inline-block rounded bg-subtle px-1.5 py-0.5 align-middle text-xs text-muted hover:bg-hover">{folderLabel(folder)}</Link>}
        </div>
        <div className="flex print:hidden">
          {(unfolded.size > 0 || opened.size > 0) && (
            <IconButton round label="Collapse all" onClick={collapseAll}><ChevronsDownUp className="size-5" /></IconButton>
          )}
          <IconButton round label="Print conversation" onClick={() => window.print()}><Printer className="size-5" /></IconButton>
          <Tip label="Open conversation in new tab">
            <a href={window.location.href} target="_blank" rel="noopener noreferrer" aria-label="Open conversation in new tab" className="grid size-8 place-items-center rounded-md text-muted hover:bg-hover"><ExternalLink className="size-5" /></a>
          </Tip>
        </div>
      </div>
      {folder?.role === "junk" && (
        <div className="mb-4 flex items-start gap-2 rounded-md border border-warn/30 bg-warn-soft px-3 py-2.5 text-sm text-warn">
          <ShieldAlert className="mt-0.5 size-4 shrink-0" />
          <span>
            This message is in Junk. Links and images in it may not be safe. If it is from someone you know, use the
            Not junk button.
          </span>
        </div>
      )}
      {rows(earlier)}
      <MessageCard mailboxId={mailboxId} message={m} folders={folders} expanded />
      {rows(later)}
    </>
  );
}

/** Gmail's circled count of folded messages, on a double rule; a click shows them. */
function FoldedMessages({ count, onOpen }: { count: number; onOpen: () => void }) {
  return (
    <PlainButton
      onClick={onOpen}
      aria-label={`Show ${count} more messages`}
      data-fold
      className="group relative flex w-full items-center py-3 text-left"
    >
      <span aria-hidden className="absolute inset-x-0 top-1/2 h-1 -translate-y-1/2 border-y border-line" />
      <span className="relative grid size-9 place-items-center rounded-full border border-line-strong bg-surface text-sm text-muted tabular-nums transition-[color,background-color,scale] duration-150 ease-smooth group-hover:scale-105 group-hover:bg-subtle group-hover:text-fg">
        {count}
      </span>
    </PlainButton>
  );
}

/** An earlier or later message in the conversation, collapsed until clicked. */
function ThreadItem({
  mailboxId,
  summary,
  folders,
  open,
  onOpenChange,
}: {
  mailboxId: string;
  summary: MessageSummary;
  folders: Folder[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const detail = useQuery({ ...messageQuery(mailboxId, summary.id), enabled: open });
  if (open && detail.data) {
    return (
      <div className="animate-fade-in">
        <MessageCard mailboxId={mailboxId} message={detail.data} folders={folders} expanded onCollapse={() => onOpenChange(false)} />
      </div>
    );
  }
  const folder = folders.find((f) => f.id === summary.folder_id);
  return (
    <PlainButton
      onClick={() => onOpenChange(true)}
      // The fold's own rules stand in for the line above it.
      className="flex w-full animate-fade-in items-center gap-4 border-b border-line py-4 text-left transition-colors duration-150 ease-smooth hover:bg-subtle [&:has(+[data-fold])]:border-b-transparent"
    >
      <Avatar name={displayName(summary.from)} />
      <span className="min-w-0 flex-1">
        <span className="flex items-baseline gap-2">
          <span className="truncate text-sm font-semibold"><Marked text={displayName(summary.from)} part="sender" /></span>
          {folder && folder.role !== "inbox" && <span className="text-xs text-muted">{folderLabel(folder)}</span>}
        </span>
        <span className="block truncate text-[13px] text-muted">{open && detail.isPending ? "Loading…" : <Marked text={summary.snippet} part="body" />}</span>
      </span>
      <span className="shrink-0 text-xs text-muted">{listDate(summary.date ?? summary.received_at)}</span>
    </PlainButton>
  );
}

/** Recipients by name, with the mailbox's own addresses as "me", as Gmail shows them. */
function useRecipients(mailboxId: string, list: EmailAddress[]): string {
  const { data: me } = useSuspenseQuery(meQuery);
  const own = new Set(me.mailboxes.find((x) => x.id === mailboxId)?.addresses.map((a) => a.toLowerCase()));
  const names = list.map((a) => (own.has(a.address.toLowerCase()) ? "me" : displayName(a)));
  // "me" first, and once.
  const sorted = [...new Set([...names.filter((n) => n === "me"), ...names.filter((n) => n !== "me")])];
  return sorted.join(", ") || "undisclosed recipients";
}

const CHECK_ICONS = {
  pass: <CircleCheck className="size-3.5 text-ok" aria-hidden />,
  fail: <CircleX className="size-3.5 text-danger" aria-hidden />,
  none: <CircleMinus className="size-3.5 text-faint" aria-hidden />,
};

/** The full sender, recipients, date and sender checks, in a popup under the recipients line. */
function MessageDetails({ message: m }: { mailboxId: string; message: MessageDetail }) {
  const auth = m.authentication;
  const rows: [string, ReactNode][] = [
    ["from", m.from ? <Person key="from" address={m.from} /> : "unknown"],
    ...(m.reply_to.length ? [["reply-to", <People key="reply-to" list={m.reply_to} />] as [string, ReactNode]] : []),
    ["to", m.to.length ? <People key="to" list={m.to} /> : "undisclosed recipients"],
    ...(m.cc.length ? [["cc", <People key="cc" list={m.cc} />] as [string, ReactNode]] : []),
    ...(m.bcc.length ? [["bcc", <People key="bcc" list={m.bcc} />] as [string, ReactNode]] : []),
    ["date", fullDate(m.date ?? m.received_at)],
    ["subject", m.subject || "(no subject)"],
    ...(auth?.mailed_by ? [["mailed-by", auth.mailed_by] as [string, ReactNode]] : []),
    ...(auth?.signed_by ? [["signed-by", auth.signed_by] as [string, ReactNode]] : []),
  ];
  if (auth) {
    const check = (name: string, result: string | null) => {
      const kind = result === "pass" ? "pass" : result === "fail" || result === "softfail" ? "fail" : "none";
      return (
        <Tip label={`${name} ${result ?? "none"}`}>
          <span tabIndex={0} className="inline-flex items-center gap-1 rounded outline-offset-2">
            {CHECK_ICONS[kind]}
            {name}
          </span>
        </Tip>
      );
    };
    rows.push([
      "security",
      <span key="security" className="flex flex-wrap gap-x-3 gap-y-1">
        {check("SPF", auth.spf)}
        {check("DKIM", auth.dkim)}
        {check("DMARC", auth.dmarc)}
      </span>,
    ]);
  }
  return (
    <Popover.Root>
      <Tip label="Show details">
        <Popover.Trigger
          aria-label="Show details"
          className="grid size-5 shrink-0 place-items-center rounded text-muted hover:bg-hover hover:text-fg data-popup-open:bg-hover data-popup-open:text-fg"
        >
          <ChevronDown className="size-3.5" />
        </Popover.Trigger>
      </Tip>
      <Popover.Portal>
        <Popover.Positioner side="bottom" align="start" sideOffset={6} collisionPadding={12} className="z-50">
          <Popover.Popup
            aria-label="Message details"
            className="theme-light max-h-(--available-height) max-w-[min(40rem,calc(100vw-1.5rem))] origin-(--transform-origin) overflow-y-auto rounded-lg border border-line bg-surface py-4 pr-6 pl-4 text-fg shadow-[0_2px_6px_rgb(0_0_0/0.15),0_8px_24px_rgb(0_0_0/0.15)] outline-none transition-[opacity,scale] duration-100 data-starting-style:scale-95 data-starting-style:opacity-0 data-ending-style:scale-95 data-ending-style:opacity-0"
          >
            <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2 text-[13px] leading-5">
              {rows.map(([label, value]) => (
                <Fragment key={label}>
                  <dt className="text-right whitespace-nowrap text-muted">{label}:</dt>
                  <dd className="min-w-0 break-words">{value}</dd>
                </Fragment>
              ))}
            </dl>
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}

function Person({ address: a }: { address: EmailAddress }) {
  return a.name ? (
    <>
      <span className="font-semibold">{a.name}</span> <span className="text-muted">&lt;{a.address}&gt;</span>
    </>
  ) : (
    <span>{a.address}</span>
  );
}

function People({ list }: { list: EmailAddress[] }) {
  return (
    <span className="flex flex-col gap-0.5">
      {list.map((a, i) => (
        <span key={i}>
          <Person address={a} />
        </span>
      ))}
    </span>
  );
}

/** Gmail's Unsubscribe beside the sender, for mail from a list. */
function UnsubscribeLink({ mailboxId, message: m }: { mailboxId: string; message: MessageDetail }) {
  const unsubscribe = useUnsubscribe(mailboxId);
  const option = detailOption(m.unsubscribe);
  if (!option) return null;
  if (m.flags.includes(UNSUBSCRIBED_KEYWORD)) return <span className="ml-2 text-[13px] text-muted">Unsubscribed</span>;
  const pending = unsubscribe.pendingId === m.id;
  return (
    <PlainButton
      onClick={() => void unsubscribe.run(m.id, displayName(m.from), option)}
      disabled={pending}
      className="ml-2 rounded px-0.5 text-[13px] font-medium text-accent hover:underline disabled:opacity-60"
    >
      {pending ? "Unsubscribing…" : "Unsubscribe"}
    </PlainButton>
  );
}

function MessageCard({
  mailboxId,
  message: m,
  folders,
  onCollapse,
}: {
  mailboxId: string;
  message: MessageDetail;
  folders: Folder[];
  expanded: boolean;
  onCollapse?: () => void;
}) {
  const navigate = useNavigate();
  const actions = useMessageActions(mailboxId, folders);
  const flagged = hasFlag(m.flags, "\\Flagged");
  const base = `${mbPath(mailboxId)}/messages/${m.id}`;
  const sender = m.from?.address ?? "";
  const auth = m.authentication;
  const authFailed = auth && (auth.dmarc === "fail" || (auth.spf === "fail" && auth.dkim !== "pass"));
  // Junk, and mail that may not be from who it says, never load images by themselves.
  const heldBack = folders.find((f) => f.id === m.folder_id)?.role === "junk" ? "junk" : authFailed ? "unverified" : null;
  const [showImages, setShowImages] = useState(
    () => !heldBack && (showImagesByDefault() || (sender !== "" && trustedImageSenders.has(sender))),
  );
  // Showing images prepares the body again; the one without them stays until that is done.
  const [showingImages, startShowingImages] = useTransition();
  const showImagesNow = () => startShowingImages(() => setShowImages(true));
  const cidUrl = useMemo(() => cidResolver(base, m.attachments), [base, m.attachments]);
  const recipients = useRecipients(mailboxId, [...m.to, ...m.cc]);
  // Inline images the HTML already shows are not listed again as attachments.
  const listed = m.attachments.filter((a) => !(a.content_id && m.html?.includes(`cid:${a.content_id}`)));

  return (
    <article className="min-w-0">
      <header className="flex flex-wrap items-start gap-x-4 gap-y-1 pt-4 pb-2">
        <Avatar name={displayName(m.from)} />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-baseline gap-x-2">
            <span className="font-semibold"><Marked text={displayName(m.from)} part="sender" /></span>
            {m.from?.name && <span className="break-all text-[13px] text-muted">&lt;<Marked text={m.from.address} part="sender" />&gt;</span>}
            <UnsubscribeLink mailboxId={mailboxId} message={m} />
          </div>
          <div className="flex min-w-0 items-center gap-0.5 text-[13px] text-muted">
            <span className="truncate">to {recipients}</span>
            <MessageDetails mailboxId={mailboxId} message={m} />
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-0.5">
          <Tip label={fullDate(m.date ?? m.received_at)}>
            <time className="text-xs text-muted">{listDate(m.date ?? m.received_at)}</time>
          </Tip>
          <IconButton round
            label="Star message"
            tooltip={flagged ? "Starred" : "Not starred"}
            render={<Toggle pressed={flagged} onPressedChange={(on) => actions.setFlagged([m.id], on)} />}
          >
            <Star filled={flagged} className={cx("size-4", flagged && "text-amber-400")} />
          </IconButton>
          <IconButton round label="Reply to sender" onClick={() => void navigate({ to: "/mail/$mailboxId/compose", params: { mailboxId }, search: { reply: m.id } })}><Reply className="size-5" /></IconButton>
          {onCollapse && <IconButton round label="Collapse message" onClick={onCollapse}><ChevronUp className="size-5" /></IconButton>}
        </div>
      </header>
      <div className="min-w-0 pb-4 sm:ml-13">
        {authFailed && (
          <div className="mb-3 flex items-start gap-2 rounded-md border border-danger/30 bg-danger-soft px-3 py-2 text-sm text-danger">
            <AlertTriangle className="mt-0.5 size-4 shrink-0" />
            <span>
              This message failed sender checks (SPF {auth.spf ?? "none"}, DMARC {auth.dmarc ?? "none"}). It may not be from{" "}
              {m.from?.address ?? "the sender it shows"}.
            </span>
          </div>
        )}
        {m.html ? (
          <HtmlBody
            html={m.html}
            cacheKey={`${mailboxId}/${m.id}`}
            allowRemote={showImages}
            cidUrl={cidUrl}
            attachmentsPath={`${base}/attachments/`}
            // Preparing the body counts the remote images it hides; with them shown, there are none.
            banner={(blocked) =>
              blocked > 0 && (
                <RemoteImagesBanner
                  reason={heldBack ?? "setting"}
                  onShow={showImagesNow}
                  showing={showingImages}
                  onAlways={
                    heldBack || !sender
                      ? undefined
                      : () => {
                          trustedImageSenders.add(sender);
                          showImagesNow();
                        }
                  }
                />
              )
            }
          />
        ) : m.text ? (
          <TextBody text={m.text} />
        ) : (
          <p className="text-sm text-muted italic">This message has no text.</p>
        )}
        {listed.length > 0 && <Attachments base={base} attachments={listed} />}
      </div>
    </article>
  );
}

const PREVIEWABLE = new Set(["image/png", "image/jpeg", "image/gif", "image/webp", "image/avif"]);

function Attachments({ base, attachments }: { base: string; attachments: AttachmentInfo[] }) {
  return (
    <div className="mt-4 border-t border-line pt-3">
      <p className="mb-2 flex items-center gap-1.5 text-xs font-medium text-muted">
        <Paperclip className="size-3.5" /> {attachments.length} attachment{attachments.length === 1 ? "" : "s"}
      </p>
      <div className="flex flex-wrap gap-2">
        {attachments.map((a) => (
          <a
            key={a.index}
            href={`${base}/attachments/${a.index}`}
            download={a.filename ?? true}
            className="group flex w-52 items-center gap-2.5 rounded-md border border-line p-2 hover:bg-subtle"
          >
            <AttachmentThumb
              src={PREVIEWABLE.has(a.content_type.toLowerCase()) ? `${base}/attachments/${a.index}?inline=1` : undefined}
              type={a.content_type}
              filename={a.filename ?? ""}
            />
            <span className="min-w-0 flex-1">
              <span className="block truncate text-[13px] font-medium">{a.filename ?? "attachment"}</span>
              <span className="block text-xs text-muted">{formatBytes(a.size)}</span>
            </span>
            <Download className="size-4 shrink-0 text-muted opacity-0 group-hover:opacity-100" />
          </a>
        ))}
      </div>
    </div>
  );
}

/** A picture's preview, or its file type's icon when there is none or it does not load. */
function AttachmentThumb({ src, type, filename }: { src?: string; type: string; filename: string }) {
  const [failed, setFailed] = useState(false);
  if (src && !failed) {
    return <img src={src} alt="" onError={() => setFailed(true)} className="size-10 shrink-0 rounded object-cover" loading="lazy" />;
  }
  return (
    <span className="flex size-10 shrink-0 items-center justify-center rounded bg-subtle">
      <FileIcon type={type} filename={filename} className="size-5" />
    </span>
  );
}

function NotJunkButton({ mailboxId, message, onDone }: { mailboxId: string; message: MessageDetail; onDone: () => void }) {
  const toast = useToast();
  const allow = useMutation({
    mutationFn: () => api(`${mbPath(mailboxId)}/senders`, { method: "POST", body: { pattern: message.from!.address, action: "allow" } }),
    onError: (err) => toast.error(err),
  });
  return (
    <IconButton round
      label="Not junk"
      onClick={() => {
        if (message.from?.address) allow.mutate();
        onDone();
        toast.info(`Moved to Inbox. Mail from ${message.from?.address ?? "this sender"} will skip Junk.`);
      }}
    >
      <Inbox className="size-4" />
    </IconButton>
  );
}

function MoreMenu({ mailboxId, message: m }: { mailboxId: string; message: MessageDetail }) {
  const toast = useToast();
  const senders = useQuery({ ...sendersQuery(mailboxId), enabled: false });
  const block = useMutation({
    mutationFn: (pattern: string) => api(`${mbPath(mailboxId)}/senders`, { method: "POST", body: { pattern, action: "block" } }),
    onSuccess: (_d, pattern) => {
      toast.info(`Mail from ${pattern} will go to Junk.`);
      void senders.refetch();
    },
    onError: (err) => toast.error(err),
  });
  const address = m.from?.address;
  const domain = address?.split("@")[1];
  return (
    <Menu
      align="end"
      trigger={
        <IconButton round label="More" render={<MenuTrigger />}>
          <MoreVertical className="size-5" />
        </IconButton>
      }
    >
      <MenuLinkItem href={`${mbPath(mailboxId)}/messages/${m.id}/raw`}>
        <Download className="size-4 text-muted" /> Download original (.eml)
      </MenuLinkItem>
      {address && (
        <MenuItem onClick={() => block.mutate(address)}>
          <Ban className="size-4 text-muted" /> Send mail from {address} to Junk
        </MenuItem>
      )}
      {domain && (
        <MenuItem onClick={() => block.mutate(`@${domain}`)}>
          <Ban className="size-4 text-muted" /> Send mail from @{domain} to Junk
        </MenuItem>
      )}
      <MenuLinkItem render={<Link to="/settings/filters" />} className="text-muted">
        Manage sender lists…
      </MenuLinkItem>
    </Menu>
  );
}
