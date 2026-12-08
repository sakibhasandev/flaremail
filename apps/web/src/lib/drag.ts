// Dragging messages onto a folder in the sidebar, or an inbox tab, to move them, as
// in Gmail. The list and the sidebar are separate routes, so the messages being
// dragged are kept here for the targets to check while the pointer passes over them.

import { useState, type DragEvent } from "react";
import type { Folder } from "@flaremail/api";

/** Marks a drag as flaremail's own messages, so other things dropped on the sidebar are ignored. */
export const MESSAGE_DRAG_TYPE = "application/x-flaremail-messages";

export interface MessageDrag {
  mailboxId: string;
  /** What the chip under the pointer says, such as "Move 3 messages". */
  label: string;
  /**
   * The messages, once dropped. In Starred they are looked up then, as moving a row there
   * moves only its conversation's messages in the row's folder. Null when that fails.
   */
  ids: () => Promise<string[] | null>;
  /** Where they come from; unknown when they span folders, as in Starred or search. */
  from?: Folder;
}

let current: MessageDrag | null = null;

export function startMessageDrag(e: DragEvent, drag: MessageDrag) {
  current = drag;
  e.dataTransfer.effectAllowed = "move";
  e.dataTransfer.setData(MESSAGE_DRAG_TYPE, drag.label);
  // Gmail's chip under the pointer, in place of a picture of the row.
  const chip = document.createElement("div");
  chip.className = "fixed -top-96 left-0 rounded-lg bg-accent px-3.5 py-2 text-sm font-medium text-accent-fg shadow-lg";
  chip.textContent = drag.label;
  document.body.append(chip);
  e.dataTransfer.setDragImage(chip, -12, -12);
  setTimeout(() => chip.remove());
}

export function endMessageDrag() {
  current = null;
}

/** The messages being dragged, when the drag is flaremail's and in this mailbox. */
export function messageDrag(e: DragEvent, mailboxId: string): MessageDrag | null {
  if (!current || current.mailboxId !== mailboxId || !e.dataTransfer.types.includes(MESSAGE_DRAG_TYPE)) return null;
  return current;
}

/**
 * Props that make elements take dropped messages. `data-drop` is set on the one
 * under the pointer, for its highlight.
 */
export function useDropTargets(mailboxId: string) {
  const [over, setOver] = useState<string | null>(null);
  return (key: string, accepts: (drag: MessageDrag) => boolean, onDrop: (drag: MessageDrag) => void) => ({
    "data-drop": over === key ? "" : undefined,
    onDragOver: (e: DragEvent) => {
      const drag = messageDrag(e, mailboxId);
      if (!drag || !accepts(drag)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = "move";
      if (over !== key) setOver(key);
    },
    onDragLeave: (e: DragEvent) => {
      if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setOver((k) => (k === key ? null : k));
    },
    onDrop: (e: DragEvent) => {
      const drag = messageDrag(e, mailboxId);
      setOver(null);
      if (!drag || !accepts(drag)) return;
      e.preventDefault();
      endMessageDrag();
      onDrop(drag);
    },
  });
}
