// Admin → AI agents: an admin connects Claude or another AI agent to a mailbox they
// administer, with an agent key for flaremail's MCP server (docs/ai-features.md, 4.12).
// Only admins do this, since the mailbox's mail goes to the agent's own service.

import { useState } from "react";
import { createFileRoute } from "@tanstack/react-router";
import { useQuery, useSuspenseQuery } from "@tanstack/react-query";
import { MCP_PATH, type ApiKey, type CreateApiKeyResponse, type Permission } from "@flaremail/api";
import { AgentPermissions } from "../../components/AgentPermissions";
import { Bot } from "../../components/icons";
import { useCreateCredential, useDeleteCredential } from "../../lib/credentials";
import { adminMailboxesQuery, apiKeysQuery, meQuery } from "../../lib/queries";
import { relativeTime } from "../../lib/format";
import {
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
  Notice,
  PageHeader,
  QueryList,
  SecretField,
  Select,
  useConfirm,
} from "../../components/ui";

export const Route = createFileRoute("/admin/agents")({
  component: Agents,
});

const isAgentKey = (k: ApiKey) => k.kind === "mcp";

function Agents() {
  const list = useQuery({ ...apiKeysQuery, select: (keys) => keys.filter(isAgentKey) });
  const mailboxes = useQuery(adminMailboxesQuery);
  const [connecting, setConnecting] = useState(false);
  const confirm = useConfirm();
  const disconnect = useDeleteCredential("api-keys", "Agent disconnected.");
  const mailboxLabel = (id: string | null) => {
    const m = mailboxes.data?.find((x) => x.id === id);
    return m ? (m.addresses[0] ?? m.display_name) : id;
  };
  return (
    <>
      <PageHeader
        title="AI agents"
        description="Let Claude or another AI agent search, read and organize a mailbox's mail, and send from it if you allow, through flaremail's MCP server. The mail it reads goes to the agent's own service, outside this Cloudflare account. Everyone who opens the mailbox sees the agents connected to it, under Settings → AI."
        actions={
          <Button variant="primary" onClick={() => setConnecting(true)} disabled={!mailboxes.data?.length}>
            Connect an agent
          </Button>
        }
      />
      <QueryList
        query={list}
        empty={
          <EmptyState icon={<Bot className="size-8" />} title="No AI agents">
            Each agent gets a key of its own for one mailbox, which you can disconnect at any time.
          </EmptyState>
        }
      >
        {(items) => (
          <ItemList label="AI agents">
            {items.map((k) => (
              <Item
                key={k.id}
                leading={
                  <IconTile tone={k.permissions.includes("send") ? "warn" : "accent"}>
                    <Bot />
                  </IconTile>
                }
                title={
                  <>
                    {k.label}
                    <AgentPermissions permissions={k.permissions} />
                  </>
                }
                details={[
                  <span key="mailbox" className="break-all">
                    {mailboxLabel(k.scope_id)}
                  </span>,
                  `Connected ${relativeTime(k.created_at)}`,
                  k.last_used_at ? `Last used ${relativeTime(k.last_used_at)}` : "Never used",
                ]}
                trailing={
                  <Button
                    size="sm"
                    variant="danger"
                    onClick={async () => {
                      const ok = await confirm({
                        title: `Disconnect “${k.label}”?`,
                        description: "Its key stops working at once, and the agent can no longer reach the mailbox.",
                        confirmLabel: "Disconnect",
                        danger: true,
                      });
                      if (ok) disconnect.mutate(k.id);
                    }}
                  >
                    Disconnect
                  </Button>
                }
              />
            ))}
          </ItemList>
        )}
      </QueryList>
      <ConnectDialog open={connecting} onClose={() => setConnecting(false)} />
    </>
  );
}

const EXTRA: { value: Permission; label: string; hint: string }[] = [
  {
    value: "manage",
    label: "Organize and write drafts",
    hint: "Mark messages read or starred, move them between folders, and save drafts for someone to check and send. It cannot delete mail.",
  },
  {
    value: "send",
    label: "Send mail",
    hint: "Send from the mailbox's addresses, within its daily limit. An email can try to talk an agent into sending, so leave this off unless the agent needs it.",
  },
];

function ConnectDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { data: me } = useSuspenseQuery(meQuery);
  const mailboxes = useQuery(adminMailboxesQuery);
  const [label, setLabel] = useState("Claude");
  const [mailboxId, setMailboxId] = useState("");
  const [extra, setExtra] = useState<Permission[]>([]);
  const chosen = mailboxes.data?.find((m) => m.id === mailboxId) ?? mailboxes.data?.[0];
  const create = useCreateCredential<CreateApiKeyResponse>("api-keys", () => ({
    label: label.trim(),
    kind: "mcp",
    scope_type: "mailbox",
    scope_id: chosen!.id,
    permissions: ["read", ...extra],
  }));
  // Cleared once the dialog has closed, so it does not change while fading out.
  const reset = () => {
    create.reset();
    setLabel("Claude");
    setExtra([]);
  };
  const created = create.data;
  return (
    <Dialog
      open={open}
      onClose={onClose}
      onClosed={reset}
      title={created ? "Connect your agent" : "Connect an AI agent"}
      footer={
        created ? (
          <Button variant="primary" onClick={onClose}>
            Done
          </Button>
        ) : (
          <>
            <Button onClick={onClose}>Cancel</Button>
            <Button variant="primary" busy={create.isPending} disabled={!label.trim() || !chosen} onClick={() => create.mutate()}>
              Create key
            </Button>
          </>
        )
      }
    >
      {created ? (
        <ConnectSteps apiUrl={me.api_url} agentKey={created.key} />
      ) : (
        <>
          <Field label="Name">
            <Input value={label} onChange={(e) => setLabel(e.target.value)} maxLength={100} placeholder="Claude" />
          </Field>
          <Select
            label="Mailbox"
            hint="The one mailbox the agent can reach."
            value={chosen?.id ?? null}
            onValueChange={setMailboxId}
            items={(mailboxes.data ?? []).map((m) => ({ value: m.id, label: `${m.display_name} (${m.addresses[0] ?? m.id})` }))}
          />
          <CheckboxList legend="What it may do" value={extra} onValueChange={setExtra} options={EXTRA}>
            <p className="text-xs text-muted">It can always search and read the mailbox&rsquo;s mail.</p>
          </CheckboxList>
          {create.error && <ErrorBox error={create.error} />}
        </>
      )}
    </Dialog>
  );
}

/** The key, once, and how to give it to Claude, Claude Code or another agent. */
function ConnectSteps({ apiUrl, agentKey }: { apiUrl: string | null; agentKey: string }) {
  const url = `${apiUrl ?? "https://<API hostname>"}${MCP_PATH}`;
  return (
    <>
      <SecretField label="Agent key" value={agentKey} />
      <Notice tone="warn">Copy it now. It will not be shown again.</Notice>
      {apiUrl ? (
        <SecretField label="Server URL" value={url} />
      ) : (
        <p className="text-sm text-muted">
          <span className="font-medium text-fg">Server URL</span>: <code className="font-mono">{MCP_PATH}</code> on this deployment&rsquo;s
          API hostname, which is its <code className="font-mono">workers.dev</code> address or a custom domain you gave the API.
        </p>
      )}
      <div className="flex flex-col gap-2 text-sm text-muted">
        <p>
          <span className="font-medium text-fg">Claude</span> (web, desktop and mobile): add a custom connector with the server URL, and under
          Request headers give <code className="font-mono">authorization</code> the value{" "}
          <code className="font-mono break-all">Bearer {agentKey.slice(0, 8)}…</code>, with the whole key.
        </p>
        <p>
          <span className="font-medium text-fg">Claude Code</span>: run this command.
        </p>
      </div>
      <SecretField label="Command" value={`claude mcp add --transport http flaremail ${url} --header "Authorization: Bearer ${agentKey}"`} />
      <p className="text-sm text-muted">
        Other agents connect the same way: any MCP client that speaks Streamable HTTP, with the key as{" "}
        <code className="font-mono">Authorization: Bearer …</code>.
      </p>
    </>
  );
}
