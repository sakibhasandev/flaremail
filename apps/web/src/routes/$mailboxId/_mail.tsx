import { ComposeWindow } from "../../components/compose/ComposeWindow";
import { ComposeLauncher, type ComposeSearch } from "../../lib/composeWindow";
import { useCallback, useEffect, useRef, useState } from "react";
import { createFileRoute, Outlet, useRouter, useRouterState, useParams, useSearch } from "@tanstack/react-router";
import { useSuspenseQuery } from "@tanstack/react-query";
import type { Category } from "@flaremail/api";
import { foldersQuery } from "../../lib/queries";
import { LiveStatusContext, useLiveUpdates } from "../../lib/live";
import { findFolder, viewQuery } from "../../lib/format";
import { Shell } from "../../components/Shell";
import { MailSearch } from "../../components/mail/MailSearch";
import { MailSidebar } from "../../components/mail/MailSidebar";

// A mailbox's mail: the folders in the sidebar, the search box in the top bar. A layout without
// a path of its own, so its pages are /mbx_…/inbox and the like, beside the mailbox's settings.
export const Route = createFileRoute("/$mailboxId/_mail")({
  loader: ({ context, params }) => context.queryClient.ensureQueryData(foldersQuery(params.mailboxId)),
  component: MailLayout,
});

function MailLayout() {
  const { mailboxId } = Route.useParams();
  const router = useRouter();
  const location = useRouterState({ select: (s) => s.location });
  const previous = useRef<string | null>(null);
  const [compose, setCompose] = useState<{ mailboxId: string; search: ComposeSearch } | null>(null);
  // A compose window belongs to its mailbox. Switching mailboxes closes it, and closing
  // saves its draft there; kept, it would come back later as it first opened, without
  // what was typed, and typing would start a second draft.
  useEffect(() => setCompose((c) => (c && c.mailboxId !== mailboxId ? null : c)), [mailboxId]);
  const composePath = `/${encodeURIComponent(mailboxId)}/compose`;
  useEffect(() => {
    if (location.pathname !== composePath) previous.current = location.href;
  }, [location, composePath]);
  const launch = useCallback((search: ComposeSearch) => {
    // Opening the same again keeps the window as it is.
    setCompose((c) => (c?.mailboxId === mailboxId && JSON.stringify(c.search) === JSON.stringify(search) ? c : { mailboxId, search }));
    const prefix = `/${encodeURIComponent(mailboxId)}/`;
    router.history.replace(previous.current?.startsWith(prefix) ? previous.current : prefix + "inbox");
  }, [mailboxId, router]);
  const live = useLiveUpdates(mailboxId);
  const slug = useParams({ strict: false }).folder;
  const { q, category } = useSearch({ strict: false }) as { q?: string; category?: Category };
  const { data: folders } = useSuspenseQuery(foldersQuery(mailboxId));
  // As in Gmail, the box shows the query that lists the open view: `label:billings `, `in:sent `.
  const shown = q ?? viewQuery(findFolder(folders, slug ?? "inbox"), category);
  return (
    <Shell
      sidebar={<MailSidebar mailboxId={mailboxId} />}
      header={<MailSearch key={`${mailboxId}:${slug ?? ""}:${shown}`} mailboxId={mailboxId} slug={slug ?? "inbox"} q={q} shown={shown} />}
    >
      <LiveStatusContext.Provider value={live}>
        <ComposeLauncher.Provider value={launch}><Outlet /></ComposeLauncher.Provider>
      </LiveStatusContext.Provider>
      {compose?.mailboxId === mailboxId && (
        <ComposeWindow
          key={JSON.stringify(compose)}
          mailboxId={mailboxId}
          search={compose.search}
          // Closes only this window: a send that finishes after another has opened leaves that one be.
          leave={() => setCompose((c) => (c === compose ? null : c))}
        />
      )}
    </Shell>
  );
}
