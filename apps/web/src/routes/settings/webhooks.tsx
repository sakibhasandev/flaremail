import { useState } from "react";
import { createFileRoute } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Webhook as WebhookIcon } from "../../components/icons";
import { WEBHOOK_EVENT_TYPES, type CreateWebhookResponse, type WebhookEventType } from "@flaremail/api";
import { api } from "../../lib/api";
import { keys, webhooksQuery } from "../../lib/queries";
import { relativeTime } from "../../lib/format";
import { scopeLabel, useScopeOptions } from "../../lib/scopes";
import {
  Button,
  Card,
  CheckboxList,
  Dialog,
  EmptyState,
  ErrorBox,
  Field,
  IconTile,
  Input,
  Item,
  ItemList,
  Loading,
  Notice,
  PageHeader,
  SecretField,
  Select,
  Tip,
  useConfirm,
  useToast,
} from "../../components/ui";

export const Route = createFileRoute("/settings/webhooks")({
  component: Webhooks,
});

const EVENT_LABELS: Record<WebhookEventType, string> = {
  "message.received": "A message arrives",
  "message.delivered": "A sent message is delivered",
  "message.bounced": "A sent message bounces",
  "message.failed": "A sent message fails or is rejected",
  "message.complained": "A recipient marks a sent message as spam",
};

function Webhooks() {
  const list = useQuery(webhooksQuery);
  const options = useScopeOptions();
  const [creating, setCreating] = useState(false);
  const qc = useQueryClient();
  const toast = useToast();
  const confirm = useConfirm();
  const remove = useMutation({
    mutationFn: (id: string) => api(`/v1/webhooks/${id}`, { method: "DELETE" }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: keys.credentials }),
    onError: (e) => toast.error(e),
  });
  return (
    <>
      <PageHeader
        title="Webhooks"
        description="flaremail calls your URL when mail arrives or a sent message's delivery changes. Calls are signed with HMAC-SHA256 in the Flaremail-Signature header."
        actions={
          <Button variant="primary" onClick={() => setCreating(true)} disabled={options.length === 0}>
            New webhook
          </Button>
        }
      />
      {list.isPending ? (
        <Loading />
      ) : list.isError ? (
        <ErrorBox error={list.error} />
      ) : list.data.length === 0 ? (
        <Card>
          <EmptyState icon={<WebhookIcon className="size-8" />} title="No webhooks">
            Add one to have your own service told about new mail and delivery results as they happen.
          </EmptyState>
        </Card>
      ) : (
        <ItemList label="Webhooks">
          {list.data.map((w) => (
            <Item
              key={w.id}
              leading={
                <IconTile>
                  <WebhookIcon />
                </IconTile>
              }
              title={<span className="font-mono text-[13px] font-normal break-all">{w.url}</span>}
              details={[
                scopeLabel(options, w.scope_type, w.scope_id),
                <Tip label={w.events.map((e) => EVENT_LABELS[e]).join(", ")}>
                  <span tabIndex={0} className="cursor-default underline decoration-dotted underline-offset-2">
                    {w.events.length === 1 ? w.events[0] : `${w.events.length} events`}
                  </span>
                </Tip>,
                `Created ${relativeTime(w.created_at)}`,
              ]}
              trailing={
                <Button
                    size="sm"
                    variant="danger"
                    onClick={async () => {
                      const ok = await confirm({
                        title: "Delete this webhook?",
                        description: `flaremail stops calling ${w.url}.`,
                        confirmLabel: "Delete webhook",
                        danger: true,
                      });
                      if (ok) remove.mutate(w.id);
                    }}
                  >
                    Delete
                  </Button>
              }
            />
          ))}
        </ItemList>
      )}
      <CreateWebhookDialog open={creating} onClose={() => setCreating(false)} />
    </>
  );
}

function CreateWebhookDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const options = useScopeOptions();
  const [url, setUrl] = useState("");
  const [scope, setScope] = useState("");
  const [events, setEvents] = useState<WebhookEventType[]>(["message.received"]);
  const qc = useQueryClient();
  const chosen = options.find((o) => o.value === scope) ?? options[0];
  const create = useMutation({
    mutationFn: () =>
      api<CreateWebhookResponse>("/v1/webhooks", {
        method: "POST",
        body: { url: url.trim(), scope_type: chosen!.scope_type, scope_id: chosen!.scope_id, events },
      }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: keys.credentials }),
  });
  // Cleared once the dialog has closed, so it does not change while fading out.
  const reset = () => {
    create.reset();
    setUrl("");
  };
  const close = onClose;
  const created = create.data;
  return (
    <Dialog
      open={open}
      onClose={close}
      onClosed={reset}
      title={created ? "Webhook created" : "New webhook"}
      footer={
        created ? (
          <Button variant="primary" onClick={close}>
            Done
          </Button>
        ) : (
          <>
            <Button onClick={close}>Cancel</Button>
            <Button
              variant="primary"
              busy={create.isPending}
              disabled={!url.trim() || !chosen || events.length === 0}
              onClick={() => create.mutate()}
            >
              Create
            </Button>
          </>
        )
      }
    >
      {created ? (
        <>
          <SecretField label="Signing secret" value={created.signing_secret} />
          <Notice tone="warn">Copy it now. It will not be shown again.</Notice>
          <p className="text-sm text-muted">
            Check each call: compute HMAC-SHA256 with this secret over <code className="font-mono">{"<t>.<body>"}</code>, where t comes
            from the <code className="font-mono">Flaremail-Signature: t=…,v1=…</code> header, and compare it with v1.
          </p>
        </>
      ) : (
        <>
          <Field label="URL" hint="Must use https.">
            <Input type="url" value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://example.com/hooks/mail" />
          </Field>
          <Select
            label="Scope"
            value={chosen?.value ?? null}
            onValueChange={setScope}
            items={options.map((o) => ({ value: o.value, label: o.label }))}
          />
          <CheckboxList
            legend="Events"
            value={events}
            onValueChange={setEvents}
            options={WEBHOOK_EVENT_TYPES.map((e) => ({ value: e, label: EVENT_LABELS[e], hint: e }))}
          />
          {create.error && <ErrorBox error={create.error} />}
        </>
      )}
    </Dialog>
  );
}
