// Answering the open message: the buttons, and the replies the writing model suggests.

import { useQuery, useSuspenseQuery } from "@tanstack/react-query";
import { Forward, Reply, ReplyAll } from "../icons";
import type { Folder, FolderRole, MessageDetail, MessageSummary } from "@flaremail/api";
import { aiSettingsQuery, meQuery, suggestedRepliesQuery } from "../../lib/queries";
import { suggestedReplies as suggestedRepliesPref } from "../../lib/display";
import { hasFlag } from "../../lib/format";
import { useArrival } from "../../lib/motion";
import { cx, PlainButton } from "../ui";
import { failedSenderChecks, spamFlagged } from "./safety";

export type ComposeMode = "reply" | "all" | "forward";

/** Under the open message: replies the writing model suggests, then Reply, Reply all when it went to others too, and Forward. */
export function ReplyBar({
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
export function useSuggestReplies(mailboxId: string, m: MessageDetail, folder: Folder | undefined, thread: MessageSummary[] | undefined): boolean {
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
