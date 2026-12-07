import { createFileRoute, Link, redirect } from "@tanstack/react-router";
import { Inbox } from "../components/icons";
import { meQuery } from "../lib/queries";
import { lastMailbox } from "../lib/prefs";
import { EmptyState } from "../components/ui";

export const Route = createFileRoute("/")({
  beforeLoad: async ({ context }) => {
    const me = await context.queryClient.ensureQueryData(meQuery);
    const last = lastMailbox.get();
    const mailbox = me.mailboxes.find((m) => m.id === last) ?? me.mailboxes[0];
    if (mailbox) throw redirect({ to: "/mail/$mailboxId/$folder", params: { mailboxId: mailbox.id, folder: "inbox" } });
    return { me };
  },
  component: NoMailboxes,
});

function NoMailboxes() {
  const { me } = Route.useRouteContext();
  return (
    <div className="flex h-full items-center justify-center">
      <EmptyState icon={<Inbox className="size-10" />} title="No mailboxes yet">
        {me.can_admin ? (
          <p>
            Add a domain and create a mailbox in{" "}
            <Link to="/admin" className="font-medium text-accent hover:underline">
              Admin
            </Link>
            . A mailbox you create is yours to open once you add yourself as a user of it.
          </p>
        ) : (
          <p>Nobody has given you a mailbox yet. Ask the owner of this flaremail to add you to one.</p>
        )}
        <p className="mt-3">
          <Link to="/settings" className="font-medium text-accent hover:underline">
            Settings
          </Link>
        </p>
      </EmptyState>
    </div>
  );
}
