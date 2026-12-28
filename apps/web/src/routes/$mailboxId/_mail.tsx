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
  /** The window open now, for `launch`, which is made once and called later. */
  const composeRef = useRef(compose);
  composeRef.current = compose;
  // Each save gives a draft a new ID, so the draft a window holds is soon not the one it was
  // opened with, or it was opened to write a reply and has a draft all the same. This is that
  // window and its draft's ID now, by which the Drafts list names it.
  const openDraft = useRef<{ of: object; id: string } | null>(null);
  // Goes up when what the window holds is opened again: the window is there already.
  const [raised, setRaised] = useState(0);
  const launch = useCallback((search: ComposeSearch) => {
    const open = composeRef.current?.mailboxId === mailboxId ? composeRef.current : null;
    const sameSearch = open !== null && JSON.stringify(open.search) === JSON.stringify(search);
    const sameDraft = open !== null && search.draft !== undefined && openDraft.current?.of === open && openDraft.current.id === search.draft;
    // Opening the same again keeps the window, with what is typed in it. Opened anew, it would
    // save its draft as it closed, replacing the very draft the new window was about to read.
    if (sameSearch || sameDraft) setRaised((n) => n + 1);
    else setCompose({ mailboxId, search });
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
          // Only while this window is the one open: a draft saved after its window closed is not in one.
          onDraftId={(id) => {
            if (composeRef.current === compose) openDraft.current = { of: compose, id };
          }}
          raised={raised}
        />
      )}
    </Shell>
  );
}
