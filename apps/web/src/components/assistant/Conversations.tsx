// The person's earlier conversations.

import { useState } from "react";
import { useMutation, useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import type { AssistantConversationDetail } from "@flaremail/api";
import { History, Trash2 } from "../icons";
import { Button, cx, IconButton, PlainButton, Spinner, useConfirm, useToast } from "../ui";
import { api } from "../../lib/api";
import { relativeTime } from "../../lib/format";
import { assistantConversationQuery, assistantConversationsQuery, keys, mbPath } from "../../lib/queries";

export function Conversations({
  mailboxId,
  current,
  onOpen,
  onGone,
}: {
  mailboxId: string;
  current: string;
  onOpen: (detail: AssistantConversationDetail) => void;
  /** A conversation was deleted, or all of them when `id` is undefined. */
  onGone: (id?: string) => void;
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const confirm = useConfirm();
  const { data: conversations } = useSuspenseQuery(assistantConversationsQuery(mailboxId));
  const [opening, setOpening] = useState<string | null>(null);
  const refresh = () => void qc.invalidateQueries({ queryKey: keys.assistant(mailboxId) });
  const remove = useMutation({
    mutationFn: (id?: string) =>
      api<void>(`${mbPath(mailboxId)}/assistant/conversations${id ? `/${encodeURIComponent(id)}` : ""}`, { method: "DELETE" }),
    onSuccess: (_, id) => {
      onGone(id);
      refresh();
    },
    onError: (err) => toast.error(err),
  });
  const openOne = async (id: string) => {
    setOpening(id);
    try {
      onOpen(await qc.fetchQuery(assistantConversationQuery(mailboxId, id)));
    } catch (err) {
      toast.error(err);
      refresh();
    } finally {
      setOpening(null);
    }
  };
  if (!conversations.length) {
    return (
      <div className="flex flex-col items-center gap-2 px-6 pt-10 text-center text-sm text-muted">
        <History className="size-8" aria-hidden />
        <p>No conversations yet. They are kept for 30 days.</p>
      </div>
    );
  }
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <ul className="scroll-pane min-h-0 flex-1 px-2">
        {conversations.map((c) => (
          <li key={c.id} className="group flex items-center rounded-lg transition-colors hover:bg-hover">
            <PlainButton
              onClick={() => void openOne(c.id)}
              disabled={opening !== null}
              className="flex min-w-0 flex-1 items-center gap-2 py-2 pr-1 pl-3 text-left"
            >
              <span className="min-w-0 flex-1">
                <span className={cx("block truncate text-sm", c.id === current ? "font-medium text-accent" : "text-fg")}>{c.title}</span>
                <span className="block text-xs text-muted">{relativeTime(c.updated_at)}</span>
              </span>
              {opening === c.id && <Spinner />}
            </PlainButton>
            <IconButton
              label="Delete"
              round
              onClick={() => remove.mutate(c.id)}
              disabled={remove.isPending}
              className="mr-1 opacity-0 group-focus-within:opacity-100 group-hover:opacity-100 focus-visible:opacity-100 max-md:opacity-100"
            >
              <Trash2 className="size-4" />
            </IconButton>
          </li>
        ))}
      </ul>
      <div className="flex shrink-0 items-center justify-between gap-2 border-t border-line px-4 py-3">
        <p className="text-xs text-muted">Kept for 30 days.</p>
        <Button
          size="sm"
          variant="ghost"
          busy={remove.isPending && remove.variables === undefined}
          onClick={async () => {
            const ok = await confirm({
              title: "Delete all your conversations?",
              description: "Your questions and answers in this mailbox are deleted. The mail they found is not.",
              confirmLabel: "Delete all",
              danger: true,
            });
            if (ok) remove.mutate(undefined);
          }}
        >
          Delete all
        </Button>
      </div>
    </div>
  );
}
