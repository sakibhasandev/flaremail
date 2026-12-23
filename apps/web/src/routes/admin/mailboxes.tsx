import { useState } from "react";
import { createFileRoute } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { Inbox, X } from "../../components/icons";
import type { Address, CreateMailboxRequest, Domain, Mailbox, MailboxDetail, UpdateMailboxRequest, User } from "@flaremail/api";
import { api } from "../../lib/api";
import { addressesQuery, adminMailboxesQuery, domainsQuery, keys, mailboxDetailQuery, meQuery, useRefreshAdmin, usersQuery } from "../../lib/queries";
import { formatBytes } from "../../lib/format";
import { AiSwitches } from "../../components/AiFeatures";
import { MailboxPicture } from "../../components/MailboxPicture";
import {
  Avatar,
  Badge,
  Button,
  CheckboxList,
  Dialog,
  EmptyState,
  ErrorBox,
  Field,
  Form,
  IconButton,
  Input,
  Item,
  ItemList,
  Loading,
  PageHeader,
  QueryList,
  Select,
  useConfirm,
  useToast,
} from "../../components/ui";

export const Route = createFileRoute("/admin/mailboxes")({
  component: Mailboxes,
});

function Mailboxes() {
  const list = useQuery(adminMailboxesQuery);
  const domains = useQuery(domainsQuery);
  const [creating, setCreating] = useState(false);
  const [editing, setEditing] = useState<Mailbox | null>(null);
  return (
    <>
      <PageHeader
        title="Mailboxes"
        description="A mailbox holds mail. It can have several addresses, and several people can open it."
        actions={
          <Button variant="primary" onClick={() => setCreating(true)} disabled={!domains.data?.length}>
            New mailbox
          </Button>
        }
      />
      <QueryList
        query={list}
        empty={
          <EmptyState icon={<Inbox className="size-8" />} title="No mailboxes yet">
            {domains.data?.length ? "Create one to start receiving mail." : "Add a domain first."}
          </EmptyState>
        }
      >
        {(items) => (
          <ItemList label="Mailboxes">
            {items.map((m) => (
              <Item
                key={m.id}
                onOpen={() => setEditing(m)}
                openLabel={`Edit ${m.display_name}`}
                leading={<Avatar name={m.display_name} picture={m.picture} />}
                title={
                  <>
                    {m.display_name}
                    {m.status !== "active" && <Badge tone="danger">Disabled</Badge>}
                  </>
                }
                details={[
                  <span key="addresses" className="break-all">
                    {m.addresses[0]}
                    {m.addresses.length > 1 && ` and ${m.addresses.length - 1} more`}
                  </span>,
                  m.daily_send_limit === 0 ? "Receives only" : `Sends up to ${m.daily_send_limit.toLocaleString()} a day`,
                  m.quota_bytes ? `${formatBytes(m.quota_bytes)} quota` : null,
                  m.ai.spam_filter ? "Spam filter on" : null,
                  m.ai.smart_tabs ? "Smart tabs on" : null,
                  m.ai.key_details ? "Key details on" : null,
                  m.ai.summaries ? "Summaries on" : null,
                  m.ai.writing_help ? "Writing help on" : null,
                  m.ai.semantic_search ? "Search by meaning on" : null,
                  m.ai.assistant ? "Ask your inbox on" : null,
                ]}
              />
            ))}
          </ItemList>
        )}
      </QueryList>
      {creating && <CreateMailboxDialog domains={domains.data ?? []} onClose={() => setCreating(false)} />}
      {editing && <EditMailboxDialog mailbox={editing} domains={domains.data ?? []} onClose={() => setEditing(null)} />}
    </>
  );
}

