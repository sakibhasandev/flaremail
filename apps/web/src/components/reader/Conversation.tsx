// A conversation's messages, oldest first, with those already read folded.

import { useEffect, useState, type ReactNode } from "react";
import { Link } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { ChevronsDownUp, ExternalLink, Printer } from "../icons";
import type { Folder, MessageDetail, MessageSummary } from "@flaremail/api";
import { messageQuery } from "../../lib/queries";
import { displayName, hasFlag, listDate, folderLabel, folderSlug } from "../../lib/format";
import { Marked } from "../../lib/highlight";
import { useArrival } from "../../lib/motion";
import { Avatar, cx, IconButton, PlainButton, Tip } from "../ui";
import { ConversationSummary } from "./ConversationSummary";
import { MessageCard } from "./MessageCard";
import { SafetyNotice } from "./SafetyNotice";

/** The fewest messages in a row worth folding into a count. */
const FOLD_AT = 3;

/**
 * The open message among the rest of its conversation, as Gmail shows a long one:
 * the first, the newest and the open message stay in view, and a run of others
 * between them folds into a circled count until it is clicked. It opens folded
 * every time, and Collapse all folds it again.
 */
export function Conversation({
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
      <Avatar name={displayName(summary.from)} picture={summary.from_picture} />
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
