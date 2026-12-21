import { useState } from "react";
import { createFileRoute, redirect } from "@tanstack/react-router";
import { useMutation, useQuery, useSuspenseQuery } from "@tanstack/react-query";
import { AlertTriangle, Users } from "../../components/icons";
import type { CreateUserRequest, Role, UpdateUserRequest, User } from "@flaremail/api";
import { api } from "../../lib/api";
import { adminMailboxesQuery, domainsQuery, meQuery, setupQuery, useRefreshAdmin, usersQuery } from "../../lib/queries";
import { relativeTime } from "../../lib/format";
import {
  Avatar,
  Badge,
  Button,
  CheckboxList,
  Dialog,
  EmptyState,
  ErrorBox,
  Field,
  Input,
  Item,
  ItemList,
  Notice,
  PageHeader,
  QueryList,
  Select,
  Tip,
  useConfirm,
  useToast,
} from "../../components/ui";

export const Route = createFileRoute("/admin/users")({
  beforeLoad: async ({ context }) => {
    const me = await context.queryClient.ensureQueryData(meQuery);
    if (!me.is_owner) throw redirect({ to: "/admin/domains" });
  },
  component: People,
});

const ROLE_LABELS: Record<Role, string> = { owner: "Owner", domain_admin: "Domain admin", member: "Member" };

function People() {
  const { data: me } = useSuspenseQuery(meQuery);
  const list = useQuery(usersQuery);
  const managed = useQuery(setupQuery).data?.access.managed_policy ?? false;
  const mailboxes = useQuery(adminMailboxesQuery);
  const [editing, setEditing] = useState<User | "new" | null>(null);
  const mailboxName = (id: string) => mailboxes.data?.find((m) => m.id === id)?.display_name ?? id;
  return (
    <>
      <PageHeader
        title="People"
        description={
          managed ? (
            <>
              Who can sign in to the web inbox, and which mailboxes they can open. flaremail adds and removes them in the Cloudflare Access
              policy too.
            </>
          ) : (
            <>
              Who can sign in to the web inbox, and which mailboxes they can open. Also add each person's address to the Access policy of
              the web hostname in Cloudflare Zero Trust, or Access will not let them in.
            </>
          )
        }
        actions={
          <Button variant="primary" onClick={() => setEditing("new")}>
            Add person
          </Button>
        }
      />
      <QueryList
        query={list}
        empty={
          <EmptyState icon={<Users className="size-8" />} title="No people" />
        }
      >
        {(items) => (
          <ItemList label="People">
            {items.map((u) => (
              <Item
                key={u.id}
                onOpen={() => setEditing(u)}
                openLabel={`Edit ${u.email}`}
                leading={<Avatar name={u.email} />}
                title={
                  <>
                    <span className="break-all">{u.email}</span>
                    {u.id === me.user?.id && <span className="font-normal text-muted">(you)</span>}
                    <Badge tone={u.role === "owner" ? "accent" : u.role === "domain_admin" ? "warn" : "neutral"}>{ROLE_LABELS[u.role]}</Badge>
                    {u.sign_in_address_on_own_domain && (
                      <Tip label="Signs in with an address on one of this flaremail's domains. Open to see why that matters.">
                        <span className="inline-flex text-warn">
                          <AlertTriangle className="size-4" aria-label="Signs in with an address on one of these domains" />
                        </span>
                      </Tip>
                    )}
                  </>
                }
                details={[
                  u.mailbox_ids.length ? u.mailbox_ids.map(mailboxName).join(", ") : "No mailboxes",
                  u.last_sign_in_at ? `Signed in ${relativeTime(u.last_sign_in_at)}` : "Never signed in",
                ]}
              />
            ))}
          </ItemList>
        )}
      </QueryList>
      {editing && <UserDialog user={editing === "new" ? null : editing} onClose={() => setEditing(null)} />}
    </>
  );
}

