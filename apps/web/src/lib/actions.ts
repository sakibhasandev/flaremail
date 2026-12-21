// Mutations on messages: flags, move, delete. Lists update at once and roll
// back if the request fails; live updates then bring in the server's view.

import { useMutation, useQueryClient, type InfiniteData, type QueryClient } from "@tanstack/react-query";
import type { BatchItem, BatchRequest, BatchResult, Category, FlagChange, Folder, MessageDetail, MessageSummary, Page } from "@flaremail/api";
import { api } from "./api";
import { keys, mbPath, type ListParams } from "./queries";
import { rowIds } from "./conversations";
import { folderPathLabel } from "./format";
import { useConfirm, useToast } from "../components/ui";
import { CATEGORY_META } from "../components/categories";

type ListData = InfiniteData<Page<MessageSummary>> | MessageSummary[];

function applyFlags(flags: string[], change: FlagChange): string[] {
  if (change.set) return [...change.set];
  const lower = (s: string) => s.toLowerCase();
  const removed = new Set((change.remove ?? []).map(lower));
  const out = flags.filter((f) => !removed.has(lower(f)));
  for (const f of change.add ?? []) if (!out.some((x) => lower(x) === lower(f))) out.push(f);
  return out;
}

/**
 * A flag change as a row shows it. A conversation's row is unread while any of
 * its messages is, and starred while any is.
 */
function flagRow(m: MessageSummary, ids: Set<string>, change: FlagChange): MessageSummary {
  const next = ids.has(m.id) ? { ...m, flags: applyFlags(m.flags, change) } : m;
  const c = m.conversation;
  if (!c || !c.ids.some((id) => ids.has(id))) return next;
  const all = c.ids.every((id) => ids.has(id));
  const has = (list: string[] | undefined, flag: string) => list?.some((f) => f.toLowerCase() === flag.toLowerCase()) ?? false;
  const touched = (flag: string) => ({
    on: has(change.add, flag) || has(change.set, flag),
    off: has(change.remove, flag) || (change.set !== undefined && !has(change.set, flag)),
  });
  const seen = touched("\\Seen");
  const star = touched("\\Flagged");
  return {
    ...next,
    conversation: {
      ...c,
      unread: seen.off ? true : seen.on && all ? false : c.unread,
      flagged: star.on ? true : star.off && all ? false : c.flagged,
    },
  };
}

/** Without the messages moved away: a row goes once all it stands for have. */
function removeFromRow(m: MessageSummary, ids: Set<string>): MessageSummary | null {
  const left = rowIds(m).filter((id) => !ids.has(id));
  if (left.length === 0) return null;
  if (!m.conversation || left.length === m.conversation.ids.length) return m;
  return { ...m, conversation: { ...m.conversation, ids: left } };
}

function mapData(data: ListData | undefined, fn: (m: MessageSummary) => MessageSummary | null): ListData | undefined {
  if (!data) return data;
  const mapItems = (items: MessageSummary[]) =>
    items.flatMap((m) => {
      const r = fn(m);
      return r ? [r] : [];
    });
  if (Array.isArray(data)) return mapItems(data);
  return { ...data, pages: data.pages.map((p) => ({ ...p, items: mapItems(p.items) })) };
}

function mapLists(qc: QueryClient, mb: string, fn: (m: MessageSummary) => MessageSummary | null) {
  qc.setQueriesData<ListData>({ queryKey: keys.messages(mb) }, (data) => mapData(data, fn));
}

/** Moves messages to another inbox tab: lists of other tabs drop them, the rest show the new category. */
function recategorize(qc: QueryClient, mb: string, ids: Set<string>, to: Category | "primary") {
  for (const [key] of qc.getQueriesData<ListData>({ queryKey: keys.messages(mb) })) {
    const params = key[3] as ListParams | string | undefined;
    const shown = typeof params === "object" && !params.q ? params.category?.split(",") : undefined;
    qc.setQueryData<ListData>(key, (data) =>
      mapData(data, (m) => {
        if (!ids.has(m.id)) return m;
        if (shown && !shown.includes(to)) return null;
        return { ...m, category: to === "primary" ? null : to };
      }),
    );
  }
}

interface Snapshot {
  lists: [readonly unknown[], ListData | undefined][];
  details: [readonly unknown[], MessageDetail | undefined][];
}

