// The compose window's title bar.

import { Maximize2, Minimize2, Minus, X } from "../icons";
import { Dialog } from "@base-ui/react/dialog";
import { IconButton, PlainButton } from "../ui";

export type DraftStatus = "idle" | "saving" | "saved" | "error";

const DRAFT_STATUS: Record<DraftStatus, string> = { idle: "", saving: "Saving draft…", saved: "Draft saved", error: "Draft not saved" };

export type WindowMode = "dock" | "expanded" | "min";

/** The window's title bar: its title, whether the draft is saved, and minimize, expand and close. Minimized, the title restores it. */
export function ComposeHeader({
  title,
  subject,
  draftStatus,
  mode,
  setMode,
  sending,
  onClose,
}: {
  title: string;
  subject: string;
  draftStatus: DraftStatus;
  mode: WindowMode;
  setMode: (mode: WindowMode) => void;
  sending: boolean;
  onClose: () => void;
}) {
  const expanded = mode === "expanded";
  return (
    <div data-compose-header className="flex h-10 shrink-0 items-center gap-0.5 bg-subtle px-3">
      <Dialog.Title render={<h1 />} className="min-w-0 flex-1 truncate pl-1 font-semibold">
        {mode === "min" ? <PlainButton className="w-full truncate text-left" onClick={() => setMode("dock")}>{subject || title}</PlainButton> : title}
      </Dialog.Title>
      <span className="text-xs text-muted" aria-live="polite">
        {DRAFT_STATUS[draftStatus]}
      </span>
      <IconButton label={mode === "min" ? "Restore" : "Minimize"} onClick={() => setMode(mode === "min" ? "dock" : "min")}><Minus className="size-4" /></IconButton>
      <IconButton label={expanded ? "Dock" : "Expand"} onClick={() => setMode(expanded ? "dock" : "expanded")}>{expanded ? <Minimize2 className="size-4" /> : <Maximize2 className="size-4" />}</IconButton>
      <IconButton label="Close" disabled={sending} onClick={onClose}>
        <X className="size-4" />
      </IconButton>
    </div>
  );
}
