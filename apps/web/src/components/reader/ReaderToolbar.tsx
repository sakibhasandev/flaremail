// The bar over the open message.

import type { ReactNode } from "react";
import { Archive, ArrowLeft, Mail, ShieldAlert, Trash2 } from "../icons";
import type { Folder, MessageDetail } from "@flaremail/api";
import type { MessageActions } from "../../lib/actions";
import { MoveMenu } from "../MoveMenu";
import { IconButton, PlainButton, Separator, Tip } from "../ui";
import { MoreMenu } from "./MessageCard";
import { useNotJunk } from "./useNotJunk";

/** Above the open message: back to the list, and what to do with the conversation. `children` go at the end. */
export function ReaderToolbar({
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
      <MoreMenu mailboxId={mailboxId} message={m} folders={folders} />
      {children}
    </div>
  );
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
