// A mailbox's filters, in the order they apply.

import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { FilterRule, Folder } from "@flaremail/api";
import { api } from "../../lib/api";
import { describeActions, describeConditions, filterFolder } from "../../lib/filters";
import { filtersQuery, foldersQuery, mbPath } from "../../lib/queries";
import { CATEGORY_META } from "../categories";
import { Filter, MoreVertical } from "../icons";
import { Badge, Button, EmptyState, IconButton, IconTile, Item, ItemList, Menu, MenuItem, MenuTrigger, QueryList, Section, useConfirm, useToast } from "../ui";
import { FilterDialog } from "./FilterDialog";

export function FilterList({ mailboxId }: { mailboxId: string }) {
  const list = useQuery(filtersQuery(mailboxId));
  const folders = useQuery(foldersQuery(mailboxId));
  // The filter being changed; null for a new one. Kept while the dialog closes, so its title does not change.
  const [editing, setEditing] = useState<FilterRule | null>(null);
  const [open, setOpen] = useState(false);
  const edit = (rule: FilterRule | null) => {
    setEditing(rule);
    setOpen(true);
  };
  return (
    <Section
      title="Filters"
      description="Sort mail as it arrives: into a label, out of the Inbox, already read or starred. Every filter that matches applies; where two disagree, the one higher up decides. Mail in Junk is not filtered."
      actions={
        <Button variant="primary" onClick={() => edit(null)} disabled={!folders.data}>
          New filter
        </Button>
      }
    >
      <QueryList
        query={list}
        retry
        empty={
          <EmptyState icon={<Filter className="size-8" />} title="No filters">
            You can also start one from an open message: More, then Filter messages like this.
          </EmptyState>
        }
      >
        {(rules) => (
          <ItemList label="Filters">
            {rules.map((rule, i) => (
              <FilterItem key={rule.id} mailboxId={mailboxId} rule={rule} place={i} count={rules.length} folders={folders.data} onEdit={() => edit(rule)} />
            ))}
          </ItemList>
        )}
      </QueryList>
      <FilterDialog mailboxId={mailboxId} folders={folders.data ?? []} rule={editing} open={open} onClose={() => setOpen(false)} />
    </Section>
  );
}

function FilterItem({
  mailboxId,
  rule,
  place,
  count,
  folders,
  onEdit,
}: {
  mailboxId: string;
  rule: FilterRule;
  /** Where it is among the `count` filters, from 0. */
  place: number;
  count: number;
  /** Undefined until they have loaded. */
  folders: Folder[] | undefined;
  onEdit: () => void;
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const confirm = useConfirm();
  const path = `${mbPath(mailboxId)}/filters/${rule.id}`;
  const change = useMutation({
    mutationFn: (request: { method: "PATCH"; body: { position: number } } | { method: "DELETE" }) => api(path, request),
    onSettled: () => qc.invalidateQueries({ queryKey: filtersQuery(mailboxId).queryKey }),
    onError: (err) => toast.error(err),
  });
  const summary = describeConditions(rule.conditions).join(" · ");
  return (
    <Item
      leading={
        <IconTile>
          <Filter />
        </IconTile>
      }
      title={<span className="min-w-0 break-words">{summary}</span>}
      details={[
        ...describeActions(rule.actions, folders ?? [], (c) => CATEGORY_META[c].label),
        folders && filterFolder(rule.actions, folders) === undefined && <Badge tone="warn">Its label was deleted: mail stays in the Inbox</Badge>,
      ]}
      trailing={
        <>
          <Button size="sm" variant="ghost" onClick={onEdit} disabled={!folders}>
            Edit
          </Button>
          <Menu
            align="end"
            trigger={
              <IconButton round label={`More for ${summary}`} tooltip="More" render={<MenuTrigger />}>
                <MoreVertical className="size-5" />
              </IconButton>
            }
          >
            {count > 1 && (
              <>
                <MenuItem disabled={place === 0} onClick={() => change.mutate({ method: "PATCH", body: { position: place - 1 } })}>
                  Move up
                </MenuItem>
                <MenuItem disabled={place === count - 1} onClick={() => change.mutate({ method: "PATCH", body: { position: place + 1 } })}>
                  Move down
                </MenuItem>
              </>
            )}
            <MenuItem
              danger
              onClick={async () => {
                const ok = await confirm({
                  title: "Delete this filter?",
                  description: "New mail is no longer sorted by it. Mail it already sorted stays where it is.",
                  confirmLabel: "Delete filter",
                  danger: true,
                });
                if (ok) change.mutate({ method: "DELETE" });
              }}
            >
              Delete
            </MenuItem>
          </Menu>
        </>
      }
    />
  );
}