async function snapshot(qc: QueryClient, mb: string): Promise<Snapshot> {
  await qc.cancelQueries({ queryKey: keys.messages(mb) });
  return {
    lists: qc.getQueriesData<ListData>({ queryKey: keys.messages(mb) }),
    details: qc.getQueriesData<MessageDetail>({ queryKey: [...keys.mailbox(mb), "message"] }),
  };
}

function restore(qc: QueryClient, snap: Snapshot | undefined) {
  if (!snap) return;
  for (const [key, data] of snap.lists) qc.setQueryData(key, data);
  for (const [key, data] of snap.details) qc.setQueryData(key, data);
}

export interface BatchVars {
  ids: string[];
  action: "flags" | "move" | "copy" | "delete" | "categorize";
  flags?: FlagChange;
  toFolderId?: number;
  category?: Category | "primary";
}

/** Shows a batch's change in the cached lists and messages at once, before the server answers. */
export function showBatch(qc: QueryClient, mb: string, v: BatchVars) {
  const ids = new Set(v.ids);
  if (v.action === "flags" && v.flags) {
    mapLists(qc, mb, (m) => flagRow(m, ids, v.flags!));
    for (const id of v.ids) {
      qc.setQueryData<MessageDetail>(keys.message(mb, id), (d) => (d ? { ...d, flags: applyFlags(d.flags, v.flags!) } : d));
    }
  } else if (v.action === "move" || v.action === "delete") {
    mapLists(qc, mb, (m) => removeFromRow(m, ids));
  } else if (v.action === "categorize" && v.category) {
    recategorize(qc, mb, ids, v.category);
  }
}

function useBatch(mb: string) {
  const qc = useQueryClient();
  const toast = useToast();
  return useMutation({
    mutationFn: (v: BatchVars) => {
      const body: BatchRequest = { action: v.action, ids: v.ids, flags: v.flags, to_folder_id: v.toFolderId, category: v.category };
      return api<BatchResult>(`${mbPath(mb)}/messages/batch`, { method: "POST", body });
    },
    onMutate: async (v) => {
      const snap = await snapshot(qc, mb);
      showBatch(qc, mb, v);
      return snap;
    },
    onError: (err, _v, snap) => {
      restore(qc, snap);
      toast.error(err);
    },
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: keys.messages(mb) });
      void qc.invalidateQueries({ queryKey: keys.folders(mb) });
    },
  });
}

/**
 * Where Undo puts moved messages back, by folder: each in the folder it was moved from,
 * which the server gives for each. Those that were in `to` already stay.
 */
export function undoMoves(items: Pick<BatchItem, "id" | "folder_id" | "new_id">[], to: number): Map<number, string[]> {
  const back = new Map<number, string[]>();
  for (const item of items) {
    if (item.folder_id === to) continue;
    back.set(item.folder_id, [...(back.get(item.folder_id) ?? []), item.new_id ?? item.id]);
  }
  return back;
}

/** Where Undo puts messages moved to another inbox tab: each back in its own tab. Those that were in `to` already stay. */
export function undoCategories(items: Pick<BatchItem, "id" | "previous_category">[], to: Category | "primary"): Map<Category | "primary", string[]> {
  const back = new Map<Category | "primary", string[]>();
  for (const item of items) {
    const prev = item.previous_category ?? "primary";
    if (prev !== to) back.set(prev, [...(back.get(prev) ?? []), item.id]);
  }
  return back;
}

export type MessageActions = ReturnType<typeof useMessageActions>;

/** Whether deleting from `from` deletes for good: from Trash, or in a mailbox without one. */
export function deletesForever(folders: Folder[] | undefined, from: Folder | undefined): boolean {
  const trash = folders?.find((f) => f.role === "trash");
  return !trash || from?.id === trash.id;
}