/** Owners pick from every person; domain admins can only add themselves, since they cannot list people. */
function UserPicker({ value, onChange }: { value: string[]; onChange: (ids: string[]) => void }) {
  const { data: me } = useSuspenseQuery(meQuery);
  const users = useQuery({ ...usersQuery, enabled: me.is_owner });
  const list: Pick<User, "id" | "email" | "role">[] = me.is_owner ? (users.data ?? []) : me.user ? [me.user] : [];
  if (me.is_owner && users.isPending) return <Loading />;
  return (
    <CheckboxList
      legend="People who can open it"
      value={value}
      onValueChange={onChange}
      options={list.map((u) => ({
        value: u.id,
        label: (
          <>
            {u.email} {u.id === me.user?.id && <span className="text-muted">(you)</span>}
          </>
        ),
      }))}
    >
      {me.is_owner && list.length <= 1 && <p className="text-xs text-muted">Add more people under People.</p>}
    </CheckboxList>
  );
}

function AddressInput({
  domains,
  local,
  domain,
  onLocal,
  onDomain,
  label = "Address",
}: {
  domains: Domain[];
  local: string;
  domain: string;
  onLocal: (v: string) => void;
  onDomain: (v: string) => void;
  label?: string;
}) {
  return (
    <Field label={label}>
      <div className="flex items-center gap-1.5">
        <Input value={local} onChange={(e) => onLocal(e.target.value.trim())} placeholder="name" className="flex-1" />
        <span className="text-muted">@</span>
        <Select
          aria-label="Domain"
          className="flex-1"
          value={domain || null}
          onValueChange={onDomain}
          items={domains.map((d) => ({ value: d.name, label: d.name }))}
        />
      </div>
    </Field>
  );
}

function CreateMailboxDialog({ domains, onClose }: { domains: Domain[]; onClose: () => void }) {
  const { data: me } = useSuspenseQuery(meQuery);
  const [name, setName] = useState("");
  const [local, setLocal] = useState("");
  const [domain, setDomain] = useState(domains[0]?.name ?? "");
  const [userIds, setUserIds] = useState<string[]>(me.user ? [me.user.id] : []);
  const refresh = useRefreshAdmin();
  const toast = useToast();
  const create = useMutation({
    mutationFn: () => {
      const body: CreateMailboxRequest = { display_name: name.trim(), address: `${local}@${domain}`, user_ids: userIds };
      return api<Mailbox>("/v1/mailboxes", { method: "POST", body });
    },
    onSuccess: (m) => {
      refresh();
      toast.info(`Created ${m.addresses[0]}.`);
      onClose();
    },
  });
  return (
    <Dialog
      open
      onClose={onClose}
      title="New mailbox"
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" busy={create.isPending} disabled={!name.trim() || !local || !domain} onClick={() => create.mutate()}>
            Create
          </Button>
        </>
      }
    >
      <Field label="Name" hint="Shown as the sender name, such as “Alice Smith” or “Support”.">
        <Input value={name} onChange={(e) => setName(e.target.value)} maxLength={200} />
      </Field>
      <AddressInput domains={domains} local={local} domain={domain} onLocal={setLocal} onDomain={setDomain} />
      <UserPicker value={userIds} onChange={setUserIds} />
      {create.error && <ErrorBox error={create.error} />}
    </Dialog>
  );
}

function EditMailboxDialog({ mailbox, domains, onClose }: { mailbox: Mailbox; domains: Domain[]; onClose: () => void }) {
  const detail = useQuery(mailboxDetailQuery(mailbox.id));
  return (
    <Dialog open onClose={onClose} title={mailbox.display_name} wide>
      {detail.isPending ? (
        <Loading />
      ) : detail.isError ? (
        <ErrorBox error={detail.error} />
      ) : (
        <EditMailboxForm detail={detail.data} domains={domains} onClose={onClose} />
      )}
    </Dialog>
  );
}

