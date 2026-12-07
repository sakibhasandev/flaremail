import { useState } from "react";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { Ban, Filter, ShieldCheck } from "../../components/icons";
import type { SenderAction, SenderRule } from "@flaremail/api";
import { api } from "../../lib/api";
import { mbPath, meQuery, sendersQuery } from "../../lib/queries";
import { relativeTime } from "../../lib/format";
import { Button, Card, EmptyState, ErrorBox, Field, Form, IconTile, Input, Item, ItemList, Loading, PageHeader, Select, useToast } from "../../components/ui";

export const Route = createFileRoute("/settings/filters")({
  validateSearch: (s: Record<string, unknown>): { mailbox?: string } => ({
    mailbox: typeof s.mailbox === "string" ? s.mailbox : undefined,
  }),
  component: SenderLists,
});

function SenderLists() {
  const { data: me } = useSuspenseQuery(meQuery);
  const search = Route.useSearch();
  const navigate = useNavigate();
  const mailboxId = me.mailboxes.find((m) => m.id === search.mailbox)?.id ?? me.mailboxes[0]?.id;
  if (!mailboxId) {
    return (
      <>
        <PageHeader title="Sender lists" />
        <EmptyState title="No mailboxes">Sender lists belong to a mailbox, and you have none yet.</EmptyState>
      </>
    );
  }
  return (
    <>
      <PageHeader
        title="Sender lists"
        description="Mail from blocked senders goes to Junk. Mail from allowed senders always reaches the Inbox, even when it fails sender checks. Use a whole domain as @example.com."
        actions={
          me.mailboxes.length > 1 && (
            <Select
              aria-label="Mailbox"
              className="w-56"
              value={mailboxId}
              onValueChange={(v) => void navigate({ to: "/settings/filters", search: { mailbox: v } })}
              items={me.mailboxes.map((m) => ({ value: m.id, label: m.display_name }))}
            />
          )
        }
      />
      <Rules key={mailboxId} mailboxId={mailboxId} />
    </>
  );
}

function Rules({ mailboxId }: { mailboxId: string }) {
  const list = useQuery(sendersQuery(mailboxId));
  const [pattern, setPattern] = useState("");
  const [action, setAction] = useState<SenderAction>("block");
  const qc = useQueryClient();
  const toast = useToast();
  const refresh = () => void qc.invalidateQueries({ queryKey: sendersQuery(mailboxId).queryKey });
  const add = useMutation({
    mutationFn: () => api<SenderRule>(`${mbPath(mailboxId)}/senders`, { method: "POST", body: { pattern: pattern.trim(), action } }),
    onSuccess: () => {
      setPattern("");
      refresh();
    },
  });
  const remove = useMutation({
    mutationFn: (p: string) => api(`${mbPath(mailboxId)}/senders/${encodeURIComponent(p)}`, { method: "DELETE" }),
    onSuccess: refresh,
    onError: (e) => toast.error(e),
  });
  return (
    <div className="flex flex-col gap-4">
      <Card className="p-4">
        <Form
          className="flex flex-wrap items-end gap-3"
          onSubmit={() => {
            if (pattern.trim()) add.mutate();
          }}
        >
          <Field label="Sender" className="min-w-64 flex-1">
            <Input placeholder="someone@example.com or @example.com" value={pattern} onChange={(e) => setPattern(e.target.value)} />
          </Field>
          <Select<SenderAction>
            label="Action"
            className="w-56"
            value={action}
            onValueChange={setAction}
            items={[
              { value: "block", label: "Block: send to Junk" },
              { value: "allow", label: "Allow: keep out of Junk" },
            ]}
          />
          <Button type="submit" variant="primary" busy={add.isPending} disabled={!pattern.trim()}>
            Add
          </Button>
        </Form>
        {add.error && (
          <div className="mt-3">
            <ErrorBox error={add.error} />
          </div>
        )}
      </Card>
      {list.isPending ? (
        <Loading />
      ) : list.isError ? (
        <ErrorBox error={list.error} />
      ) : list.data.length === 0 ? (
        <Card>
          <EmptyState icon={<Filter className="size-8" />} title="No senders listed">
            You can also block a sender from a message's menu, or allow one with Not junk.
          </EmptyState>
        </Card>
      ) : (
        <ItemList label="Listed senders">
          {list.data.map((r) => (
            <Item
              key={r.pattern}
              leading={
                <IconTile tone={r.action === "block" ? "danger" : "ok"}>{r.action === "block" ? <Ban /> : <ShieldCheck />}</IconTile>
              }
              title={<span className="font-mono text-[13px] break-all">{r.pattern}</span>}
              details={[r.action === "block" ? "Blocked: goes to Junk" : "Allowed: kept out of Junk", `Added ${relativeTime(r.created_at)}`]}
              trailing={
                <Button size="sm" variant="ghost" busy={remove.isPending && remove.variables === r.pattern} onClick={() => remove.mutate(r.pattern)}>
                  Remove
                </Button>
              }
            />
          ))}
        </ItemList>
      )}
    </div>
  );
}
