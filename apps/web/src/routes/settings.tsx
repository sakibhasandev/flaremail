import { createFileRoute, redirect } from "@tanstack/react-router";
import { meQuery } from "../lib/queries";
import { lastMailbox } from "../lib/prefs";
import { SettingsLayout } from "../components/SettingsLayout";

// Settings belong to a mailbox, under its ID: /settings/ai opens /mbx_…/settings/ai for the
// mailbox in ?mailbox=, or the one last opened. Only people with no mailbox stay here, with the
// settings that are theirs rather than a mailbox's.
export const Route = createFileRoute("/settings")({
  beforeLoad: async ({ context, location }) => {
    const me = await context.queryClient.ensureQueryData(meQuery);
    const asked = (location.search as { mailbox?: unknown }).mailbox;
    const mailbox =
      me.mailboxes.find((m) => m.id === asked) ?? me.mailboxes.find((m) => m.id === lastMailbox.get()) ?? me.mailboxes[0];
    if (mailbox) throw redirect({ href: `/${mailbox.id}${location.pathname}`, replace: true });
  },
  component: SettingsLayout,
});
