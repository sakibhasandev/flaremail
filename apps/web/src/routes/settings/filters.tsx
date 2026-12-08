import { useState } from "react";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Ban, Filter, ShieldCheck } from "../../components/icons";
import type { SenderAction, SenderRule } from "@flaremail/api";
import { api } from "../../lib/api";
import { mbPath, sendersQuery } from "../../lib/queries";
import { relativeTime } from "../../lib/format";
import { MailboxPage, mailboxSearch } from "../../components/MailboxPage";
import { Button, Card, EmptyState, ErrorBox, Field, Form, IconTile, Input, Item, ItemList, QueryList, Select, useToast } from "../../components/ui";

export const Route = createFileRoute("/settings/filters")({
  validateSearch: mailboxSearch,
  component: SenderLists,
});

function SenderLists() {
  const search = Route.useSearch();
  const navigate = useNavigate();
  return (
    <MailboxPage
      title="Sender lists"
      description="Mail from blocked senders goes to Junk. Mail from allowed senders always reaches the Inbox, even when it fails sender checks. Use a whole domain as @example.com."
      none="Sender lists belong to a mailbox, and you have none yet."
      mailbox={search.mailbox}
      onPick={(v) => void navigate({ to: "/settings/filters", search: { mailbox: v } })}
    >
      {(mailboxId) => <Rules key={mailboxId} mailboxId={mailboxId} />}
    </MailboxPage>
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
      <QueryList
        query={list}
        empty={
          <EmptyState icon={<Filter className="size-8" />} title="No senders listed">
            You can also block a sender from a message's menu, or allow one with Not junk.
          </EmptyState>
        }
      >
        {(items) => (
          <ItemList label="Listed senders">
            {items.map((r) => (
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
      </QueryList>
    </div>
  );
}
