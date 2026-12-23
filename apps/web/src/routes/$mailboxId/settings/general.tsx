import { createFileRoute } from "@tanstack/react-router";
import { useSuspenseQuery } from "@tanstack/react-query";
import { GeneralSettings } from "../../../components/GeneralSettings";
import { meQuery } from "../../../lib/queries";

export const Route = createFileRoute("/$mailboxId/settings/general")({
  component: MailboxGeneral,
});

function MailboxGeneral() {
  const { mailboxId } = Route.useParams();
  const { data: me } = useSuspenseQuery(meQuery);
  return <GeneralSettings mailbox={me.mailboxes.find((m) => m.id === mailboxId)} />;
}
