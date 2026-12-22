import { createFileRoute } from "@tanstack/react-router";
import { PageHeader } from "../../../components/ui";
import { AccountImports } from "../../../components/import/AccountImports";
import { FileImport } from "../../../components/import/FileImport";

export const Route = createFileRoute("/$mailboxId/settings/import")({
  component: ImportMail,
});

function ImportMail() {
  const { mailboxId } = Route.useParams();
  return (
    <>
      <PageHeader
        title="Import mail"
        description="Bring your existing mail into flaremail from Gmail, Yahoo, iCloud or another provider. Folders and labels, dates, and read and starred state come along. Importing the same mail again skips what is already here."
      />
      <AccountImports key={`a-${mailboxId}`} mailboxId={mailboxId} />
      <FileImport key={`f-${mailboxId}`} mailboxId={mailboxId} />
    </>
  );
}
