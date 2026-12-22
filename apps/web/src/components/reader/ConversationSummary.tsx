// The summary of a conversation, made when someone asks for it.

import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Sparkles, X } from "../icons";
import type { Folder, MessageDetail, MessageSummary } from "@flaremail/api";
import { aiSettingsQuery, summarizeThread, threadSummaryQuery } from "../../lib/queries";
import { useArrival } from "../../lib/motion";
import { htmlTextLength } from "../../lib/richtext";
import { cx, IconButton, PlainButton, Spinner, useToast } from "../ui";
import { spamFlagged } from "./safety";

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
export function ConversationSummary({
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
