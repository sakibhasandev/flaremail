// Quick settings, as in Gmail: the gear in the top bar opens a panel beside the
// page's content, which narrows to make room, so changes show as they are made.
// On small screens the panel slides over the page instead.

import { createContext, useContext, useEffect, useRef, type ReactNode, type RefObject } from "react";
import { Link } from "@tanstack/react-router";
import { Settings, X } from "./icons";
import { DensityOptions, InboxTypeOptions, ThemeOptions } from "./DisplaySettings";
import { cx, IconButton, PlainButton, Tip } from "./ui";

interface QuickSettingsState {
  open: boolean;
  setOpen: (open: boolean) => void;
  button: RefObject<HTMLButtonElement | null>;
}

export const QuickSettingsContext = createContext<QuickSettingsState>({ open: false, setOpen: () => {}, button: { current: null } });

/** The gear in the top bar. */
export function QuickSettingsButton({ className }: { className: string }) {
  const { open, setOpen, button } = useContext(QuickSettingsContext);
  return (
    <Tip label="Settings">
      <PlainButton
        ref={button}
        aria-label="Settings"
        aria-expanded={open}
        aria-controls="quick-settings"
        onClick={() => setOpen(!open)}
        className={cx(className, open && "bg-hover text-fg")}
      >
        <Settings className="size-5" />
      </PlainButton>
    </Tip>
  );
}

export function QuickSettingsPanel({ wide }: { wide: boolean }) {
  const { open, setOpen, button } = useContext(QuickSettingsContext);
  const panel = useRef<HTMLElement>(null);
  const close = (returnFocus = true) => {
    setOpen(false);
    if (returnFocus) button.current?.focus();
  };
  useEffect(() => {
    if (!open) return;
    panel.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && panel.current?.contains(document.activeElement)) close();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);
  if (!open) return null;
  const link = "rounded px-1 text-sm font-medium text-accent hover:underline";
  const body = (
    <aside
      id="quick-settings"
      ref={panel}
      tabIndex={-1}
      aria-labelledby="quick-settings-title"
      className={cx(
        "flex min-h-0 flex-col bg-surface text-fg outline-none",
        wide ? "w-[22rem] shrink-0 overflow-hidden rounded-2xl" : "fixed inset-y-0 right-0 z-40 w-[min(22rem,100vw)] shadow-xl",
      )}
    >
      <div className="flex items-center justify-between py-3 pr-3 pl-5">
        <h2 id="quick-settings-title" className="text-base font-medium">
          Quick settings
        </h2>
        <IconButton label="Close" round onClick={() => close()}>
          <X className="size-4" />
        </IconButton>
      </div>
      <div className="scroll-pane min-h-0 flex-1 px-3 pb-3">
        <div className="px-2 pb-3">
          <Link
            to="/settings"
            onClick={() => close(false)}
            className="flex h-9 w-full items-center justify-center rounded-full border border-line-strong text-sm font-medium text-accent hover:bg-accent-soft/40"
          >
            See all settings
          </Link>
        </div>
        <Section title="Density">
          <DensityOptions />
        </Section>
        <Section
          title="Theme"
          action={
            <Link to="/settings/general" onClick={() => close(false)} className={link}>
              View all
            </Link>
          }
        >
          <ThemeOptions limit={8} className="grid-cols-4 px-2 pb-1" />
        </Section>
        <Section
          title="Inbox type"
          action={
            <Link to="/settings/inbox" onClick={() => close(false)} className={link}>
              Customise
            </Link>
          }
        >
          <InboxTypeOptions />
        </Section>
      </div>
    </aside>
  );
  if (wide) return body;
  return (
    <>
      <div className="fixed inset-0 z-40 bg-black/30" onClick={() => close()} aria-hidden />
      {body}
    </>
  );
}

function Section({ title, action, children }: { title: string; action?: ReactNode; children: ReactNode }) {
  return (
    <section className="border-t border-line pt-3 pb-2">
      <div className="mb-1.5 flex items-center justify-between px-2">
        <h3 className="text-sm font-medium text-muted">{title}</h3>
        {action}
      </div>
      {children}
    </section>
  );
}
