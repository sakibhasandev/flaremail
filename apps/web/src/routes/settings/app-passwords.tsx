import { useState } from "react";
import { createFileRoute } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { Smartphone } from "../../components/icons";
import type { CreateAppPasswordResponse } from "@flaremail/api";
import { api } from "../../lib/api";
import { appPasswordsQuery, keys, meQuery } from "../../lib/queries";
import { relativeTime } from "../../lib/format";
import {
  Button,
  Card,
  cx,
  Dialog,
  EmptyState,
  ErrorBox,
  Field,
  Form,
  IconTile,
  Input,
  Item,
  ItemList,
  Loading,
  Notice,
  PageHeader,
  SecretField,
  Select,
  useConfirm,
  useToast,
} from "../../components/ui";

export const Route = createFileRoute("/settings/app-passwords")({
  component: AppPasswords,
});

function AppPasswords() {
  const { data: me } = useSuspenseQuery(meQuery);
  const list = useQuery(appPasswordsQuery);
  const [creating, setCreating] = useState(false);
  const qc = useQueryClient();
  const toast = useToast();
  const confirm = useConfirm();
  const revoke = useMutation({
    mutationFn: (id: string) => api(`/v1/app-passwords/${id}`, { method: "DELETE" }),
    onSuccess: () => {
      toast.info("App password revoked. Apps using it are signed out within minutes.");
      void qc.invalidateQueries({ queryKey: keys.credentials });
    },
    onError: (e) => toast.error(e),
  });
  const mailboxName = (id: string) => {
    const m = me.mailboxes.find((x) => x.id === id);
    return m ? `${m.display_name} (${m.addresses[0] ?? ""})` : "A mailbox you can no longer open";
  };

  return (
    <>
      <PageHeader
        title="Mail apps"
        description="Use an app password to read and send mail from apps such as Apple Mail, Thunderbird, Outlook or your phone. Each password opens one mailbox, and you can revoke it at any time."
        actions={
          me.mailboxes.length > 0 && (
            <Button variant="primary" onClick={() => setCreating(true)}>
              New app password
            </Button>
          )
        }
      />
      {me.credential !== "access" ? (
        <Notice>App passwords belong to people signed in to the web inbox.</Notice>
      ) : list.isPending ? (
        <Loading />
      ) : list.isError ? (
        <ErrorBox error={list.error} />
      ) : list.data.length === 0 ? (
        <Card>
          <EmptyState icon={<Smartphone className="size-8" />} title="No app passwords">
            Create one for each app or device, so you can revoke one without affecting the others.
          </EmptyState>
        </Card>
      ) : (
        <ItemList label="App passwords">
          {list.data.map((p) => (
            <Item
              key={p.id}
              leading={
                <IconTile>
                  <Smartphone />
                </IconTile>
              }
              title={p.label}
              details={[
                mailboxName(p.mailbox_id),
                `Created ${relativeTime(p.created_at)}`,
                p.last_used_at ? `Last used ${relativeTime(p.last_used_at)}` : "Never used",
              ]}
              trailing={
                <Button
                    size="sm"
                    variant="danger"
                    onClick={async () => {
                      const ok = await confirm({
                        title: `Revoke “${p.label}”?`,
                        description: "Apps using it will stop working.",
                        confirmLabel: "Revoke password",
                        danger: true,
                      });
                      if (ok) revoke.mutate(p.id);
                    }}
                  >
                    Revoke
                  </Button>
              }
            />
          ))}
        </ItemList>
      )}
      <CreateDialog open={creating} onClose={() => setCreating(false)} />
    </>
  );
}

function CreateDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { data: me } = useSuspenseQuery(meQuery);
  const [mailboxId, setMailboxId] = useState(me.mailboxes[0]?.id ?? "");
  const [label, setLabel] = useState("");
  const qc = useQueryClient();
  const create = useMutation({
    mutationFn: () =>
      api<CreateAppPasswordResponse>("/v1/app-passwords", { method: "POST", body: { mailbox_id: mailboxId, label: label.trim() } }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: keys.credentials }),
  });
  // Cleared once the dialog has closed, so it does not change while fading out.
  const reset = () => {
    create.reset();
    setLabel("");
  };
  const close = onClose;
  const mailbox = me.mailboxes.find((m) => m.id === mailboxId);
  const created = create.data;
  return (
    <Dialog
      open={open}
      onClose={close}
      onClosed={reset}
      title={created ? "Your app password" : "New app password"}
      footer={
        created ? (
          <Button variant="primary" onClick={close}>
            Done
          </Button>
        ) : (
          <>
            <Button onClick={close}>Cancel</Button>
            <Button variant="primary" busy={create.isPending} disabled={!label.trim() || !mailboxId} onClick={() => create.mutate()}>
              Create
            </Button>
          </>
        )
      }
    >
      {created ? (
        <>
          <SecretField label="App password" value={created.password} />
          <Notice tone="warn">Copy it now. It will not be shown again.</Notice>
          <div className="text-sm">
            <p className="mb-2 font-medium">In your mail app, enter:</p>
            <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1">
              <dt className="text-muted">Email address and username</dt>
              <dd className="font-mono text-[13px]">{mailbox?.addresses[0]}</dd>
              <dt className="text-muted">Password</dt>
              <dd>the app password above</dd>
              <dt className="text-muted">Server</dt>
              <dd className={cx(me.mail_server && "font-mono text-[13px]")}>
                {me.mail_server ?? `your flaremail mail server, such as mail.${mailbox?.addresses[0]?.split("@")[1] ?? "example.com"}`}
              </dd>
              <dt className="text-muted">Incoming</dt>
              <dd>IMAP, port 993, SSL/TLS (or POP3, port 995)</dd>
              <dt className="text-muted">Outgoing</dt>
              <dd>SMTP, port 465 SSL/TLS (or 587 STARTTLS), with the same username and password</dd>
            </dl>
            {!me.mail_server && (
              <p className="mt-2 text-xs text-muted">Ask whoever runs this flaremail for the mail server's name if you are not sure.</p>
            )}
          </div>
        </>
      ) : (
        <Form
          className="flex flex-col gap-4"
          onSubmit={() => {
            if (label.trim() && mailboxId) create.mutate();
          }}
        >
          <Field label="Label" hint="Something to recognize it by, such as “iPhone” or “Work laptop”.">
            <Input value={label} onChange={(e) => setLabel(e.target.value)} maxLength={100} />
          </Field>
          <Select
            label="Mailbox"
            value={mailboxId || null}
            onValueChange={setMailboxId}
            items={me.mailboxes.map((m) => ({ value: m.id, label: `${m.display_name} (${m.addresses[0]})` }))}
          />
          {create.error && <ErrorBox error={create.error} />}
        </Form>
      )}
    </Dialog>
  );
}