function EditMailboxForm({ detail, domains, onClose }: { detail: MailboxDetail; domains: Domain[]; onClose: () => void }) {
  const { data: me } = useSuspenseQuery(meQuery);
  const [name, setName] = useState(detail.display_name);
  const [status, setStatus] = useState(detail.status);
  const [quotaMb, setQuotaMb] = useState(detail.quota_bytes ? String(Math.round(detail.quota_bytes / 1024 / 1024)) : "");
  const [limit, setLimit] = useState(String(detail.daily_send_limit));
  const [userIds, setUserIds] = useState(detail.user_ids);
  const [ai, setAi] = useState(detail.ai);
  const qc = useQueryClient();
  const refreshAdmin = useRefreshAdmin();
  const toast = useToast();
  const confirm = useConfirm();
  const refresh = () => {
    refreshAdmin();
    void qc.invalidateQueries({ queryKey: keys.mailbox(detail.id) });
  };
  const save = useMutation({
    mutationFn: () => {
      const body: UpdateMailboxRequest = {
        display_name: name.trim(),
        status,
        quota_bytes: quotaMb.trim() ? Math.round(Number(quotaMb) * 1024 * 1024) : null,
        daily_send_limit: Number(limit),
        // Domain admins cannot see everyone who has access, so they leave the list alone.
        user_ids: me.is_owner ? userIds : undefined,
        ai,
      };
      return api<Mailbox>(`/v1/mailboxes/${detail.id}`, { method: "PATCH", body });
    },
    onSuccess: () => {
      refresh();
      toast.info("Mailbox saved.");
      onClose();
    },
  });
  const remove = useMutation({
    mutationFn: () => api(`/v1/mailboxes/${detail.id}`, { method: "DELETE" }),
    onSuccess: () => {
      refresh();
      toast.info(`Deleted ${detail.display_name}.`);
      onClose();
    },
    onError: (e) => toast.error(e),
  });
  const quotaInvalid = quotaMb.trim() !== "" && !(Number(quotaMb) > 0);
  const limitInvalid = !(limit.trim() !== "" && Number.isInteger(Number(limit)) && Number(limit) >= 0 && Number(limit) <= 100000);
  const u = detail.usage;
  return (
    <>
      <div className="grid grid-cols-3 gap-3 text-sm">
        <Usage label="Stored" value={`${formatBytes(u.storage_bytes)}${detail.quota_bytes ? ` of ${formatBytes(detail.quota_bytes)}` : ""}`} />
        <Usage label="Messages" value={u.message_count.toLocaleString()} />
        <Usage label="Sent today" value={`${u.sends_today} of ${detail.daily_send_limit}`} />
      </div>
      <MailboxPicture mailbox={detail} />
      <Field label="Name">
        <Input value={name} onChange={(e) => setName(e.target.value)} maxLength={200} />
      </Field>
      <div className="grid grid-cols-3 gap-3">
        <Select<Mailbox["status"]>
          label="Status"
          value={status}
          onValueChange={setStatus}
          items={[
            { value: "active", label: "Active" },
            { value: "disabled", label: "Disabled: refuse mail" },
          ]}
        />
        <Field label="Quota (MB)" hint="Blank for none." invalid={quotaInvalid}>
          <Input inputMode="numeric" value={quotaMb} onChange={(e) => setQuotaMb(e.target.value)} />
        </Field>
        <Field label="Sends a day" hint="Counted per recipient. 0 lets the mailbox only receive." invalid={limitInvalid}>
          <Input inputMode="numeric" value={limit} onChange={(e) => setLimit(e.target.value)} />
        </Field>
      </div>
      {me.is_owner && <UserPicker value={userIds} onChange={setUserIds} />}
      <div className="flex flex-col gap-2">
        <h3 className="text-[13px] font-medium">AI</h3>
        <AiSwitches value={ai} onChange={setAi} className="rounded-md border border-line" />
        <p className="text-xs text-muted">
          Runs on Workers AI, billed to this deployment&rsquo;s Cloudflare account. People who open the mailbox see what is on in Settings.
        </p>
      </div>
      <Addresses mailbox={detail} domains={domains} />
      {save.error && <ErrorBox error={save.error} />}
      <div className="flex justify-end gap-2 border-t border-line pt-4">
        <Button
          variant="danger"
          className="mr-auto"
          busy={remove.isPending}
          onClick={async () => {
            const ok = await confirm({
              title: `Delete ${detail.display_name}?`,
              description: `All ${u.message_count.toLocaleString()} of its messages are deleted too. This cannot be undone.`,
              typeToConfirm: detail.display_name,
              confirmLabel: "Delete mailbox",
              danger: true,
            });
            if (ok) remove.mutate();
          }}
        >
          Delete mailbox
        </Button>
        <Button onClick={onClose}>Cancel</Button>
        <Button variant="primary" busy={save.isPending} disabled={!name.trim() || quotaInvalid || limitInvalid} onClick={() => save.mutate()}>
          Save
        </Button>
      </div>
    </>
  );
}

