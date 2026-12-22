// The reading pane: the list and the open message side by side, or one above the other.

import { useRef, type KeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { Mail, SplitHorizontal, SplitVertical, CaretDown } from "../icons";
import { lastSplit, paneSize, readingPane, setReadingPane, type ReadingPane } from "../../lib/display";
import { Toggle } from "@base-ui/react/toggle";
import { cx, IconButton, Menu, MenuRadioGroup, MenuRadioItem, MenuTrigger } from "../ui";

/**
 * Gmail's split: the list and the open message side by side, or one above the other,
 * with a divider to drag (or move with the arrow keys) between them.
 */
export function SplitView({ direction, list, reader }: { direction: Exclude<ReadingPane, "none">; list: ReactNode; reader: ReactNode }) {
  const size = paneSize.use()[direction];
  const box = useRef<HTMLDivElement>(null);
  const vertical = direction === "vertical";
  const resize = (percent: number) => {
    const next = Math.round(Math.min(80, Math.max(20, percent)));
    if (next !== paneSize.get()[direction]) paneSize.set({ ...paneSize.get(), [direction]: next });
  };
  const drag = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || !box.current) return;
    e.preventDefault();
    const rect = box.current.getBoundingClientRect();
    const handle = e.currentTarget;
    handle.setPointerCapture(e.pointerId);
    const move = (ev: PointerEvent) =>
      resize(vertical ? ((ev.clientX - rect.left) / rect.width) * 100 : ((ev.clientY - rect.top) / rect.height) * 100);
    const stop = () => {
      handle.removeEventListener("pointermove", move);
      handle.removeEventListener("pointerup", stop);
      handle.removeEventListener("pointercancel", stop);
    };
    handle.addEventListener("pointermove", move);
    handle.addEventListener("pointerup", stop);
    handle.addEventListener("pointercancel", stop);
  };
  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const step = { ArrowLeft: -2, ArrowUp: -2, ArrowRight: 2, ArrowDown: 2 }[e.key];
    if (step === undefined || (vertical ? e.key.startsWith("ArrowU") || e.key.startsWith("ArrowD") : e.key.startsWith("ArrowL") || e.key.startsWith("ArrowR"))) return;
    e.preventDefault();
    resize(size + step);
  };
  return (
    <div className="flex min-w-0 flex-1 flex-col">
      <div ref={box} className={cx("flex min-h-0 flex-1 overflow-hidden rounded-2xl bg-surface", vertical ? "flex-row" : "flex-col")}>
        <section className="@container flex min-h-0 min-w-0 shrink-0 flex-col" style={vertical ? { width: `${size}%` } : { height: `${size}%` }}>
          {list}
        </section>
        <div
          role="separator"
          aria-label="Resize the reading pane"
          aria-orientation={vertical ? "vertical" : "horizontal"}
          aria-valuenow={size}
          aria-valuemin={20}
          aria-valuemax={80}
          tabIndex={0}
          onPointerDown={drag}
          onKeyDown={onKey}
          className={cx(
            "relative z-10 shrink-0 touch-none bg-line outline-none transition-colors duration-150 ease-smooth hover:bg-accent focus-visible:bg-accent",
            vertical ? "w-px cursor-col-resize" : "h-px cursor-row-resize",
          )}
        >
          {/* A wider grip than the line itself. */}
          <span aria-hidden className={cx("absolute", vertical ? "inset-y-0 -right-1.5 -left-1.5" : "inset-x-0 -top-1.5 -bottom-1.5")} />
        </div>
        <section className="pane-solid flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">{reader}</section>
      </div>
    </div>
  );
}

/** The reading pane before a message is opened. */
export function NothingOpen() {
  return (
    <div className="flex flex-1 animate-fade-in flex-col items-center justify-center gap-3 p-6 text-center text-muted">
      <Mail className="size-16 text-faint" />
      <p className="text-sm">No message selected</p>
    </div>
  );
}

/** Gmail's reading pane control: the button turns the split on and off; the arrow picks which split. */
export function SplitControl() {
  const pane = readingPane.use();
  const last = lastSplit.use();
  const shown = pane === "none" ? last : pane;
  const Icon = shown === "horizontal" ? SplitHorizontal : SplitVertical;
  return (
    <div className="ml-1 flex items-center">
      <IconButton
        round
        label="Toggle split pane mode"
        tooltip={pane === "none" ? "Show the reading pane" : "Hide the reading pane"}
        render={<Toggle pressed={pane !== "none"} onPressedChange={(on) => setReadingPane(on ? last : "none")} />}
      >
        <Icon className="size-5" />
      </IconButton>
      <Menu
        align="end"
        trigger={
          <IconButton label="Split pane mode" className="-ml-1 w-5" render={<MenuTrigger />}>
            <CaretDown className="size-5" />
          </IconButton>
        }
      >
        <MenuRadioGroup value={pane} onValueChange={(v) => setReadingPane(v as ReadingPane)}>
          <MenuRadioItem value="none">No split</MenuRadioItem>
          <MenuRadioItem value="vertical">Vertical split</MenuRadioItem>
          <MenuRadioItem value="horizontal">Horizontal split</MenuRadioItem>
        </MenuRadioGroup>
      </Menu>
    </div>
  );
}
