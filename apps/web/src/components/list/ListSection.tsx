// One list of rows, or one section of a sectioned inbox, which loads more as its end comes into view.

import { useEffect, useState, type ReactNode } from "react";
import { ChevronDown } from "../icons";
import { Collapse, cx, ErrorBox, PlainButton, Spinner } from "../ui";
import { useArrival } from "../../lib/motion";

/** What loading more of a list needs: an infinite query's. */
interface Pageable {
  hasNextPage: boolean;
  isFetchingNextPage: boolean;
  fetchNextPage: () => unknown;
}

/**
 * The end of a list, or of one section of a sectioned inbox: while it is in view, the
 * next page loads, with a spinner while it does.
 */
export function LoadMore({ list }: { list: Pageable }) {
  const [el, setEl] = useState<HTMLDivElement | null>(null);
  const { hasNextPage, isFetchingNextPage, fetchNextPage } = list;
  useEffect(() => {
    if (!el || !hasNextPage || isFetchingNextPage) return;
    // Observing again after each page loads checks again whether the end is still in view.
    const io = new IntersectionObserver((entries) => {
      if (entries[0]?.isIntersecting) void fetchNextPage();
    });
    io.observe(el);
    return () => io.disconnect();
  }, [el, hasNextPage, isFetchingNextPage, fetchNextPage]);
  return (
    <>
      <div ref={setEl} className="h-px shrink-0" />
      {isFetchingNextPage && (
        <div className="flex animate-fade-in justify-center p-4">
          <Spinner />
        </div>
      )}
    </>
  );
}

/** While the first page of a list loads. */
export function ListLoading() {
  return (
    <div role="status" aria-label="Loading messages" className="flex animate-fade-in justify-center px-4 py-10">
      <Spinner className="size-6" />
    </div>
  );
}

/** One of the two parts of an Unread first or Starred first inbox, which can be folded away. */
export function ListSection({
  title,
  count,
  query,
  empty,
  children,
}: {
  title: string;
  count?: string;
  query: { isPending: boolean; isError: boolean; error: unknown; refetch: () => unknown; hasNextPage: boolean; isFetchingNextPage: boolean; fetchNextPage: () => unknown };
  empty: string;
  children: ReactNode[];
}) {
  const [open, setOpen] = useState(true);
  return (
    <section aria-label={title}>
      <div className="pane-sticky sticky top-0 z-20 flex h-11 items-center border-b border-line/70 bg-surface px-2">
        <PlainButton
          aria-expanded={open}
          onClick={() => setOpen(!open)}
          className="flex items-center gap-2 rounded-md px-2 py-1 text-sm font-medium transition-colors duration-150 ease-smooth hover:bg-hover"
        >
          <ChevronDown className={cx("size-4 transition-transform duration-200 ease-smooth", !open && "-rotate-90")} aria-hidden />
          {title}
        </PlainButton>
        {count !== undefined && <span className="ml-auto px-2 text-xs tabular-nums text-muted">{count}</span>}
      </div>
      <Collapse open={open}>
        {query.isPending ? (
          <ListLoading />
        ) : query.isError ? (
          <div className="p-3">
            <ErrorBox error={query.error} onRetry={() => void query.refetch()} />
          </div>
        ) : children.length === 0 ? (
          <SectionEmpty>{empty}</SectionEmpty>
        ) : (
          <>
            <div role="list" aria-label={title}>
              {children}
            </div>
            <LoadMore list={query} />
          </>
        )}
      </Collapse>
    </section>
  );
}

/** What a section of the inbox says when it holds nothing. */
function SectionEmpty({ children }: { children: ReactNode }) {
  return <p className={cx("px-6 py-5 text-sm text-muted", useArrival() && "animate-fade-in")}>{children}</p>;
}
