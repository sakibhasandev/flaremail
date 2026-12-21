import { Component, Fragment, Suspense, useEffect, useMemo, useRef, useState, useTransition, type ReactNode } from "react";
import { createFileRoute, Link, useNavigate, type ErrorComponentProps } from "@tanstack/react-router";
import { NewBuild } from "../../../../components/NewBuild";
import { isNewBuildError } from "../../../../lib/newBuild";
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
  Info,
  Mail,
  MoreVertical,
  Paperclip,
  Reply,
  ReplyAll,
  ShieldAlert,
  Sparkles,
  Star,
  Trash2,
  X,
} from "../../../../components/icons";
import {
  UNSUBSCRIBED_KEYWORD,
  unsubscribeOption,
  type AttachmentInfo,
  type EmailAddress,
  type Folder,
  type FolderRole,
  type MessageDetail,
  type MessageSummary,
  type SenderRule,
  type SpamFilterResult,
  type SpamVerdict,
} from "@flaremail/api";
import {
  aiSettingsQuery,
  foldersQuery,
  keepInPlace,
  meQuery,
  messagesQuery,
  mbPath,
  messageQuery,
  pinAt,
  sendersQuery,
  suggestedRepliesQuery,
  summarizeThread,
  threadQuery,
  threadSummaryQuery,
  useSearchSort,
  viewLists,
  type ListParams,
  type PagerPin,
} from "../../../../lib/queries";
import { listCounts, lookAtOpen, type Looked } from "../../../../lib/conversations";
import { categoryPrefs, inboxType as inboxTypePref, suggestedReplies as suggestedRepliesPref, TAB_CATEGORIES } from "../../../../lib/display";
import { useMessageActions, useRemoveMessages, type MessageActions } from "../../../../lib/actions";
import { api } from "../../../../lib/api";
import { htmlTextLength } from "../../../../lib/richtext";
import { displayName, findFolder, formatBytes, fullDate, hasFlag, listDate, folderLabel, folderSlug } from "../../../../lib/format";
import { showImagesByDefault, trustedImageSenders } from "../../../../lib/prefs";
import { useHotkeys } from "../../../../lib/hotkeys";
import { HtmlBody, TextBody, RemoteImagesBanner, cidResolver } from "../../../../components/MessageBody";
import { MoveMenu } from "../../../../components/MoveMenu";
import { useUnsubscribe } from "../../../../components/Unsubscribe";
import { FileIcon } from "../../../../components/FileIcon";
import { KeyDetailsCard, showsDetails } from "../../../../components/KeyDetails";
import { HighlightSearch, Marked } from "../../../../lib/highlight";
import { ArrivalScope, useArrival } from "../../../../lib/motion";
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
  Spinner,
  Tip,
  useToast,
} from "../../../../components/ui";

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
  remove,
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
  /** Delete, which asks first where it deletes for good. */
  remove: () => void;
  close: () => void;
  children: ReactNode;
}) {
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
      <IconButton round label={folder?.role === "trash" ? "Delete forever" : "Delete (#)"} onClick={remove}>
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

/** Under the open message: replies the writing model suggests, then Reply, Reply all when it went to others too, and Forward. */
function ReplyBar({
  mailboxId,
  message: m,
  compose,
  suggest,
}: {
  mailboxId: string;
  message: MessageDetail;
  compose: (mode: ComposeMode, text?: string) => void;
  /** Whether to suggest replies to the message. */
  suggest: boolean;
}) {
  return (
    <div className="flex shrink-0 flex-wrap gap-2 border-t border-line px-3 py-3 sm:pl-[72px] print:hidden">
      {suggest && <SuggestedReplies key={m.id} mailboxId={mailboxId} id={m.id} onPick={(text) => compose("reply", text)} />}
      <ComposeButton icon={<Reply className="size-4" />} label="Reply" onClick={() => compose("reply")} />
      {m.to.length + m.cc.length > 1 && (
        <ComposeButton icon={<ReplyAll className="size-4" />} label="Reply all" onClick={() => compose("all")} />
      )}
      <ComposeButton icon={<Forward className="size-4" />} label="Forward" onClick={() => compose("forward")} />
    </div>
  );
}

/** Senders whose mail is not answered: no-reply addresses, notifications and bounces. */
const NO_REPLY = /^(no-?reply|do-?not-?reply|notifications?|notify|alerts?|mailer-daemon|postmaster|bounces?)([+.@-]|$)/i;

/**
 * Whether to suggest replies to the open message: when the mailbox has writing help on and this
 * browser shows suggestions, for personal mail from someone else that has not been answered and
 * is the newest in its conversation. Not for lists, notifications, Junk or doubtful mail.
 */
function useSuggestReplies(mailboxId: string, m: MessageDetail, folder: Folder | undefined, thread: MessageSummary[] | undefined): boolean {
  const ai = useQuery(aiSettingsQuery(mailboxId));
  const wanted = suggestedRepliesPref.use();
  const { data: me } = useSuspenseQuery(meQuery);
  if (!ai.data?.writing_help || !wanted || !thread) return false;
  const own = new Set(me.mailboxes.find((x) => x.id === mailboxId)?.addresses.map((a) => a.toLowerCase()));
  if (!wantsReply(m, folder, own)) return false;
  // A later message, such as the reply already sent, answers it.
  return !thread.some((t) => t.id !== m.id && t.received_at > m.received_at);
}

/** Folders whose mail gets no suggested replies. */
const NO_REPLY_FOLDERS = new Set<FolderRole | null | undefined>(["junk", "trash", "drafts", "sent"]);

/** Whether a message is personal mail from someone other than `own` addresses that has not been answered, and not doubtful. */
function wantsReply(m: MessageDetail, folder: Folder | undefined, own: Set<string>): boolean {
  const from = m.from?.address.toLowerCase();
  if (!from || own.has(from) || NO_REPLY.test(from)) return false;
  if (NO_REPLY_FOLDERS.has(folder?.role)) return false;
  if (m.category !== null || m.unsubscribe !== null || hasFlag(m.flags, "\\Answered") || spamFlagged(m)) return false;
  return !failedSenderChecks(m);
}

/** Gmail's suggested replies: each starts a reply with its text. Nothing shows while they load, or if there are none. */
function SuggestedReplies({ mailboxId, id, onPick }: { mailboxId: string; id: string; onPick: (text: string) => void }) {
  const query = useQuery(suggestedRepliesQuery(mailboxId, id));
  const replies = query.data?.replies ?? [];
  const fade = useArrival(replies.length > 0);
  if (replies.length === 0) return null;
  return (
    <div role="group" aria-label="Suggested replies, written by AI" className={cx("flex w-full flex-wrap items-center gap-2 pb-2", fade && "animate-fade-in")}>
      {replies.map((text) => (
        <PlainButton
          key={text}
          onClick={() => onPick(text)}
          className="h-9 max-w-full truncate rounded-lg border border-faint bg-surface px-4 text-sm font-medium text-accent transition-[background-color,scale] duration-150 ease-smooth hover:bg-accent-soft/50 active:scale-[0.97]"
        >
          {text}
        </PlainButton>
      ))}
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

/** What the spam filter thought a message is, in a sentence: "it looks like phishing". */
const LOOKS_LIKE: Record<Exclude<SpamVerdict, "legitimate">, string> = {
  spam: "it looks like spam",
  phishing: "it looks like phishing, an attempt to get passwords, codes or payment details",
  scam: "it looks like a scam",
};

/** The most likely of the spam filter's answers other than legitimate. */
function likeliestThreat(spam: SpamFilterResult): Exclude<SpamVerdict, "legitimate"> {
  const kinds = ["phishing", "scam", "spam"] as const;
  return kinds.reduce((best, k) => (spam.probabilities[k] > spam.probabilities[best] ? k : best));
}

/** Whether a message failed the checks of the domain it claims to be from: DMARC, or SPF without a passing DKIM signature. */
function failedSenderChecks(m: MessageDetail): boolean {
  const auth = m.authentication;
  return !!auth && (auth.dmarc === "fail" || (auth.spf === "fail" && auth.dkim !== "pass"));
}

/** Whether the spam filter doubted a message or sent it to Junk, and the reader has not since reported it not junk. */
function spamFlagged(m: MessageDetail): boolean {
  const action = m.spam_filter?.action;
  return (action === "junk" || action === "warning") && !hasFlag(m.flags, "$NotJunk");
}

/** The sender list's rule for an address: one for the address itself wins over one for its domain. */
function senderRuleFor(rules: SenderRule[] | undefined, address: string | undefined): SenderRule | undefined {
  if (!rules || !address) return undefined;
  const a = address.toLowerCase();
  return rules.find((r) => r.pattern === a) ?? rules.find((r) => r.pattern === a.slice(a.lastIndexOf("@")));
}

/** The spam filter's answers, most likely first, as "82% phishing, 7% scam, …". */
function spamScores(spam: SpamFilterResult): string {
  return (Object.entries(spam.probabilities) as [SpamVerdict, number][])
    .sort((a, b) => b[1] - a[1])
    .map(([v, p]) => `${Math.round(p * 100)}% ${v}`)
    .join(", ");
}

/** Why a message is in Junk, as far as flaremail can tell, in the order delivery decides. */
function junkReason(m: MessageDetail, rule: SenderRule | undefined): string {
  if (m.spam_filter?.action === "junk") return `The spam filter found that ${LOOKS_LIKE[likeliestThreat(m.spam_filter)]}.`;
  if (rule?.action === "block") return `You sent mail from ${rule.pattern} to Junk.`;
  const auth = m.authentication;
  if (auth?.dmarc === "fail") return "It failed the DMARC check of the domain it claims to be from, so it may be forged.";
  if ((auth?.spf === "fail" || auth?.spf === "softfail") && auth.dkim !== "pass") {
    return "Its sender could not be verified: it failed SPF and has no valid DKIM signature.";
  }
  return "It was moved here, or imported from another provider's spam folder.";
}

/**
 * Gmail's box above a message: in Junk, why it is there and a way out; elsewhere, the spam
 * filter's warning on a doubtful message, until its sender is allowed.
 */
function SafetyNotice({
  mailboxId,
  message: m,
  inJunk,
  onNotJunk,
  onJunk,
}: {
  mailboxId: string;
  message: MessageDetail;
  inJunk: boolean;
  onNotJunk: () => void;
  onJunk: () => void;
}) {
  const spam = m.spam_filter;
  // Outside Junk: a doubtful message, or one the filter sent to Junk that was moved out by hand.
  const warn = !inJunk && spam !== null && spamFlagged(m);
  const senders = useQuery({ ...sendersQuery(mailboxId), enabled: inJunk || warn });
  const rule = senderRuleFor(senders.data, m.from?.address);
  const qc = useQueryClient();
  const toast = useToast();
  const allow = useMutation({
    mutationFn: async (pattern: string) => {
      await api(`${mbPath(mailboxId)}/senders`, { method: "POST", body: { pattern, action: "allow" } });
      // Tells mail apps (RFC 5788), and the spam filter's examples, that it is good mail.
      await api(`${mbPath(mailboxId)}/messages/batch`, {
        method: "POST",
        body: { ids: [m.id], action: "flags", flags: { add: ["$NotJunk"] } },
      });
    },
    onSuccess: (_d, pattern) => {
      toast.info(`Mail from ${pattern} will skip Junk and the spam filter.`);
      void qc.invalidateQueries({ queryKey: sendersQuery(mailboxId).queryKey });
      void qc.invalidateQueries({ queryKey: messageQuery(mailboxId, m.id).queryKey });
    },
    onError: (err) => toast.error(err),
  });

  if (inJunk) {
    const byFilter = spam?.action === "junk";
    return (
      <Banner
        tone="neutral"
        lead="Why is this message in Junk?"
        text={junkReason(m, rule)}
        info={
          byFilter
            ? { label: `Spam filter: ${spamScores(spam)}. Open AI settings.`, to: "/$mailboxId/settings/ai" }
            : { label: "Sender lists decide whose mail always or never goes to Junk. Open sender lists.", to: "/$mailboxId/settings/filters" }
        }
        mailboxId={mailboxId}
      >
        <BannerButton onClick={onNotJunk}>Report not junk</BannerButton>
      </Banner>
    );
  }
  if (!warn || rule?.action === "allow") return null;
  const address = m.from?.address;
  return (
    <Banner
      tone="warn"
      lead="Be careful with this message."
      text={`The spam filter thinks ${LOOKS_LIKE[likeliestThreat(spam)]}. Avoid following its links, opening its attachments or replying with personal information unless you know the sender.`}
      info={{ label: `Spam filter: ${spamScores(spam)}. Open AI settings.`, to: "/$mailboxId/settings/ai" }}
      mailboxId={mailboxId}
    >
      <BannerButton onClick={onJunk}>Report spam</BannerButton>
      {address && (
        <BannerButton busy={allow.isPending} onClick={() => allow.mutate(address.toLowerCase())}>
          Looks safe
        </BannerButton>
      )}
    </Banner>
  );
}

const BANNER_TONES = {
  neutral: "bg-hover text-fg",
  warn: "bg-warn-soft text-fg",
};

/** A box above a message, as Gmail shows on spam: a bold lead-in, what it means, buttons, and an (i) that opens the settings behind it. */
function Banner({
  tone,
  lead,
  text,
  info,
  mailboxId,
  children,
}: {
  tone: keyof typeof BANNER_TONES;
  lead: string;
  text: string;
  info: { label: string; to: "/$mailboxId/settings/ai" | "/$mailboxId/settings/filters" };
  mailboxId: string;
  children: ReactNode;
}) {
  return (
    <div role="note" className={cx("mb-4 rounded-lg px-4 pt-3.5 pb-3 text-sm leading-relaxed sm:px-6 print:hidden", BANNER_TONES[tone])}>
      <p>
        <span className="font-semibold">{lead}</span> {text}
      </p>
      <div className="mt-3 flex items-center gap-2">
        {children}
        <IconButton
          round
          label={info.label}
          className="ml-auto text-fg"
          render={<Link to={info.to} params={{ mailboxId }} />}
        >
          <Info className="size-5" />
        </IconButton>
      </div>
    </div>
  );
}

function BannerButton({ busy, onClick, children }: { busy?: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <PlainButton
      onClick={onClick}
      disabled={busy}
      className="inline-flex h-9 items-center rounded border border-fg/70 px-4 text-sm font-medium transition-[background-color,scale] duration-150 ease-smooth hover:bg-fg/5 active:scale-[0.97] disabled:opacity-60"
    >
      {children}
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
  onNotJunk,
  onJunk,
}: {
  mailboxId: string;
  message: MessageDetail;
  folder: Folder | undefined;
  thread: MessageSummary[];
  folders: Folder[];
  /** Report not junk on the Junk notice. */
  onNotJunk: () => void;
  /** Report spam on the spam filter's warning. */
  onJunk: () => void;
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
          {folder && <Link to="/$mailboxId/$folder" params={{ mailboxId, folder: folderSlug(folder) }} className="ml-2 inline-block rounded bg-subtle px-1.5 py-0.5 align-middle text-xs text-muted hover:bg-hover">{folderLabel(folder)}</Link>}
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
      <SafetyNotice mailboxId={mailboxId} message={m} inJunk={folder?.role === "junk"} onNotJunk={onNotJunk} onJunk={onJunk} />
      <ConversationSummary key={m.thread_id} mailboxId={mailboxId} message={m} folder={folder} thread={thread} folders={folders} />
      {rows(earlier)}
      <MessageCard mailboxId={mailboxId} message={m} folders={folders} expanded />
      {rows(later)}
    </>
  );
}

/** A message this long, in characters of text, is worth a summary on its own. */
const LONG_MESSAGE = 3000;

/** About how much text a message has, without its HTML's markup and styles. */
function textLength(text: string | null, html: string | null): number {
  if (text) return text.length;
  return html ? htmlTextLength(html) : 0;
}

/**
 * Summarize, above a conversation of three or more messages or a long one, when the mailbox
 * has summaries on: a summary made since the conversation last changed shows at once, and
 * otherwise a click asks for one. Not for Junk, Trash, Drafts or doubtful mail.
 */
function ConversationSummary({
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
  const ai = useQuery(aiSettingsQuery(mailboxId));
  const [hidden, setHidden] = useState(false);
  const role = folder?.role;
  const summaries = ai.data?.summaries === true;
  // Measured once a message, not on every render, and only where summaries are on.
  const length = useMemo(() => (summaries ? textLength(m.text, m.html) : 0), [summaries, m.text, m.html]);
  // What a summary reads: the conversation outside Junk, Trash and Drafts.
  const counted = thread.filter((t) => {
    const r = folders.find((f) => f.id === t.folder_id)?.role;
    return r !== "junk" && r !== "trash" && r !== "drafts";
  }).length;
  const offered =
    summaries &&
    role !== "junk" &&
    role !== "trash" &&
    role !== "drafts" &&
    !spamFlagged(m) &&
    (counted >= 3 || length >= LONG_MESSAGE);
  const kept = useQuery({ ...threadSummaryQuery(mailboxId, m.thread_id), enabled: offered });
  const qc = useQueryClient();
  const toast = useToast();
  const make = useMutation({
    mutationFn: () => summarizeThread(mailboxId, m.thread_id),
    onSuccess: (summary) => {
      qc.setQueryData(threadSummaryQuery(mailboxId, m.thread_id).queryKey, summary);
      setHidden(false);
    },
    onError: (err) => toast.error(err),
  });

  const fade = useArrival(offered && Boolean(kept.data) && !hidden);
  if (!offered || kept.isPending) return null;
  const summary = kept.data;
  if (summary && !hidden) {
    const n = summary.message_ids.length;
    return (
      <section aria-label="Summary" className={cx("mb-4 rounded-xl border border-line bg-subtle px-4 pt-2.5 pb-3 sm:ml-13 print:hidden", fade && "animate-fade-in")}>
        <div className="flex items-center gap-2">
          <Sparkles className="size-4 text-accent" />
          <h2 className="text-sm font-medium">Summary</h2>
          <IconButton round label="Hide summary" className="ml-auto" onClick={() => setHidden(true)}>
            <X className="size-4" />
          </IconButton>
        </div>
        <ul className="mt-1 list-disc space-y-1 pl-5 text-sm leading-relaxed">
          {summary.bullets.map((b, i) => (
            <li key={i}>{b}</li>
          ))}
        </ul>
        <p className="mt-2 text-xs text-muted">
          Written by AI from {n === 1 ? "this message" : `${n} messages`}. It can be wrong, so check the messages before you act on it.
        </p>
      </section>
    );
  }
  return (
    <div className="mb-4 sm:ml-13 print:hidden">
      <PlainButton
        onClick={() => (summary ? setHidden(false) : make.mutate())}
        disabled={make.isPending}
        className="inline-flex h-8 items-center gap-2 rounded-full border border-line-strong px-3 text-sm font-medium transition-[background-color,scale] duration-150 ease-smooth hover:bg-subtle active:scale-[0.97] disabled:opacity-70"
      >
        {make.isPending ? <Spinner className="text-accent" /> : <Sparkles className="size-4 text-accent" />}
        {make.isPending ? "Summarizing…" : summary ? "Show summary" : counted > 1 ? "Summarize this conversation" : "Summarize this message"}
      </PlainButton>
    </div>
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
  const fade = useArrival();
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
      className={cx(
        "flex w-full items-center gap-4 border-b border-line py-4 text-left transition-colors duration-150 ease-smooth hover:bg-subtle [&:has(+[data-fold])]:border-b-transparent",
        fade && "animate-fade-in",
      )}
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
  const option = unsubscribeOption(m.unsubscribe);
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
  const base = `${mbPath(mailboxId)}/messages/${m.id}`;
  const sender = m.from?.address ?? "";
  const authFailed = failedSenderChecks(m);
  const role = folders.find((f) => f.id === m.folder_id)?.role;
  const inJunk = role === "junk";
  const suspect = spamFlagged(m);
  const images = useMessageImages(mailboxId, sender, inJunk, suspect, authFailed);
  const { spamHold, heldBack } = images;
  const cidUrl = useMemo(() => cidResolver(base, m.attachments), [base, m.attachments]);
  // Inline images the HTML already shows are not listed again as attachments.
  const listed = m.attachments.filter((a) => !(a.content_id && m.html?.includes(`cid:${a.content_id}`)));

  return (
    <article className="min-w-0">
      <MessageHeader mailboxId={mailboxId} message={m} folders={folders} inJunk={inJunk} onCollapse={onCollapse} />
      <div className="min-w-0 pb-4 sm:ml-13">
        {authFailed && <FailedChecksWarning message={m} />}
        {m.details && showsDetails(role) && !suspect && <KeyDetailsCard mailboxId={mailboxId} message={m} details={m.details} />}
        {m.html ? (
          <HtmlBody
            html={m.html}
            cacheKey={`${mailboxId}/${m.id}`}
            allowRemote={images.imagesOn}
            remotePath={`${mbPath(mailboxId)}/remote`}
            noImages={spamHold !== null}
            cidUrl={cidUrl}
            attachmentsPath={`${base}/attachments/`}
            // Preparing the body counts the images it hides; with them shown, there are none.
            banner={(blocked) =>
              blocked > 0 && (
                <RemoteImagesBanner
                  reason={heldBack ?? "setting"}
                  onShow={spamHold ? undefined : images.showNow}
                  showing={images.showing}
                  onAlways={
                    heldBack || !sender
                      ? undefined
                      : () => {
                          trustedImageSenders.add(sender);
                          images.showNow();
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
        {listed.length > 0 && <Attachments base={base} attachments={listed} previews={!spamHold} />}
      </div>
    </article>
  );
}

/**
 * Whether a message's images show, and showing them on request. `sender` is the sender's address,
 * or "" when there is none; `suspect` and `authFailed` are `spamFlagged` and `failedSenderChecks`.
 */
function useMessageImages(mailboxId: string, sender: string, inJunk: boolean, suspect: boolean, authFailed: boolean) {
  const senders = useQuery({ ...sendersQuery(mailboxId), enabled: suspect && !inJunk });
  const allowed = senderRuleFor(senders.data, sender)?.action === "allow";
  // Spam shows no images at all, not even on request, until Report not junk or Looks safe
  // allows its sender: neither remote ones, nor ones in the message, nor attachment previews.
  const spamHold = inJunk ? "junk" : suspect && !allowed ? "flagged" : null;
  // Mail that may not be from who it says never loads images by itself, but can on request.
  const heldBack = spamHold ?? (authFailed ? "unverified" : null);
  const [showImages, setShowImages] = useState(
    () => !heldBack && (showImagesByDefault() || (sender !== "" && trustedImageSenders.has(sender))),
  );
  // A flagged message whose sender was just marked safe shows its images at once.
  const imagesOn = !spamHold && (showImages || (suspect && allowed));
  // Showing images prepares the body again; the one without them stays until that is done.
  const [showing, startShowing] = useTransition();
  const showNow = () => startShowing(() => setShowImages(true));
  return { spamHold, heldBack, imagesOn, showing, showNow } as const;
}

/** The top of a message in the reader: who sent it, to whom and when, with Star, Reply and Collapse. */
function MessageHeader({
  mailboxId,
  message: m,
  folders,
  inJunk,
  onCollapse,
}: {
  mailboxId: string;
  message: MessageDetail;
  folders: Folder[];
  inJunk: boolean;
  onCollapse?: () => void;
}) {
  const navigate = useNavigate();
  const actions = useMessageActions(mailboxId, folders);
  const flagged = hasFlag(m.flags, "\\Flagged");
  const recipients = useRecipients(mailboxId, [...m.to, ...m.cc]);
  return (
    <header className="flex flex-wrap items-start gap-x-4 gap-y-1 pt-4 pb-2">
      {inJunk ? (
        <span aria-hidden className="flex size-9 shrink-0 items-center justify-center rounded-full bg-muted text-surface">
          <ShieldAlert className="size-5" />
        </span>
      ) : (
        <Avatar name={displayName(m.from)} />
      )}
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
        <IconButton round label="Reply to sender" onClick={() => void navigate({ to: "/$mailboxId/compose", params: { mailboxId }, search: { reply: m.id } })}><Reply className="size-5" /></IconButton>
        {onCollapse && <IconButton round label="Collapse message" onClick={onCollapse}><ChevronUp className="size-5" /></IconButton>}
      </div>
    </header>
  );
}

/** The warning on a message that failed sender checks: it may not be from who it says. */
function FailedChecksWarning({ message: m }: { message: MessageDetail }) {
  const auth = m.authentication;
  return (
    <div className="mb-3 flex items-start gap-2 rounded-md border border-danger/30 bg-danger-soft px-3 py-2 text-sm text-danger">
      <AlertTriangle className="mt-0.5 size-4 shrink-0" />
      <span>
        This message failed sender checks (SPF {auth?.spf ?? "none"}, DMARC {auth?.dmarc ?? "none"}). It may not be from{" "}
        {m.from?.address ?? "the sender it shows"}.
      </span>
    </div>
  );
}

const PREVIEWABLE = new Set(["image/png", "image/jpeg", "image/gif", "image/webp", "image/avif"]);

/** A message's attachments, with a preview of each picture unless `previews` is false, as for spam. */
function Attachments({ base, attachments, previews = true }: { base: string; attachments: AttachmentInfo[]; previews?: boolean }) {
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
              src={previews && PREVIEWABLE.has(a.content_type.toLowerCase()) ? `${base}/attachments/${a.index}?inline=1` : undefined}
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

/**
 * Not junk: allows the message's sender, so their mail skips Junk and the spam filter from
 * now on, then runs `move`, which takes the message back to the Inbox.
 */
function useNotJunk(mailboxId: string, message: MessageDetail): (move: () => void) => void {
  const toast = useToast();
  const qc = useQueryClient();
  const allow = useMutation({
    mutationFn: (pattern: string) => api(`${mbPath(mailboxId)}/senders`, { method: "POST", body: { pattern, action: "allow" } }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: sendersQuery(mailboxId).queryKey }),
    onError: (err) => toast.error(err),
  });
  return (move) => {
    const address = message.from?.address;
    if (address) allow.mutate(address);
    move();
    toast.info(`Moved to Inbox. Mail from ${address ?? "this sender"} will skip Junk.`);
  };
}

function NotJunkButton({ mailboxId, message, onDone }: { mailboxId: string; message: MessageDetail; onDone: () => void }) {
  const notJunk = useNotJunk(mailboxId, message);
  return (
    <Tip label="Move to Inbox, and keep this sender's mail out of Junk">
      <PlainButton
        onClick={() => notJunk(onDone)}
        className="inline-flex h-8 items-center rounded-full px-3 text-sm font-medium text-muted transition-[color,background-color,scale] duration-150 ease-smooth hover:bg-hover hover:text-fg active:scale-[0.97]"
      >
        Not junk
      </PlainButton>
    </Tip>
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
      <MenuLinkItem render={<Link to="/$mailboxId/settings/filters" params={{ mailboxId }} />} className="text-muted">
        Manage sender lists…
      </MenuLinkItem>
    </Menu>
  );
}
