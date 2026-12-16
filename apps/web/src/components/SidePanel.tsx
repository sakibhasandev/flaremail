// A panel at the right of the page, as Gmail's side panels: quick settings, and Ask your inbox.
// On wide screens it opens beside the page's content, which narrows to make room, so the page
// stays in use; on small screens it slides over the page instead.

import { useEffect, useRef, type ReactNode } from "react";
import { X } from "./icons";
import { cx, IconButton } from "./ui";
import { usePresence } from "../lib/motion";

const WIDTHS = {
  sm: { wide: "w-[22rem]", narrow: "w-[min(22rem,100vw)]" },
  md: { wide: "w-[25rem]", narrow: "w-[min(25rem,100vw)]" },
};

export function SidePanel({
  id,
  labelledBy,
  open,
  wide,
  size = "sm",
  onClose,
  children,
}: {
  id: string;
  /** The ID of the panel's title. */
  labelledBy: string;
  open: boolean;
  wide: boolean;
  size?: keyof typeof WIDTHS;
  /** Closes the panel, from Escape or a click beside it on small screens. */
  onClose: () => void;
  children: ReactNode;
}) {
  const panel = useRef<HTMLElement>(null);
  // Kept on the page while it slides away.
  const presence = usePresence(open);
  useEffect(() => {
    if (!open) return;
    // Unless something in it, such as a text box, took focus as it opened.
    if (!panel.current?.contains(document.activeElement)) panel.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented && panel.current?.contains(document.activeElement)) onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);
  if (!presence.mounted) return null;
  const { leaving } = presence;
  const width = WIDTHS[size];
  const body = (
    <aside
      id={id}
      ref={panel}
      tabIndex={-1}
      aria-labelledby={labelledBy}
      inert={leaving}
      onAnimationEnd={presence.onAnimationEnd}
      className={cx(
        "flex min-h-0 flex-col bg-surface text-fg outline-none",
        wide
          ? cx(
              "ml-3 shrink-0 overflow-hidden rounded-2xl",
              width.wide,
              leaving ? "animate-[panel-close_200ms_var(--ease-smooth)_forwards]" : "animate-[panel-open_280ms_var(--ease-smooth)_backwards]",
            )
          : cx(
              "fixed inset-y-0 right-0 z-40 shadow-xl",
              width.narrow,
              leaving ? "animate-[leave-to-edge_220ms_var(--ease-drawer)_forwards]" : "animate-[enter-from-edge_300ms_var(--ease-drawer)_backwards]",
            ),
      )}
    >
      {/* Its own width, so the panel's content does not squeeze while the panel opens. */}
      <div className={cx("flex min-h-0 flex-1 flex-col", wide && width.wide)}>{children}</div>
    </aside>
  );
  if (wide) return body;
  return (
    <>
      <div
        className={cx(
          "fixed inset-0 z-40 bg-black/30",
          leaving ? "animate-[fade-out_220ms_var(--ease-smooth)_forwards]" : "animate-fade-in",
        )}
        onClick={onClose}
        aria-hidden
      />
      {body}
    </>
  );
}

/** A side panel's title row, with its own buttons before the one that closes it. */
export function SidePanelHeader({
  id,
  title,
  actions,
  onClose,
}: {
  id: string;
  title: ReactNode;
  actions?: ReactNode;
  onClose: () => void;
}) {
  return (
    <div className="flex items-center gap-1 py-3 pr-3 pl-5">
      <h2 id={id} className="mr-auto flex min-w-0 items-center gap-2 text-base font-medium">
        {title}
      </h2>
      {actions}
      <IconButton label="Close" round onClick={onClose}>
        <X className="size-4" />
      </IconButton>
    </div>
  );
}