/** Convenience wrappers over `useBatch` that speak in terms of folders and flags. */
export function useMessageActions(mb: string, folders: Folder[] | undefined) {
  const batch = useBatch(mb);
  const toast = useToast();
  const byRole = (role: string) => folders?.find((f) => f.role === role);

  /** Moves messages, offering Undo, which puts each back where it was, unless `quiet`. */
  const move = (ids: string[], to: Folder, opts: { quiet?: boolean } = {}) =>
    batch.mutateAsync({ ids, action: "move", toFolderId: to.id }).then((res) => {
      if (!opts.quiet) {
        const label = ids.length === 1 ? "Message" : `${ids.length} messages`;
        const back = undoMoves(res.items, to.id);
        toast.info(
          `${label} moved to ${folderPathLabel(to)}.`,
          back.size
            ? { label: "Undo", run: () => back.forEach((group, folderId) => batch.mutate({ ids: group, action: "move", toFolderId: folderId })) }
            : undefined,
        );
      }
      return res;
    });

  /** Into another inbox tab, as dragging onto one does in Gmail. */
  const categorize = (ids: string[], to: Category | "primary") =>
    batch.mutateAsync({ ids, action: "categorize", category: to }).then((res) => {
      const label = ids.length === 1 ? "Message" : `${ids.length} messages`;
      const back = undoCategories(res.items, to);
      toast.info(
        `${label} moved to ${CATEGORY_META[to].label}.`,
        back.size ? { label: "Undo", run: () => back.forEach((group, category) => batch.mutate({ ids: group, action: "categorize", category })) } : undefined,
      );
      return res;
    });

  return {
    batch,
    pending: batch.isPending,
    categorize,
    setRead: (ids: string[], read: boolean) =>
      batch.mutate({ ids, action: "flags", flags: read ? { add: ["\\Seen"] } : { remove: ["\\Seen"] } }),
    setFlagged: (ids: string[], flagged: boolean) =>
      batch.mutate({ ids, action: "flags", flags: flagged ? { add: ["\\Flagged"] } : { remove: ["\\Flagged"] } }),
    move,
    archive: (ids: string[]) => {
      const f = byRole("archive");
      return f ? move(ids, f) : Promise.resolve(undefined);
    },
    junk: (ids: string[]) => {
      const f = byRole("junk");
      return f ? move(ids, f) : Promise.resolve(undefined);
    },
    /** Back to the Inbox, without the keywords that tell mail apps it is junk or phishing (RFC 5788). */
    notJunk: (ids: string[]) => {
      const f = byRole("inbox");
      if (!f) return Promise.resolve(undefined);
      return move(ids, f, { quiet: true }).then((res) => {
        batch.mutate({ ids, action: "flags", flags: { remove: ["$Junk", "$Phishing"], add: ["$NotJunk"] } });
        return res;
      });
    },
    deletesForever: (from: Folder | undefined) => deletesForever(folders, from),
    /** Moves to Trash, or deletes for good when already in Trash. Ask first: see `useRemoveMessages`. */
    remove: (ids: string[], from?: Folder) => {
      const trash = byRole("trash");
      if (trash && !deletesForever(folders, from)) return move(ids, trash);
      return batch.mutateAsync({ ids, action: "delete" }).then((res) => {
        toast.info(ids.length === 1 ? "Message deleted." : `${ids.length} messages deleted.`);
        return res;
      });
    },
  };
}

/** What deleting needs of `useMessageActions`. */
interface RemoveActions {
  remove: (ids: string[], from?: Folder) => Promise<unknown>;
  deletesForever: (from: Folder | undefined) => boolean;
}

/**
 * Moves to Trash, or after asking deletes for good when `from` is Trash, as Delete does from
 * the list, the open message's toolbar and the `#` key alike. Resolves false when not confirmed.
 */
export function useRemoveMessages(actions: RemoveActions) {
  const confirm = useConfirm();
  return (ids: string[], from: Folder | undefined) => removeAfterAsking(confirm, actions, ids, from);
}

/** What `useRemoveMessages` does, given the confirm dialog. */
export async function removeAfterAsking(
  confirm: ReturnType<typeof useConfirm>,
  actions: RemoveActions,
  ids: string[],
  from: Folder | undefined,
): Promise<boolean> {
  if (actions.deletesForever(from)) {
    const ok = await confirm({
      title: ids.length === 1 ? "Delete this message forever?" : `Delete these ${ids.length} messages forever?`,
      description: "This cannot be undone.",
      confirmLabel: "Delete forever",
      danger: true,
    });
    if (!ok) return false;
  }
  await actions.remove(ids, from);
  return true;
}
