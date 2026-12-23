// What pages, above all settings and admin pages, are laid out with.

import { Fragment, useEffect, useState, type ReactNode } from "react";
import { Button as BaseButton } from "@base-ui/react/button";
import { Collapsible } from "@base-ui/react/collapsible";
import { Separator as BaseSeparator } from "@base-ui/react/separator";
import type { Id } from "@flaremail/api";
import { pictureUrl } from "../../lib/pictures";
import { Check, ChevronRight, Copy } from "../icons";
import { Button } from "./buttons";
import { cx } from "./classes";

export function Separator({ className }: { className?: string }) {
  return <BaseSeparator orientation="vertical" className={cx("mx-1 h-5 w-px shrink-0 bg-line", className)} />;
}

const AVATAR_COLORS = ["#d9480f", "#2b8a3e", "#1971c2", "#9c36b5", "#e67700", "#0c8599", "#c2255c", "#5f3dc4"];
const AVATAR_SIZES = { sm: "size-8 text-sm", md: "size-9 text-sm", lg: "size-14 text-2xl" };

/** A mailbox's picture, or else a round badge with a name's first letter, in a color picked from the name. Decorative. */
export function Avatar({ name, picture, size = "md" }: { name: string; picture?: Id | null; size?: keyof typeof AVATAR_SIZES }) {
  // One that does not load, such as one replaced since this was read, leaves the letter.
  const [failed, setFailed] = useState<Id | null>(null);
  if (picture && picture !== failed) {
    return (
      <img
        src={pictureUrl(picture)}
        alt=""
        draggable={false}
        onError={() => setFailed(picture)}
        className={cx("shrink-0 rounded-full bg-subtle object-cover select-none", AVATAR_SIZES[size])}
      />
    );
  }
  let h = 0;
  for (const ch of name) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  const letter = (name.match(/[\p{L}\p{N}]/u)?.[0] ?? "?").toUpperCase();
  return (
    <span
      aria-hidden
      className={cx("flex shrink-0 items-center justify-center rounded-full font-semibold text-white select-none", AVATAR_SIZES[size])}
      style={{ background: AVATAR_COLORS[h % AVATAR_COLORS.length] }}
    >
      {letter}
    </span>
  );
}

/** A secret shown once, with a copy button. */
export function SecretField({ value, label }: { value: string; label: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="flex flex-col gap-1.5">
      <span className="text-[13px] font-medium">{label}</span>
      <div className="flex items-center gap-2">
        <code className="flex-1 overflow-x-auto rounded-md border border-line-strong bg-subtle px-2.5 py-2 font-mono text-sm whitespace-nowrap select-all">
          {value}
        </code>
        <Button
          size="md"
          onClick={() => {
            void navigator.clipboard.writeText(value).then(() => {
              setCopied(true);
              setTimeout(() => setCopied(false), 1500);
            });
          }}
        >
          {copied ? <Check className="size-4 animate-pop-in" /> : <Copy className="size-4" />}
          {copied ? "Copied" : "Copy"}
        </Button>
      </div>
    </div>
  );
}

export function PageHeader({ title, description, actions }: { title: string; description?: ReactNode; actions?: ReactNode }) {
  useEffect(() => {
    document.title = `${title} - flaremail`;
  }, [title]);
  return (
    <div className="mb-6 flex flex-wrap items-start justify-between gap-x-6 gap-y-3">
      <div className="min-w-0 flex-1 basis-72">
        <h1 className="text-[22px] leading-8 font-normal">{title}</h1>
        {description && <p className="mt-1 max-w-2xl text-sm leading-relaxed text-muted">{description}</p>}
      </div>
      {actions && <div className="flex shrink-0 gap-2">{actions}</div>}
    </div>
  );
}

const TILE_TONES = {
  accent: "bg-accent-soft text-accent",
  ok: "bg-ok-soft text-ok",
  warn: "bg-warn-soft text-warn",
  danger: "bg-danger-soft text-danger",
  neutral: "bg-subtle text-muted",
};

