import { useState } from "react";
import { createFileRoute } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { KeyRound } from "../../components/icons";
import type { CreateApiKeyResponse, Permission } from "@flaremail/api";
import { api } from "../../lib/api";
import { apiKeysQuery, keys } from "../../lib/queries";
import { relativeTime } from "../../lib/format";
import { scopeLabel, useScopeOptions } from "../../lib/scopes";
import {
  Badge,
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
  useConfirm,
  useToast,
} from "../../components/ui";

export const Route = createFileRoute("/settings/api-keys")({
  component: ApiKeys,
});

function ApiKeys() {
  const list = useQuery(apiKeysQuery);
  const options = useScopeOptions();
  const [creating, setCreating] = useState(false);
  const qc = useQueryClient();
  const toast = useToast();
  const confirm = useConfirm();
  const revoke = useMutation({
    mutationFn: (id: string) => api(`/v1/api-keys/${id}`, { method: "DELETE" }),
    onSuccess: () => {
      toast.info("API key revoked.");
      void qc.invalidateQueries({ queryKey: keys.credentials });
    },
    onError: (e) => toast.error(e),
  });
  return (
    <>
      <PageHeader
        title="API keys"
        description="Let your own programs read and send mail through the flaremail API. Keys work on the API hostname, not on this web address."
        actions={
          <Button variant="primary" onClick={() => setCreating(true)} disabled={options.length === 0}>
            New API key
          </Button>
        }
      />
      {list.isPending ? (
        <Loading />
      ) : list.isError ? (
        <ErrorBox error={list.error} />
      ) : list.data.length === 0 ? (
        <Card>
          <EmptyState icon={<KeyRound className="size-8" />} title="No API keys">
            Create a key for each program, with only the permissions it needs.
          </EmptyState>
        </Card>
      ) : (
        <ItemList label="API keys">
          {list.data.map((k) => (
            <Item
              key={k.id}
              leading={
                <IconTile tone={k.permissions.includes("manage") ? "warn" : "accent"}>
                  <KeyRound />
                </IconTile>
              }
              title={
                <>
                  {k.label}
                  {k.permissions.map((p) => (
                    <Badge key={p} tone={p === "manage" ? "warn" : "neutral"}>
                      {PERMISSION_LABELS[p]}
                    </Badge>
                  ))}
                </>
              }
              details={[
                scopeLabel(options, k.scope_type, k.scope_id),
                `Created ${relativeTime(k.created_at)}`,
                k.last_used_at ? `Last used ${relativeTime(k.last_used_at)}` : "Never used",
              ]}
              trailing={
                <Button
                    size="sm"
                    variant="danger"
                    onClick={async () => {
                      const ok = await confirm({
                        title: `Revoke “${k.label}”?`,
                        description: "Programs using this key can no longer reach the API.",
                        confirmLabel: "Revoke key",
                        danger: true,
                      });
                      if (ok) revoke.mutate(k.id);
                    }}
                  >
                    Revoke
                  </Button>
              }
            />
          ))}
        </ItemList>
      )}
      <CreateKeyDialog open={creating} onClose={() => setCreating(false)} />
    </>
  );
}

const PERMISSION_LABELS: Record<Permission, string> = { read: "Read", send: "Send", manage: "Manage" };

const PERMISSIONS: { value: Permission; label: string; hint: string }[] = [
  { value: "read", label: "Read", hint: "Folders, messages and attachments." },
  { value: "send", label: "Send", hint: "Send mail from the mailbox's addresses." },
  { value: "manage", label: "Manage", hint: "Change flags, move and delete messages, folders, webhooks and settings." },
];

function CreateKeyDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const options = useScopeOptions();
  const [label, setLabel] = useState("");
  const [scope, setScope] = useState("");
  const [perms, setPerms] = useState<Permission[]>(["read"]);
  const qc = useQueryClient();
  const chosen = options.find((o) => o.value === scope) ?? options[0];
  const create = useMutation({
    mutationFn: () =>
      api<CreateApiKeyResponse>("/v1/api-keys", {
        method: "POST",
        body: { label: label.trim(), scope_type: chosen!.scope_type, scope_id: chosen!.scope_id, permissions: perms },
      }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: keys.credentials }),
  });
  // Cleared once the dialog has closed, so it does not change while fading out.
  const reset = () => {
    create.reset();
    setLabel("");
    setPerms(["read"]);
  };
  const close = onClose;
  const created = create.data;
  return (
    <Dialog
      open={open}
      onClose={close}
      onClosed={reset}
      title={created ? "Your API key" : "New API key"}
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
              disabled={!label.trim() || !chosen || perms.length === 0}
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
          <SecretField label="API key" value={created.key} />
          <Notice tone="warn">Copy it now. It will not be shown again.</Notice>
          <p className="text-sm text-muted">
            Send it as <code className="font-mono">Authorization: Bearer {created.key.slice(0, 8)}…</code> to the API hostname, for
            example <code className="font-mono">GET /v1/me</code>.
          </p>
        </>
      ) : (
        <>
          <Field label="Label">
            <Input value={label} onChange={(e) => setLabel(e.target.value)} maxLength={100} placeholder="CRM integration" />
          </Field>
          <Select
            label="Scope"
            hint="What the key can reach."
            value={chosen?.value ?? null}
            onValueChange={setScope}
            items={options.map((o) => ({ value: o.value, label: o.label }))}
          />
          <CheckboxList legend="Permissions" value={perms} onValueChange={setPerms} options={PERMISSIONS} />
          {create.error && <ErrorBox error={create.error} />}
        </>
      )}
    </Dialog>
  );
}
