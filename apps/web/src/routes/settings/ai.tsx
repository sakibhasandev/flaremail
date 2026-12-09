import { useId, type ReactNode } from "react";
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { MailboxAiSettings, UpdateMailboxAiRequest } from "@flaremail/api";
import { ShieldAlert } from "../../components/icons";
import { api } from "../../lib/api";
import { aiSettingsQuery, mbPath } from "../../lib/queries";
import { MailboxPage, mailboxSearch } from "../../components/MailboxPage";
import { Card, ErrorBox, IconTile, Loading, Switch, useToast } from "../../components/ui";

export const Route = createFileRoute("/settings/ai")({
  validateSearch: mailboxSearch,
  component: AiSettings,
});

function AiSettings() {
  const search = Route.useSearch();
  const navigate = useNavigate();
  return (
    <MailboxPage
      title="AI"
      description="Features that use Workers AI in your own Cloudflare account. Each one is off until you turn it on for this mailbox, and a mailbox with none on is never sent to a model."
      none="AI settings belong to a mailbox, and you have none yet."
      mailbox={search.mailbox}
      onPick={(v) => void navigate({ to: "/settings/ai", search: { mailbox: v } })}
    >
      {(mailboxId) => <Features key={mailboxId} mailboxId={mailboxId} />}
    </MailboxPage>
  );
}

function Features({ mailboxId }: { mailboxId: string }) {
  const query = useQuery(aiSettingsQuery(mailboxId));
  const qc = useQueryClient();
  const toast = useToast();
  const update = useMutation({
    mutationFn: (change: UpdateMailboxAiRequest) => api<MailboxAiSettings>(`${mbPath(mailboxId)}/ai`, { method: "PATCH", body: change }),
    onSuccess: (settings) => qc.setQueryData(aiSettingsQuery(mailboxId).queryKey, settings),
    onError: (err) => toast.error(err),
  });
  if (query.error) return <ErrorBox error={query.error} onRetry={() => void query.refetch()} />;
  if (!query.data) return <Loading />;
  // Shows the switch where it is going while the change is saved.
  const settings = { ...query.data, ...(update.isPending ? update.variables : {}) };
  return (
    <Feature
      icon={<ShieldAlert />}
      title="Spam and phishing filter"
      checked={settings.spam_filter}
      onChange={(on) => update.mutate({ spam_filter: on })}
    >
      <p>
        Checks new mail from senders you have not written to for spam, phishing and scams. Clear junk goes to Junk; doubtful mail stays in
        your Inbox with a warning. Mail from <Link to="/settings/filters" search={{ mailbox: mailboxId }} className="text-accent hover:underline">allowed senders</Link>, from people you have written to, and replies to your own mail are never checked. If it gets one wrong, Not junk moves the message back and
        allows its sender.
      </p>
      <p>
        For each message it checks, it sends Workers AI the sender, subject, the addresses its links go to, attachment names and the first
        3,000 characters of text. Cloudflare says it neither keeps that nor trains models on it. It costs about $0.02 to $0.04 per 1,000
        messages checked, billed to your Cloudflare account.
      </p>
    </Feature>
  );
}

function Feature({
  icon,
  title,
  checked,
  onChange,
  children,
}: {
  icon: ReactNode;
  title: string;
  checked: boolean;
  onChange: (on: boolean) => void;
  children: ReactNode;
}) {
  const id = useId();
  return (
    <Card className="flex items-start gap-4 p-4">
      <IconTile>{icon}</IconTile>
      <div className="min-w-0 flex-1">
        <h2 id={id} className="text-sm leading-10 font-medium sm:leading-normal">
          {title}
        </h2>
        <div className="mt-1 flex max-w-2xl flex-col gap-2 text-[13px] leading-relaxed text-muted">{children}</div>
      </div>
      <Switch aria-labelledby={id} checked={checked} onCheckedChange={onChange} className="mt-2.5 sm:mt-0.5" />
    </Card>
  );
}