/** An icon in a tinted circle, at the start of a row or card. Decorative. */
export function IconTile({ tone = "accent", children }: { tone?: keyof typeof TILE_TONES; children: ReactNode }) {
  return (
    <span aria-hidden className={cx("grid size-10 shrink-0 place-items-center rounded-full [&_svg]:size-5", TILE_TONES[tone])}>
      {children}
    </span>
  );
}

/** A titled group of settings or rows on a page. */
export function Section({
  title,
  description,
  actions,
  children,
}: {
  title: string;
  description?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="mb-8">
      <div className="mb-3 flex flex-wrap items-end justify-between gap-x-4 gap-y-2">
        <div className="min-w-0">
          <h2 className="text-base font-medium">{title}</h2>
          {description && <p className="mt-0.5 max-w-2xl text-sm text-muted">{description}</p>}
        </div>
        {actions}
      </div>
      {children}
    </section>
  );
}

/** Rows of things, such as app passwords or people, in a card. Holds `Item`s. */
export function ItemList({ label, children }: { label: string; children: ReactNode }) {
  return (
    <Card className="overflow-hidden">
      <ul aria-label={label} className="divide-y divide-line">
        {children}
      </ul>
    </Card>
  );
}

/**
 * One row of an `ItemList`: an icon or avatar, a title, a line of details, and
 * controls at the end. With `onOpen`, the row is a button that opens the thing,
 * and `trailing` must hold nothing interactive.
 */
export function Item({
  leading,
  title,
  details,
  trailing,
  onOpen,
  openLabel,
}: {
  leading?: ReactNode;
  title: ReactNode;
  /** Shown under the title, separated by dots. Empty entries are skipped. */
  details?: ReactNode[];
  trailing?: ReactNode;
  onOpen?: () => void;
  /** The open button's accessible name, when the title alone does not say what opening does. */
  openLabel?: string;
}) {
  const parts = (details ?? []).filter((d) => d !== null && d !== undefined && d !== false && d !== "");
  const body = (
    <>
      {leading}
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-sm font-medium">{title}</span>
        {parts.length > 0 && (
          <span className="flex min-w-0 flex-wrap items-center gap-x-1.5 text-[13px] text-muted">
            {parts.map((d, i) => (
              <Fragment key={i}>
                {i > 0 && <span aria-hidden>·</span>}
                <span className="min-w-0 break-words">{d}</span>
              </Fragment>
            ))}
          </span>
        )}
      </span>
    </>
  );
  if (onOpen) {
    return (
      <li>
        <BaseButton
          onClick={onOpen}
          aria-label={openLabel}
          className="group flex w-full items-center gap-4 px-4 py-3 text-left outline-offset-[-2px] transition-colors duration-150 ease-smooth hover:bg-row-hover"
        >
          {body}
          {trailing && <span className="hidden shrink-0 items-center gap-2 sm:flex">{trailing}</span>}
          <ChevronRight className="size-4 shrink-0 text-faint transition-transform duration-150 ease-smooth group-hover:translate-x-0.5" aria-hidden />
        </BaseButton>
      </li>
    );
  }
  return (
    <li className="flex items-center gap-4 px-4 py-3">
      {body}
      {trailing && <span className="flex shrink-0 items-center gap-2">{trailing}</span>}
    </li>
  );
}

export function Card({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={cx("rounded-lg border border-line bg-surface", className)}>{children}</div>;
}

/**
 * Content that slides open and shut under a button elsewhere, which keeps its own
 * aria-expanded and points at `id` with aria-controls. Closed, the content is not
 * rendered at all.
 */
export function Collapse({ open, id, className, children }: { open: boolean; id?: string; className?: string; children: ReactNode }) {
  return (
    <Collapsible.Root open={open}>
      <Collapsible.Panel
        id={id}
        className="h-(--collapsible-panel-height) overflow-hidden transition-[height,opacity] duration-250 ease-smooth data-ending-style:h-0 data-ending-style:opacity-0 data-ending-style:duration-200 data-starting-style:h-0 data-starting-style:opacity-0"
      >
        <div className={className}>{children}</div>
      </Collapsible.Panel>
    </Collapsible.Root>
  );
}
