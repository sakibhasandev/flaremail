// The bar over a list: ticking rows, acting on those ticked, and how many there are.

import { useState } from "react";
import { Archive, ChevronDown, Inbox, MailOpen, Mail, RefreshCw, ShieldAlert, Trash2, X } from "../icons";
import type { Category, Folder, MessageSummary } from "@flaremail/api";
import type { MessageActions } from "../../lib/actions";
import { listCounts, rowIds, rowStarred, rowUnread } from "../../lib/conversations";
import { CheckboxControl, IconButton, Menu, MenuItem, MenuTrigger, Spinner } from "../ui";
import { MoveMenu } from "../MoveMenu";
import type { ListView, MessagePages, MoveIds, RemoveMessages, Selection } from "./useList";

/** The Select all box, and its menu of which rows to tick. */
export function SelectMenu({ selection }: { selection: Selection }) {
  return (
    <div className="mr-1 flex items-center rounded-md hover:bg-hover has-data-popup-open:bg-hover">
      <span className="grid size-8 place-items-center">
        <CheckboxControl
          aria-label="Select all"
          checked={selection.all}
          indeterminate={selection.rows.length > 0 && !selection.all}
          onCheckedChange={() => selection.toggleAll()}
        />
      </span>
      <Menu
        trigger={
          <IconButton round label="Select" className="-ml-1.5 w-5 hover:bg-transparent" render={<MenuTrigger />}>
            <ChevronDown className="size-3.5" />
          </IconButton>
        }
      >
        <MenuItem onClick={() => selection.pick(() => true)}>All</MenuItem>
        <MenuItem onClick={selection.clear}>None</MenuItem>
        <MenuItem onClick={() => selection.pick((m) => !rowUnread(m))}>Read</MenuItem>
        <MenuItem onClick={() => selection.pick(rowUnread)}>Unread</MenuItem>
        <MenuItem onClick={() => selection.pick(rowStarred)}>Starred</MenuItem>
        <MenuItem onClick={() => selection.pick((m) => !rowStarred(m))}>Unstarred</MenuItem>
      </Menu>
    </div>
  );
}

/**
 * With nothing selected: Refresh, and how many rows the list shows of how many (`count`, when
 * known). Refresh turns to a spinner while a refresh it started runs; the list refreshing by
 * itself, as when it opens again or new mail comes, shows nothing, as in Gmail.
 */
export function ListStatus({ query, count }: { query: MessagePages["query"]; count: string | null }) {
  const [refreshing, setRefreshing] = useState(false);
  return (
    <>
      {refreshing ? (
        <Spinner className="mx-2" />
      ) : (
        <IconButton
          round
          label="Refresh"
          onClick={() => {
            setRefreshing(true);
            void query.refetch().finally(() => setRefreshing(false));
          }}
        >
          <RefreshCw className="size-5" />
        </IconButton>
      )}
      {count !== null && <span className="ml-auto px-2 text-xs tabular-nums text-muted">{count}</span>}
    </>
  );
}

/** Like "1–50 of 120", or "50+ results" for a search. Null while there is nothing to count. */
export function rangeLabel(pages: MessagePages, folder: Folder, q: string | undefined, category: Category | undefined, view: ListView): string | null {
  const { query, messages } = pages;
  if (query.isPending || query.isError || messages.length === 0) return null;
  const shown = messages.length;
  const more = query.hasNextPage ? "+" : "";
  if (q) return `${shown}${more} ${shown === 1 && !query.hasNextPage ? "result" : "results"}`;
  if (view.starredView) return `1–${shown} of ${shown}${more}`;
  return `1–${shown} of ${Math.max(listTotal(folder, category, view.tabs), shown)}`;
}

/**
 * What to do with the selected rows, each bringing its conversation (see `useMoveIds`). The
 * actions follow the folder the rows came from, so Delete deletes for good only in Trash.
 */
export function BulkActions({
  folders,
  rows,
  from,
  actions,
  removeMessages,
  moveIds,
  clear,
}: {
  folders: Folder[];
  rows: MessageSummary[];
  /** The folder the rows came from, or undefined when they came from several. */
  from: Folder | undefined;
  actions: MessageActions;
  removeMessages: RemoveMessages;
  moveIds: MoveIds;
  clear: () => void;
}) {
  const ids = rows.flatMap(rowIds);
  const anyUnread = rows.some(rowUnread);
  /** Moves the rows with `fn`, then clears the selection, unless `fn` resolves false (Delete forever not confirmed). */
  const moveRows = (fn: (ids: string[]) => Promise<unknown>) =>
    void moveIds(rows).then(async (moved) => {
      if (moved && (await fn(moved)) !== false) clear();
    });
  return (
    <>
      <span className="animate-fade-in pr-1 text-sm text-muted">{rows.length} selected</span>
      <div className="flex flex-1 animate-[slide-in-from-right_220ms_var(--ease-smooth)_backwards] items-center justify-end">
        {from?.role !== "archive" && (
          <IconButton round label="Archive" onClick={() => moveRows(actions.archive)}>
            <Archive className="size-5" />
          </IconButton>
        )}
        {from?.role === "junk" ? (
          <IconButton round label="Not junk" onClick={() => moveRows(actions.notJunk)}>
            <Inbox className="size-5" />
          </IconButton>
        ) : (
          <IconButton round label="Move to Junk" onClick={() => moveRows(actions.junk)}>
            <ShieldAlert className="size-5" />
          </IconButton>
        )}
        <IconButton round
          label={from?.role === "trash" ? "Delete forever" : "Delete"}
          onClick={() => moveRows((moved) => removeMessages(moved, from))}
        >
          <Trash2 className="size-5" />
        </IconButton>
        <IconButton round
          label={anyUnread ? "Mark as read" : "Mark as unread"}
          onClick={() => {
            actions.setRead(ids, anyUnread);
            clear();
          }}
        >
          {anyUnread ? <MailOpen className="size-5" /> : <Mail className="size-5" />}
        </IconButton>
        <MoveMenu folders={folders} exclude={from?.id} onPick={(f) => moveRows((moved) => actions.move(moved, f))} />
        <IconButton round label="Clear selection" onClick={clear}>
          <X className="size-5" />
        </IconButton>
      </div>
    </>
  );
}

/** How many rows the list holds in all: a tab's, Primary's, or the folder's. */
function listTotal(folder: Folder, category: Category | undefined, tabs: Category[]): number {
  const counts = folder.role === "drafts" ? folder : listCounts(folder);
  if (category) return listCounts(folder.categories?.[category]).total;
  if (tabs.length === 0) return counts.total;
  return counts.total - tabs.reduce((sum, c) => sum + listCounts(folder.categories?.[c]).total, 0);
}