function Usage({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-md bg-subtle px-3 py-2">
      <p className="text-xs text-muted">{label}</p>
      <p className="font-medium">{value}</p>
    </div>
  );
}

function Addresses({ mailbox, domains }: { mailbox: MailboxDetail; domains: Domain[] }) {
  const list = useQuery(addressesQuery({ mailbox: mailbox.id }));
  const [local, setLocal] = useState("");
  const [domain, setDomain] = useState(domains[0]?.name ?? "");
  const refresh = useRefreshAdmin();
  const toast = useToast();
  const confirm = useConfirm();
  const add = useMutation({
    mutationFn: () => api<Address>("/v1/addresses", { method: "POST", body: { address: `${local}@${domain}`, mailbox_ids: [mailbox.id] } }),
    onSuccess: () => {
      setLocal("");
      refresh();
    },
  });
  const remove = useMutation({
    mutationFn: (a: Address) =>
      a.mailbox_ids.length > 1
        ? api(`/v1/addresses/${a.id}`, { method: "PATCH", body: { mailbox_ids: a.mailbox_ids.filter((x) => x !== mailbox.id) } })
        : api(`/v1/addresses/${a.id}`, { method: "DELETE" }),
    onSuccess: refresh,
    onError: (e) => toast.error(e),
  });
  const items = list.data ?? [];
  return (
    <div className="flex flex-col gap-2">
      <h3 className="text-[13px] font-medium">Addresses</h3>
      {list.isPending ? (
        <Loading />
      ) : (
        <ul className="flex flex-col divide-y divide-line rounded-md border border-line">
          {items.map((a) => (
            <li key={a.id} className="flex items-center gap-2 px-3 py-1.5">
              <span className="flex-1 font-mono text-[13px]">{a.address}</span>
              {a.mailbox_ids.length > 1 && <Badge>shared with {a.mailbox_ids.length - 1} more</Badge>}
              <IconButton
                label={`Remove ${a.address}`}
                disabled={items.length <= 1}
                // Stays hoverable while disabled, so the tooltip can say why.
                focusableWhenDisabled
                tooltip={items.length <= 1 ? "A mailbox needs at least one address." : `Remove ${a.address}`}
                onClick={async () => {
                  const ok = await confirm({
                    title: `Remove ${a.address}?`,
                    description: "Mail to it will be refused.",
                    confirmLabel: "Remove address",
                    danger: true,
                  });
                  if (ok) remove.mutate(a);
                }}
              >
                <X className="size-4" />
              </IconButton>
            </li>
          ))}
        </ul>
      )}
      <Form
        className="flex items-end gap-2"
        onSubmit={() => {
          if (local && domain) add.mutate();
        }}
      >
        <div className="flex-1">
          <AddressInput domains={domains} local={local} domain={domain} onLocal={setLocal} onDomain={setDomain} label="Add an address" />
        </div>
        <Button type="submit" busy={add.isPending} disabled={!local || !domain}>
          Add
        </Button>
      </Form>
      {add.error && <ErrorBox error={add.error} />}
    </div>
  );
}