function UserDialog({ user, onClose }: { user: User | null; onClose: () => void }) {
  const { data: me } = useSuspenseQuery(meQuery);
  const mailboxes = useQuery(adminMailboxesQuery);
  const domains = useQuery(domainsQuery);
  // The form starts from the person, or empty for a new one.
  const initial: Pick<User, "email" | "role" | "mailbox_ids" | "domain_ids"> = user ?? { email: "", role: "member", mailbox_ids: [], domain_ids: [] };
  const [email, setEmail] = useState(initial.email);
  const [role, setRole] = useState<Role>(initial.role);
  const [mailboxIds, setMailboxIds] = useState<string[]>(initial.mailbox_ids);
  const [domainIds, setDomainIds] = useState<string[]>(initial.domain_ids);
  const refresh = useRefreshAdmin();
  const toast = useToast();
  const confirm = useConfirm();
  const done = (text: string) => {
    refresh();
    toast.info(text);
    onClose();
  };
  const save = useMutation({
    mutationFn: () => {
      const domains = role === "domain_admin" ? domainIds : [];
      if (user) {
        const body: UpdateUserRequest = { role, mailbox_ids: mailboxIds, domain_ids: domains };
        return api<User>(`/v1/users/${user.id}`, { method: "PATCH", body });
      }
      const body: CreateUserRequest = { email: email.trim().toLowerCase(), role, mailbox_ids: mailboxIds, domain_ids: domains };
      return api<User>("/v1/users", { method: "POST", body });
    },
    onSuccess: (u) => done(user ? `Saved ${u.email}.` : `Added ${u.email}.`),
  });
  const remove = useMutation({
    mutationFn: () => api(`/v1/users/${user!.id}`, { method: "DELETE" }),
    onSuccess: () => done(`Removed ${user!.email}.`),
  });
  const self = user?.id === me.user?.id;
  return (
    <Dialog
      open
      onClose={onClose}
      title={user ? user.email : "Add person"}
      wide
      footer={
        <>
          {user && !self && (
            <Button
              variant="danger"
              className="mr-auto"
              busy={remove.isPending}
              onClick={async () => {
                const ok = await confirm({
                  title: `Remove ${user.email}?`,
                  description: "They can no longer sign in, and their app passwords stop working.",
                  confirmLabel: "Remove person",
                  danger: true,
                });
                if (ok) remove.mutate();
              }}
            >
              Remove
            </Button>
          )}
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" busy={save.isPending} disabled={!user && !email.trim()} onClick={() => save.mutate()}>
            {user ? "Save" : "Add"}
          </Button>
        </>
      }
    >
      {user?.sign_in_address_on_own_domain && (
        <Notice tone="warn">
          {user.email} is on one of this flaremail's domains. If Access lets people sign in with a one-time PIN sent by email, anyone who
          can read that mailbox can sign in as this person. Prefer an address on another domain, or another identity provider.
        </Notice>
      )}
      {!user && (
        <Field label="Email" hint="The address they sign in to Cloudflare Access with.">
          <Input type="email" value={email} onChange={(e) => setEmail(e.target.value)} />
        </Field>
      )}
      <Select<Role>
        label="Role"
        value={role}
        onValueChange={setRole}
        disabled={self}
        items={[
          { value: "member", label: "Member: opens the mailboxes below" },
          { value: "domain_admin", label: "Domain admin: also manages mailboxes and addresses on some domains" },
          { value: "owner", label: "Owner: manages everything" },
        ]}
      />
      {role === "domain_admin" && (
        <CheckboxList
          legend="Domains they administer"
          value={domainIds}
          onValueChange={setDomainIds}
          options={(domains.data ?? []).map((d) => ({ value: d.id, label: d.name }))}
        />
      )}
      <CheckboxList
        legend="Mailboxes they can open"
        value={mailboxIds}
        onValueChange={setMailboxIds}
        options={(mailboxes.data ?? []).map((m) => ({
          value: m.id,
          label: (
            <>
              {m.display_name} <span className="text-muted">{m.addresses[0]}</span>
            </>
          ),
        }))}
      >
        {(mailboxes.data ?? []).length === 0 && <p className="text-sm text-muted">No mailboxes yet.</p>}
      </CheckboxList>
      {save.error && <ErrorBox error={save.error} />}
      {remove.error && <ErrorBox error={remove.error} />}
    </Dialog>
  );
}
