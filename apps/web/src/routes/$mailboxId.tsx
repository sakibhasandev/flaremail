import { useEffect } from "react";
import { createFileRoute, notFound, Outlet } from "@tanstack/react-router";
import { meQuery } from "../lib/queries";
import { lastMailbox } from "../lib/prefs";

// A mailbox's pages, each under its ID: its mail (/mbx_…/inbox) and its settings
// (/mbx_…/settings). The ID is checked before its pages load anything of the mailbox.
export const Route = createFileRoute("/$mailboxId")({
  beforeLoad: async ({ context, params }) => {
    const me = await context.queryClient.ensureQueryData(meQuery);
    if (!me.mailboxes.some((m) => m.id === params.mailboxId)) throw notFound();
  },
  component: MailboxPages,
});

/** Opening any of a mailbox's pages makes it the one / opens. */
function MailboxPages() {
  const { mailboxId } = Route.useParams();
  useEffect(() => lastMailbox.set(mailboxId), [mailboxId]);
  return <Outlet />;
}
