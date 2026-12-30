import { useEffect, useRef, useState } from "react";
import { createFileRoute, useLocation } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Ban, ShieldCheck } from "../../../components/icons";
import type { SenderAction, SenderRule } from "@flaremail/api";
import { api } from "../../../lib/api";
import { filtersQuery, mbPath, sendersQuery } from "../../../lib/queries";
import { relativeTime } from "../../../lib/format";
import { FilterList } from "../../../components/filters/FilterList";
import { Button, Card, EmptyState, ErrorBox, Field, Form, IconTile, Input, Item, ItemList, PageHeader, QueryList, Section, Select, useToast } from "../../../components/ui";

export const Route = createFileRoute("/$mailboxId/settings/filters")({
  component: FiltersAndSenders,
});

function FiltersAndSenders() {
  const { mailboxId } = Route.useParams();
  const toSenders = useLocation({ select: (l) => l.hash === "senders" });
  const senders = useRef<HTMLDivElement>(null);
  const filtersLoaded = !useQuery(filtersQuery(mailboxId)).isPending;
  const loaded = !useQuery(sendersQuery(mailboxId)).isPending && filtersLoaded;
  // The router goes to the link's section as the page opens, and the filters that load after push it away.
  useEffect(() => {
    if (toSenders && loaded) senders.current?.scrollIntoView();
  }, [toSenders, loaded]);
  return (
    <>
      <PageHeader
        title="Filters and sender lists"
        description="What happens to mail as it arrives. Sender lists decide first whether it goes to Junk; filters sort the rest."
      />
      <FilterList key={`filters ${mailboxId}`} mailboxId={mailboxId} />
      <div ref={senders} id="senders" className="scroll-mt-4">
        <Section
          title="Sender lists"
          description="Mail from blocked senders goes to Junk. Mail from allowed senders skips Junk, unless it was forged. Use a whole domain as @example.com."
        >
          <SenderLists key={mailboxId} mailboxId={mailboxId} />
        </Section>
      </div>
    </>
  );
}

function SenderLists({ mailboxId }: { mailboxId: string }) {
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
          <EmptyState icon={<Ban className="size-8" />} title="No senders listed">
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
