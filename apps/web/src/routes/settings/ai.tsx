import type { ReactNode } from "react";
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { useQuery, useSuspenseQuery } from "@tanstack/react-query";
import { ShieldAlert } from "../../components/icons";
import { aiSettingsQuery, meQuery } from "../../lib/queries";
import { MailboxPage, mailboxSearch } from "../../components/MailboxPage";
import { Badge, Card, ErrorBox, IconTile, Loading } from "../../components/ui";

export const Route = createFileRoute("/settings/ai")({
  validateSearch: mailboxSearch,
  component: AiSettings,
});

/** What AI features are on for a mailbox. Admins turn them on, since the deployment pays for them. */
function AiSettings() {
  const search = Route.useSearch();
  const navigate = useNavigate();
  return (
    <MailboxPage
      title="AI"
      description="Features that use Workers AI in this deployment's own Cloudflare account. An admin turns each one on for a mailbox, and a mailbox with none on is never sent to a model."
      none="AI settings belong to a mailbox, and you have none yet."
      mailbox={search.mailbox}
      onPick={(v) => void navigate({ to: "/settings/ai", search: { mailbox: v } })}
    >
      {(mailboxId) => <Features key={mailboxId} mailboxId={mailboxId} />}
    </MailboxPage>
  );
}

function Features({ mailboxId }: { mailboxId: string }) {
  const { data: me } = useSuspenseQuery(meQuery);
  const query = useQuery(aiSettingsQuery(mailboxId));
  if (query.error) return <ErrorBox error={query.error} onRetry={() => void query.refetch()} />;
  if (!query.data) return <Loading />;
  return (
    <>
      <Feature icon={<ShieldAlert />} title="Spam and phishing filter" on={query.data.spam_filter}>
        <p>
          Checks new mail from senders you have not written to for spam, phishing and scams. Clear junk goes to Junk; doubtful mail stays in
          your Inbox with a warning. Mail from{" "}
          <Link to="/settings/filters" search={{ mailbox: mailboxId }} className="text-accent hover:underline">
            allowed senders
          </Link>
          , from people you have written to, and replies to your own mail are never checked. If it gets one wrong, Not junk moves the message
          back and allows its sender.
        </p>
        <p>
          For each message it checks, it sends Workers AI the sender, subject, the addresses its links go to, attachment names and the first
          3,000 characters of text. Cloudflare says it neither keeps that nor trains models on it. It costs about $0.02 to $0.04 per 1,000
          messages checked, billed to this deployment&rsquo;s Cloudflare account.
        </p>
      </Feature>
      <p className="mt-4 text-[13px] text-muted">
        {me.can_admin ? (
          <>
            Admins turn AI features on or off for each mailbox in{" "}
            <Link to="/admin/mailboxes" className="text-accent hover:underline">
              Admin → Mailboxes
            </Link>
            .
          </>
        ) : (
          "To turn a feature on or off for this mailbox, ask an admin."
        )}
      </p>
    </>
  );
}

function Feature({ icon, title, on, children }: { icon: ReactNode; title: string; on: boolean; children: ReactNode }) {
  return (
    <Card className="flex items-start gap-4 p-4">
      <IconTile>{icon}</IconTile>
      <div className="min-w-0 flex-1">
        <h2 className="flex items-center gap-2 text-sm leading-10 font-medium sm:leading-normal">
          {title}
          <Badge tone={on ? "ok" : "neutral"}>{on ? "On" : "Off"}</Badge>
        </h2>
        <div className="mt-1 flex max-w-2xl flex-col gap-2 text-[13px] leading-relaxed text-muted">{children}</div>
      </div>
    </Card>
  );
}
