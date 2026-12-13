import { useState } from "react";
import { useQuery, useSuspenseQuery } from "@tanstack/react-query";
import { ExternalLink, KeyRound } from "./icons";
import type { CreateApiKeyResponse, Permission } from "@flaremail/api";
import { useCreateCredential, useDeleteCredential } from "../lib/credentials";
import { apiKeysQuery, meQuery } from "../lib/queries";
import { relativeTime } from "../lib/format";
import { scopeLabel, useScopeOptions } from "../lib/scopes";
import {
  Badge,
  Button,
  CheckboxList,
  Dialog,
  EmptyState,
  ErrorBox,
  Field,
  IconTile,
  Input,
  Item,
  ItemList,
  LinkButton,
  Notice,
  PageHeader,
  QueryList,
  SecretField,
  Select,
  useConfirm,
} from "./ui";

/** The person's API keys. A key may cover several mailboxes, so every mailbox's settings show them all. */
export function ApiKeys() {
  // AI agents' keys are under Admin → AI agents.
  const list = useQuery({ ...apiKeysQuery, select: (keys) => keys.filter((k) => k.kind !== "mcp") });
  const options = useScopeOptions();
  const [creating, setCreating] = useState(false);
  const confirm = useConfirm();
  const revoke = useDeleteCredential("api-keys", "API key revoked.");
  const { data: me } = useSuspenseQuery(meQuery);
  return (
    <>
      <PageHeader
        title="API keys"
        description={
          <>
            Let your own programs read and send mail through the flaremail API. Keys work on the API hostname
            {me.api_url && (
              <>
                , <code className="font-mono break-all">{me.api_url}</code>
              </>
            )}
            , not on this web address.
          </>
        }
        actions={
          <>
            <ApiReferenceLink apiUrl={me.api_url} />
            <Button variant="primary" onClick={() => setCreating(true)} disabled={options.length === 0}>
              New API key
            </Button>
          </>
        }
      />
      <QueryList
        query={list}
        empty={
          <EmptyState icon={<KeyRound className="size-8" />} title="No API keys">
            Create a key for each program, with only the permissions it needs.
          </EmptyState>
        }
      >
        {(items) => (
          <ItemList label="API keys">
            {items.map((k) => (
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
      </QueryList>
      <CreateKeyDialog open={creating} onClose={() => setCreating(false)} />
    </>
  );
}

/** The API reference on the API hostname, where its "Test request" works with an API key. */
function apiReferenceUrl(apiUrl: string | null): string {
  return `${apiUrl ?? ""}/docs/`;
}

function ApiReferenceLink({ apiUrl }: { apiUrl: string | null }) {
  return (
    <LinkButton href={apiReferenceUrl(apiUrl)} target="_blank" rel="noopener noreferrer">
      API reference
      <ExternalLink className="size-3.5" aria-hidden />
    </LinkButton>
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
  const { data: me } = useSuspenseQuery(meQuery);
  const [label, setLabel] = useState("");
  const [scope, setScope] = useState("");
  const [perms, setPerms] = useState<Permission[]>(["read"]);
  const chosen = options.find((o) => o.value === scope) ?? options[0];
  const create = useCreateCredential<CreateApiKeyResponse>("api-keys", () => ({
    label: label.trim(),
    scope_type: chosen!.scope_type,
    scope_id: chosen!.scope_id,
    permissions: perms,
  }));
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
            Send it as <code className="font-mono">Authorization: Bearer {created.key.slice(0, 8)}…</code> to{" "}
            {me.api_url ? <code className="font-mono break-all">{me.api_url}</code> : "the API hostname"}, for example{" "}
            <code className="font-mono">GET /v1/me</code>. The{" "}
            <a
              href={apiReferenceUrl(me.api_url)}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-0.5 font-medium text-accent underline"
            >
              API reference
              <ExternalLink className="size-3.5" aria-hidden />
            </a>{" "}
            lists every endpoint, and you can try them there with this key.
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
