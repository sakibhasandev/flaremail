// What a list shows when it is empty, the bar that empties Trash and Junk, and what is under every list.

import { useContext } from "react";
import { useMutation, useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { Archive, Folder as FolderIcon, Inbox, FileText, Send, Search, ShieldAlert, Star, Trash2 } from "../icons";
import type { EmptyFolderResult, Folder, FolderRole } from "@flaremail/api";
import { api } from "../../lib/api";
import { keys, mbPath, meQuery } from "../../lib/queries";
import { folderLabel, formatUsage } from "../../lib/format";
import { LiveStatusContext } from "../../lib/live";
import { cx, EmptyState, PlainButton, Spinner, Tip, useConfirm, useToast } from "../ui";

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

export function FolderEmpty({ role, tab }: { role: FolderRole | "search" | "starred" | null; tab?: { name: string; isTab: boolean } }) {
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
export function EmptyFolderBar({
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
export function ListFooter({ mailboxId, folders }: { mailboxId: string; folders: Folder[] }) {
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
