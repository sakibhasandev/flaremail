// What a screen says of its state: loading, empty, failed, or worth noting.

import type { ReactNode } from "react";
import type { UseQueryResult } from "@tanstack/react-query";
import { Loader2 } from "../icons";
import { errorMessage } from "../../lib/api";
import { useArrival } from "../../lib/motion";
import { PlainButton } from "./buttons";
import { cx } from "./classes";
import { Card } from "./layout";

export function Spinner({ className }: { className?: string }) {
  return <Loader2 className={cx("size-4 animate-spin text-muted", className)} aria-label="Loading" />;
}

export function Loading({ label = "Loading…" }: { label?: string }) {
  return (
    <div className="flex animate-fade-in-late items-center justify-center gap-2 p-8 text-sm text-muted">
      <Spinner /> {label}
    </div>
  );
}

export function ErrorBox({ error, title, onRetry }: { error: unknown; title?: string; onRetry?: () => void }) {
  return (
    <div role="alert" className="animate-drop-in rounded-md border border-danger/30 bg-danger-soft px-3 py-2.5 text-sm text-danger">
      {title && <p className="font-medium">{title}</p>}
      <p>{errorMessage(error)}</p>
      {onRetry && (
        <PlainButton className="mt-1 font-medium underline" onClick={onRetry}>
          Try again
        </PlainButton>
      )}
    </div>
  );
}

export function Notice({ tone = "info", children }: { tone?: "info" | "warn" | "ok"; children: ReactNode }) {
  const tones = {
    info: "border-line bg-subtle text-fg",
    warn: "border-warn/30 bg-warn-soft text-warn",
    ok: "border-ok/30 bg-ok-soft text-ok",
  };
  return <div className={cx("rounded-md border px-3 py-2.5 text-sm", tones[tone])}>{children}</div>;
}

export function EmptyState({ icon, title, children }: { icon?: ReactNode; title: string; children?: ReactNode }) {
  return (
    <div className={cx("flex h-full flex-col items-center justify-center gap-2 p-8 text-center", useArrival() && "animate-rise-in")}>
      {icon && <div className="text-faint">{icon}</div>}
      <p className="font-medium">{title}</p>
      {children && <div className="max-w-sm text-sm text-muted">{children}</div>}
    </div>
  );
}

/**
 * A list that a query loads: a spinner, then its error, or `empty` in a card when there is
 * nothing, or else `children` given the items. With `retry`, the error offers to try again.
 */
export function QueryList<T>({
  query,
  empty,
  retry,
  children,
}: {
  query: UseQueryResult<T[]>;
  empty: ReactNode;
  retry?: boolean;
  children: (items: T[]) => ReactNode;
}) {
  if (query.isPending) return <Loading />;
  if (query.isError) return <ErrorBox error={query.error} onRetry={retry ? () => void query.refetch() : undefined} />;
  if (query.data.length === 0) return <Card>{empty}</Card>;
  return children(query.data);
}

export function Badge({ tone = "neutral", children }: { tone?: "neutral" | "ok" | "warn" | "danger" | "accent"; children: ReactNode }) {
  const tones = {
    neutral: "bg-subtle text-muted",
    ok: "bg-ok-soft text-ok",
    warn: "bg-warn-soft text-warn",
    danger: "bg-danger-soft text-danger",
    accent: "bg-accent-soft text-accent",
  };
  return (
    <span className={cx("inline-flex items-center rounded px-1.5 py-0.5 text-xs font-medium whitespace-nowrap", tones[tone])}>
      {children}
    </span>
  );
}
