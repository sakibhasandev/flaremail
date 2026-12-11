import { createFileRoute } from "@tanstack/react-router";
import { SettingsLayout } from "../../components/SettingsLayout";

export const Route = createFileRoute("/$mailboxId/settings")({
  component: MailboxSettings,
});

function MailboxSettings() {
  const { mailboxId } = Route.useParams();
  return <SettingsLayout mailboxId={mailboxId} />;
}
