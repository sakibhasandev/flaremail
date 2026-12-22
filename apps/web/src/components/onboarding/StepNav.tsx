// The wizard's steps in the sidebar, and the buttons under each page.

import type { ReactNode } from "react";
import { AlertTriangle, ArrowLeft, Check } from "../icons";
import { Button, cx } from "../ui";

/** How a step shows in the list: the one open, done, visited but now incomplete, the next to do, or not reached. */
export type Mark = "current" | "done" | "attention" | "next" | "locked";

/** One step in the sidebar: a numbered circle on a line joining the steps, its name, and what was chosen there. */
export function StepLink({
  title,
  number,
  mark,
  detail,
  last,
  onClick,
}: {
  title: string;
  number: number;
  mark: Mark;
  detail: string | null | undefined;
  last: boolean;
  onClick: () => void;
}) {
  const current = mark === "current";
  const sub = mark === "attention" ? "Needs a look" : mark === "done" ? detail : null;
  return (
    <li className="relative">
      {!last && (
        <span
          aria-hidden
          className={cx(
            "absolute top-9 left-[23.5px] h-[calc(100%-30px)] w-px transition-colors duration-300 ease-smooth",
            mark === "done" ? "bg-accent" : "bg-line-strong/60",
          )}
        />
      )}
      <button
        type="button"
        disabled={mark === "locked"}
        onClick={onClick}
        aria-current={current ? "step" : undefined}
        className={cx(
          "relative flex w-full items-start gap-3 rounded-2xl px-3 py-2 text-left text-sm transition-colors duration-200 ease-smooth",
          current ? "bg-selected" : mark === "locked" ? "cursor-default" : "hover:bg-hover",
        )}
      >
        <StepCircle mark={mark} number={number} />
        <span className="flex min-w-0 flex-1 flex-col pt-0.5">
          <span className={cx("leading-5", current && "font-medium", mark === "locked" && "text-faint")}>{title}</span>
          {sub && <span className={cx("animate-drop-in truncate text-xs leading-4", mark === "attention" ? "text-warn" : "text-muted")}>{sub}</span>}
        </span>
      </button>
    </li>
  );
}

/** The circle's colours for each mark. */
const CIRCLE_CLASSES: Record<Mark, string> = {
  done: "bg-accent text-accent-fg",
  current: "border-2 border-accent bg-bg text-accent",
  attention: "border border-warn bg-bg text-warn",
  next: "border border-line-strong bg-bg",
  locked: "border border-line-strong/60 bg-bg text-faint",
};

/** A step's circle in the sidebar: a check once done, a warning when it needs a look, otherwise its number. */
function StepCircle({ mark, number }: { mark: Mark; number: number }) {
  return (
    <span
      className={cx(
        "grid size-6 shrink-0 place-items-center rounded-full text-xs font-medium transition-[color,background-color,border-color] duration-200 ease-smooth",
        CIRCLE_CLASSES[mark],
      )}
    >
      {mark === "done" ? (
        <Check className="size-3.5 animate-pop-in" aria-label="Done" />
      ) : mark === "attention" ? (
        <AlertTriangle className="size-3.5 animate-pop-in" aria-label="Needs a look" />
      ) : (
        number
      )}
    </span>
  );
}

/** Back and the step's main button, kept in view at the bottom of the pane while a long step scrolls. */
export function StepFooter({ onBack, backDisabled, children }: { onBack?: () => void; backDisabled?: boolean; children: ReactNode }) {
  return (
    <div data-step-footer className="pointer-events-none sticky bottom-0 z-10 -mx-4 mt-auto px-4 sm:-mx-8 sm:px-8">
      <div className="h-10 bg-linear-to-b from-transparent to-surface" />
      <div className="pointer-events-auto flex items-center justify-between gap-3 border-t border-line bg-surface py-4">
        {onBack ? (
          <Button variant="ghost" onClick={onBack} disabled={backDisabled}>
            <ArrowLeft className="size-4" aria-hidden /> Back
          </Button>
        ) : (
          <span />
        )}
        <div className="flex items-center gap-3">{children}</div>
      </div>
    </div>
  );
}
