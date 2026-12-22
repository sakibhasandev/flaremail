import { Component, Suspense, useEffect, useMemo, useRef, type ReactNode } from "react";
import { createFileRoute, Link, useNavigate, type ErrorComponentProps } from "@tanstack/react-router";
import { NewBuild } from "../../../../components/NewBuild";
import { isNewBuildError } from "../../../../lib/newBuild";
import { useQuery, useQueryClient, useQueryErrorResetBoundary, useSuspenseQuery } from "@tanstack/react-query";
import { ArrowLeft } from "../../../../components/icons";
import type { Folder, MessageDetail, MessageSummary } from "@flaremail/api";
import { foldersQuery, messageQuery, threadQuery } from "../../../../lib/queries";
import { lookAtOpen, type Looked } from "../../../../lib/conversations";
import { useMessageActions, useRemoveMessages, type MessageActions } from "../../../../lib/actions";
import { hasFlag } from "../../../../lib/format";
import { useHotkeys } from "../../../../lib/hotkeys";
import { HighlightSearch } from "../../../../lib/highlight";
import { ArrivalScope, useArrival } from "../../../../lib/motion";
import { cx, ErrorBox, IconButton, Spinner } from "../../../../components/ui";
import { Conversation } from "../../../../components/reader/Conversation";
import { ListPager, useListPager } from "../../../../components/reader/ListPager";
import { ReaderToolbar } from "../../../../components/reader/ReaderToolbar";
import { ReplyBar, useSuggestReplies, type ComposeMode } from "../../../../components/reader/Replies";
import { useNotJunk } from "../../../../components/reader/useNotJunk";

export const Route = createFileRoute("/$mailboxId/_mail/$folder/$messageId")({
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
  if (isNewBuildError(error)) return <NewBuild />;
  return (
    <div className="flex flex-col items-start gap-3 p-6">
      <ErrorBox error={error} title="This message could not be shown." onRetry={reset} />
      <Link to="/$mailboxId/$folder" params={{ mailboxId, folder }} search={search} className="text-sm font-medium text-accent hover:underline">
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
  const close = () => void navigate({ to: "/$mailboxId/$folder", params: { mailboxId, folder: slug }, search });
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
      {/* A message already loaded, as on hovering its row, shows at once; one that loads rises in. */}
      <ArrivalScope>
        <Suspense fallback={<ReaderLoading close={close} pager={pager} />}>
          <OpenMessage mailboxId={mailboxId} id={id} folders={folders} pager={pager} close={close} />
        </Suspense>
      </ArrivalScope>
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

/** The reader while its message loads: the way back and the pager at once, and a spinner. */
function ReaderLoading({ close, pager }: { close: () => void; pager: ReturnType<typeof useListPager> }) {
  return (
    <ReaderFrame close={close} pager={pager}>
      <div role="status" aria-label="Loading message" className="reader-paper flex min-h-0 flex-1 animate-fade-in justify-center pt-16">
        <Spinner className="size-6" />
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
  const notJunk = useNotJunk(mailboxId, m);
  const rise = useArrival();

  const folder = folders.find((f) => f.id === m.folder_id);
  // What Archive, Delete and Move act on: the conversation's messages in this message's folder, as in Gmail.
  const inFolder = useMemo(() => (thread.data ?? []).filter((t) => t.folder_id === m.folder_id), [m, thread.data]);
  const ids = [m.id, ...inFolder.map((t) => t.id).filter((x) => x !== m.id)];
  useMarkRead(m, inFolder, actions, { message: !message.isFetching, thread: thread.isSuccess && !thread.isFetching });

  const compose = (mode: ComposeMode, text?: string) =>
    void navigate({
      to: "/$mailboxId/compose",
      params: { mailboxId },
      search: mode === "forward" ? { forward: m.id } : { reply: m.id, all: mode === "all" ? true : undefined, text },
    });
  const suggest = useSuggestReplies(mailboxId, m, folder, thread.data);
  const removeMessages = useRemoveMessages(actions);
  /** Delete, from the toolbar or the `#` key: in Trash it asks first, as it deletes for good. */
  const remove = () => void removeMessages(ids, folder).then((removed) => removed && close());

  useHotkeys({
    r: () => compose("reply"),
    a: () => compose("all"),
    f: () => compose("forward"),
    e: () => folder?.role !== "archive" && void actions.archive(ids).then(close),
    "#": remove,
    s: () => actions.setFlagged([m.id], !hasFlag(m.flags, "\\Flagged")),
    u: () => {
      actions.setRead([m.id], false);
      close();
    },
  });

  return (
    <div className="flex h-full flex-col">
      <ReaderToolbar mailboxId={mailboxId} message={m} folder={folder} folders={folders} ids={ids} actions={actions} remove={remove} close={close}>
        <ListPager pager={pager} />
      </ReaderToolbar>

      <div className="reader-paper flex min-h-0 flex-1 flex-col">
        <div key={m.id} className={cx("reader-content scroll-pane min-h-0 flex-1 px-3 pb-5 sm:px-5", rise && "animate-rise-in")}>
          {/* Opened from search results, the message marks what the search found, as in Gmail. */}
          <HighlightSearch q={search.q}>
            <Conversation
              mailboxId={mailboxId}
              message={m}
              folder={folder}
              thread={thread.data ?? []}
              folders={folders}
              onNotJunk={() => notJunk(() => void actions.notJunk(ids).then(close))}
              onJunk={() => void actions.junk(ids).then(close)}
            />
          </HighlightSearch>
        </div>
        <ReplyBar mailboxId={mailboxId} message={m} compose={compose} suggest={suggest} />
      </div>
    </div>
  );
}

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
