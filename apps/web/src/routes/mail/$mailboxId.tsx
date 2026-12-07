import { ComposeWindow } from "../../components/ComposeWindow";
import { ComposeLauncher, type ComposeSearch } from "../../lib/composeWindow";
import { useCallback, useEffect, useRef, useState } from "react";
import { createFileRoute, Link, notFound, Outlet, useRouter, useRouterState, useNavigate, useParams, useSearch } from "@tanstack/react-router";
import { useMutation, useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import {
  Archive,
  Draft,
  Label,
  Outbox,
  Plus,
  Inbox,
  ChevronDown,
  ChevronUp,
  MoreVertical,
  PenSquare,
  Star,
  Send,
  Search,
  ShieldAlert,
  SlidersHorizontal,
  Trash2,
  X,
  type IconComponent,
} from "../../components/icons";
import { Popover } from "@base-ui/react/popover";
import { CATEGORIES, type Category, type Folder, type FolderRole } from "@flaremail/api";
import { foldersQuery, keys, mbPath, meQuery } from "../../lib/queries";
import { api } from "../../lib/api";
import { LiveStatusContext, useLiveUpdates } from "../../lib/live";
import { lastMailbox } from "../../lib/prefs";
import { categoryPrefs, inboxType as inboxTypePref, sidebarMore } from "../../lib/display";
import { CATEGORY_META } from "../../components/categories";
import { useHotkeys } from "../../lib/hotkeys";
import { useMessageActions } from "../../lib/actions";
import { messageDrag, useDropTargets } from "../../lib/drag";
import { folderDepth, folderLabel, folderSlug, sortFolders } from "../../lib/format";
import { Shell, SidebarTip } from "../../components/Shell";
import { Button, cx, Dialog, IconButton, Field, Form, Input, PlainButton, PlainInput, Tip, useConfirm, useToast, ErrorBox } from "../../components/ui";

export const Route = createFileRoute("/mail/$mailboxId")({
  loader: async ({ context, params }) => {
    const me = await context.queryClient.ensureQueryData(meQuery);
    if (!me.mailboxes.some((m) => m.id === params.mailboxId)) throw notFound();
    await context.queryClient.ensureQueryData(foldersQuery(params.mailboxId));
  },
  component: MailLayout,
});

function MailLayout() {
  const { mailboxId } = Route.useParams();
  const router = useRouter();
  const location = useRouterState({ select: (s) => s.location });
  const previous = useRef<string | null>(null);
  const [compose, setCompose] = useState<{ mailboxId: string; search: ComposeSearch } | null>(null);
  const composePath = `/mail/${encodeURIComponent(mailboxId)}/compose`;
  useEffect(() => {
    if (location.pathname !== composePath) previous.current = location.href;
  }, [location, composePath]);
  const launch = useCallback((search: ComposeSearch) => {
    setCompose({ mailboxId, search });
    const prefix = `/mail/${encodeURIComponent(mailboxId)}/`;
    router.history.replace(previous.current?.startsWith(prefix) ? previous.current : prefix + "inbox");
  }, [mailboxId, router]);
  const live = useLiveUpdates(mailboxId);
  useEffect(() => lastMailbox.set(mailboxId), [mailboxId]);
  const slug = useParams({ strict: false }).folder;
  const q = (useSearch({ strict: false }) as { q?: string }).q;
  return (
    <Shell
      sidebar={<MailSidebar mailboxId={mailboxId} />}
      header={<MailSearch key={`${mailboxId}:${slug ?? ""}:${q ?? ""}`} mailboxId={mailboxId} slug={slug ?? "inbox"} q={q} />}
    >
      <LiveStatusContext.Provider value={live}>
        <ComposeLauncher.Provider value={launch}><Outlet /></ComposeLauncher.Provider>
      </LiveStatusContext.Provider>
      {compose?.mailboxId === mailboxId && <ComposeWindow key={JSON.stringify(compose)} mailboxId={mailboxId} search={compose.search} leave={() => setCompose(null)} />}
    </Shell>
  );
}

/** The search box in the top bar. It searches every folder, and shows its results in the current one's place. */
function MailSearch({ mailboxId, slug, q }: { mailboxId: string; slug: string; q?: string }) {
  const navigate = useNavigate();
  const searchRef = useRef<HTMLInputElement>(null);
  const [value, setValue] = useState(q ?? "");
  useHotkeys({ "/": () => searchRef.current?.focus() });
  const search = (term: string) => void navigate({
    to: "/mail/$mailboxId/$folder",
    params: { mailboxId, folder: slug },
    search: term.trim() ? { q: term.trim() } : {},
  });
  // The options panel is outside the form: its own form would otherwise submit this one too.
  return (
    <div className="flex h-12 min-w-0 flex-1 items-center rounded-full bg-subtle pr-1 transition-shadow focus-within:bg-surface focus-within:shadow-md has-data-popup-open:bg-surface has-data-popup-open:shadow-md">
      <Form role="search" onSubmit={() => search(value)} className="flex h-full min-w-0 flex-1 items-center gap-3 pl-4">
        <Search className="size-5 shrink-0 text-muted" />
        <PlainInput ref={searchRef} type="text" aria-label="Search mail" placeholder="Search mail"
          value={value} onChange={(e) => setValue(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Escape") e.currentTarget.blur(); }}
          className="min-w-0 flex-1 bg-transparent text-base outline-none placeholder:text-muted" />
        {value || q ? <IconButton label="Clear search" round className="size-9" onClick={() => { setValue(""); if (q) search(""); searchRef.current?.focus(); }}>
          <X className="size-4" />
        </IconButton> : <kbd aria-hidden="true" className="hidden rounded border border-line-strong px-1.5 text-xs text-muted md:block">/</kbd>}
      </Form>
      <SearchOptions value={value} onSearch={(term) => { setValue(term); search(term); }} />
    </div>
  );
}

interface SearchFields {
  from: string;
  to: string;
  subject: string;
  words: string;
}

const NO_FIELDS: SearchFields = { from: "", to: "", subject: "", words: "" };

/** Splits a query the way the server reads it: `field:word`, `field:"a phrase"`, and the rest. */
function parseQuery(q: string): SearchFields {
  const out = { ...NO_FIELDS };
  const rest: string[] = [];
  for (const m of q.matchAll(/(?:(\w+):)?(?:"([^"]*)"|(\S+))/g)) {
    const field = m[1]?.toLowerCase();
    const text = m[2] ?? m[3] ?? "";
    if (field === "from" || field === "to" || field === "subject") out[field] = out[field] ? `${out[field]} ${text}` : text;
    else rest.push(m[0]);
  }
  out.words = rest.join(" ");
  return out;
}

function buildQuery(f: SearchFields): string {
  const term = (field: string, value: string) => {
    const text = value.replace(/"/g, "").trim();
    if (!text) return "";
    return /\s/.test(text) ? `${field}:"${text}"` : `${field}:${text}`;
  };
  return [term("from", f.from), term("to", f.to), term("subject", f.subject), f.words.trim()].filter(Boolean).join(" ");
}

/** A panel under the search box that writes the search operators for you. */
function SearchOptions({ value, onSearch }: { value: string; onSearch: (term: string) => void }) {
  const [open, setOpen] = useState(false);
  const [fields, setFields] = useState(NO_FIELDS);
  const field = (name: keyof SearchFields) => ({
    value: fields[name],
    onChange: (e: React.ChangeEvent<HTMLInputElement>) => setFields({ ...fields, [name]: e.target.value }),
  });
  return (
    <Popover.Root
      open={open}
      onOpenChange={(next) => {
        if (next) setFields(parseQuery(value));
        setOpen(next);
      }}
    >
      <IconButton label="Show search options" round className="size-10" render={<Popover.Trigger />}>
        <SlidersHorizontal className="size-5" />
      </IconButton>
      <Popover.Portal>
        <Popover.Positioner side="bottom" align="end" sideOffset={10} className="z-50">
          <Popover.Popup className="w-[min(36rem,calc(100vw-1.5rem))] origin-(--transform-origin) rounded-2xl border border-line bg-surface p-5 text-fg shadow-xl outline-none transition-[opacity,scale] duration-100 data-starting-style:scale-95 data-starting-style:opacity-0 data-ending-style:scale-95 data-ending-style:opacity-0">
            <Popover.Title className="mb-4 text-base font-medium">Search options</Popover.Title>
            <Form
              className="grid gap-4 sm:grid-cols-2"
              onSubmit={() => {
                setOpen(false);
                onSearch(buildQuery(fields));
              }}
            >
              <Field label="From">
                <Input {...field("from")} placeholder="Name or address" />
              </Field>
              <Field label="To">
                <Input {...field("to")} placeholder="Name or address" />
              </Field>
              <Field label="Subject" className="sm:col-span-2">
                <Input {...field("subject")} />
              </Field>
              <Field label="Has the words" hint="Words match the start of words, in any part of the message." className="sm:col-span-2">
                <Input {...field("words")} />
              </Field>
              <div className="flex items-center justify-end gap-2 sm:col-span-2">
                <Button variant="ghost" onClick={() => setFields(NO_FIELDS)}>
                  Clear
                </Button>
                <Button variant="primary" type="submit">
                  Search
                </Button>
              </div>
            </Form>
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}

const ROLE_ICONS: Record<FolderRole, typeof Inbox> = {
  inbox: Inbox,
  drafts: Draft,
  sent: Send,
  archive: Archive,
  junk: ShieldAlert,
  trash: Trash2,
};

/** Shown always, as in Gmail; the other role folders wait under More. */
const MAIN_ROLES: FolderRole[] = ["inbox", "sent", "drafts"];
const MORE_ROLES: FolderRole[] = ["archive", "junk", "trash"];

const itemClass = (active: boolean) =>
  cx(
    "sidebar-item flex h-8 items-center gap-[18px] rounded-r-full pr-4 text-sm hover:bg-hover",
    // Under messages being dragged onto it.
    "data-drop:bg-accent-soft data-drop:text-fg",
    active ? "bg-selected font-semibold" : "text-fg",
  );

/** The icon, name and count of a sidebar row. A count of unread mail makes the name bold, as in Gmail. */
function ItemBody({
  icon: Icon,
  label,
  count,
  quiet,
  filled,
}: {
  icon: IconComponent;
  label: string;
  count?: number;
  quiet?: boolean;
  /** Solid, for the page open, as Gmail draws it. */
  filled?: boolean;
}) {
  const unread = Boolean(count) && !quiet;
  return (
    <>
      <Icon className="size-5 shrink-0" filled={filled} />
      <span className={cx("sidebar-label flex-1 truncate", unread && "font-semibold")}>{label}</span>
      {count ? <span className={cx("sidebar-label text-xs", quiet ? "text-muted" : "font-semibold")}>{count}</span> : null}
    </>
  );
}

function MailSidebar({ mailboxId }: { mailboxId: string }) {
  const { data: folders } = useSuspenseQuery(foldersQuery(mailboxId));
  const [creating, setCreating] = useState(false);
  const [editing, setEditing] = useState<Folder | null>(null);
  const folderParam = useParams({ strict: false }).folder;
  const search = useSearch({ strict: false }) as { q?: string; category?: Category };
  const onOutbound = useRouterState({ select: (s) => s.location.pathname.endsWith("/outbound") });
  const prefs = categoryPrefs.use();
  const tabsShown = inboxTypePref.use() === "default" ? prefs.tabs : [];
  const more = sidebarMore.use();
  // A category without an inbox tab is a list of its own, under the sidebar's categories.
  const categoryView = folderParam === "inbox" && search.category && !tabsShown.includes(search.category) ? search.category : undefined;
  // Search results span every folder, so no folder is current while searching.
  const current = search.q || categoryView ? undefined : folderParam;
  const inbox = folders.find((f) => f.role === "inbox");
  const actions = useMessageActions(mailboxId, folders);
  const toast = useToast();

  // Dragging messages onto a folder moves them there, as in Gmail.
  const dropTarget = useDropTargets(mailboxId);
  const moreTimer = useRef<number | undefined>(undefined);
  // Not into Drafts or Sent, which hold only mail written here, nor where they already are.
  const folderDrop = (f: Folder) =>
    dropTarget(
      `folder:${f.id}`,
      (drag) => f.role !== "drafts" && f.role !== "sent" && drag.from?.id !== f.id,
      (drag) => void actions.move(drag.ids, f, { undoFrom: drag.from }),
    );
  const starDrop = dropTarget(
    "starred",
    () => true,
    (drag) => {
      actions.setFlagged(drag.ids, true);
      toast.info(drag.ids.length === 1 ? "Message starred." : `${drag.ids.length} messages starred.`);
    },
  );
  const byRole = (roles: FolderRole[]) => roles.map((r) => folders.find((f) => f.role === r)).filter((f): f is Folder => Boolean(f));

  const folderLink = (f: Folder) => {
    const slug = folderSlug(f);
    // With inbox tabs, the inbox counts only Primary's unread mail, as Gmail does.
    const tabUnseen = f.role === "inbox" ? tabsShown.reduce((sum, c) => sum + (f.categories?.[c]?.unseen ?? 0), 0) : 0;
    const count = f.role === "drafts" ? f.total : f.role === "sent" || f.role === "trash" ? 0 : f.unseen - tabUnseen;
    return (
      <div key={f.id} className="group relative">
        <SidebarTip label={folderLabel(f)}>
          <Link
            to="/mail/$mailboxId/$folder"
            params={{ mailboxId, folder: slug }}
            className={itemClass(current === slug)}
            aria-label={folderLabel(f)}
            aria-current={current === slug ? "page" : undefined}
            style={{ paddingLeft: `${26 + folderDepth(f) * 14}px` }}
            {...folderDrop(f)}
          >
            <ItemBody
              icon={f.role ? ROLE_ICONS[f.role] : Label}
              label={folderLabel(f)}
              count={count}
              quiet={f.role === "drafts"}
              // Gmail draws its labels solid.
              filled={!f.role || current === slug}
            />
          </Link>
        </SidebarTip>
        {!f.role && (
          <Tip label="Folder options">
            <PlainButton
              aria-label={`Options for ${f.name}`}
              onClick={() => setEditing(f)}
              className="sidebar-label absolute top-1/2 right-1 -translate-y-1/2 rounded-full p-1 text-muted opacity-0 group-hover:opacity-100 hover:bg-line hover:text-fg focus-visible:opacity-100"
            >
              <MoreVertical className="size-4" />
            </PlainButton>
          </Tip>
        )}
      </div>
    );
  };

  const [inboxFolder, ...restMain] = byRole(MAIN_ROLES);
  const starred = (
    <SidebarTip key="starred" label="Starred">
      <Link
        to="/mail/$mailboxId/$folder"
        params={{ mailboxId, folder: "starred" }}
        aria-label="Starred"
        aria-current={current === "starred" ? "page" : undefined}
        className={cx(itemClass(current === "starred"), "pl-[26px]")}
        {...starDrop}
      >
        <ItemBody icon={Star} label="Starred" filled={current === "starred"} />
      </Link>
    </SidebarTip>
  );
  const categories = inbox
    ? CATEGORIES.filter((c) => prefs.label.includes(c)).map((c) => {
        const meta = CATEGORY_META[c];
        return (
          <SidebarTip key={c} label={meta.label}>
            <Link
              to="/mail/$mailboxId/$folder"
              params={{ mailboxId, folder: "inbox" }}
              search={{ category: c }}
              aria-label={meta.label}
              aria-current={categoryView === c ? "page" : undefined}
              className={cx(itemClass(categoryView === c), "pl-[26px]")}
            >
              <ItemBody icon={meta.icon} label={meta.label} count={inbox.categories?.[c]?.unseen} filled={categoryView === c} />
            </Link>
          </SidebarTip>
        );
      })
    : [];
  const outbound = (
    <SidebarTip key="outbound" label="Delivery status">
      <Link
        to="/mail/$mailboxId/outbound"
        params={{ mailboxId }}
        aria-label="Delivery status"
        aria-current={onOutbound ? "page" : undefined}
        className={cx(itemClass(onOutbound), "pl-[26px]")}
      >
        <ItemBody icon={Outbox} label="Delivery status" filled={onOutbound} />
      </Link>
    </SidebarTip>
  );
  const moreFolders = byRole(MORE_ROLES);
  // With More folded, the page open stays in the list.
  const openInMore = [...moreFolders.filter((f) => current === folderSlug(f)).map(folderLink), ...(onOutbound ? [outbound] : [])];

  return (
    <>
      <div className="px-2 pt-2 pb-4">
        <SidebarTip label="Compose">
          <Link
            to="/mail/$mailboxId/compose"
            params={{ mailboxId }}
            aria-label="Compose"
            className="sidebar-item inline-flex h-14 items-center gap-3 rounded-2xl bg-compose pr-6 pl-4 text-sm font-semibold text-compose-ink shadow-sm transition-shadow hover:shadow-md"
          >
            <PenSquare className="size-6" /> <span className="sidebar-label">Compose</span>
          </Link>
        </SidebarTip>
      </div>

      <nav className="scroll-pane flex-1 pr-4 pb-4" aria-label="Folders">
        {inboxFolder && folderLink(inboxFolder)}
        {starred}
        {restMain.map(folderLink)}
        {categories}
        {!more && openInMore}
        <SidebarTip label={more ? "Less" : "More"}>
          <PlainButton
            aria-expanded={more}
            aria-controls="sidebar-more"
            onClick={() => sidebarMore.set(!more)}
            // Held over More while dragging, it opens, so Archive, Junk and Trash can take the drop.
            onDragEnter={(e) => {
              if (more || !messageDrag(e, mailboxId)) return;
              window.clearTimeout(moreTimer.current);
              moreTimer.current = window.setTimeout(() => sidebarMore.set(true), 400);
            }}
            onDragLeave={() => window.clearTimeout(moreTimer.current)}
            className={cx(itemClass(false), "w-full pl-[26px] text-left")}
          >
            <ItemBody icon={more ? ChevronUp : ChevronDown} label={more ? "Less" : "More"} />
          </PlainButton>
        </SidebarTip>
        <div id="sidebar-more" hidden={!more}>
          {more && (
            <>
              {moreFolders.map(folderLink)}
              {outbound}
              <SidebarTip label="Create new folder">
                <PlainButton onClick={() => setCreating(true)} className={cx(itemClass(false), "w-full pl-[26px] text-left")}>
                  <ItemBody icon={Plus} label="Create new folder" />
                </PlainButton>
              </SidebarTip>
            </>
          )}
        </div>
        <div className="sidebar-folder-heading mt-5 flex items-center justify-between pr-2 pl-6">
          <h2 className="sidebar-label text-base font-medium">Folders</h2>
          <IconButton label="Create new folder" round onClick={() => setCreating(true)}>
            <Plus className="size-5" />
          </IconButton>
        </div>
        {sortFolders(folders)
          .filter((f) => !f.role)
          .map(folderLink)}
      </nav>
      <FolderDialog mailboxId={mailboxId} folders={folders} open={creating} onClose={() => setCreating(false)} />
      <FolderDialog
        mailboxId={mailboxId}
        folders={folders}
        folder={editing}
        open={editing !== null}
        onClose={() => setEditing(null)}
      />
    </>
  );
}

function FolderDialog({
  mailboxId,
  folders,
  folder,
  open,
  onClose,
}: {
  mailboxId: string;
  folders: Folder[];
  folder?: Folder | null;
  open: boolean;
  onClose: () => void;
}) {
  const [name, setName] = useState("");
  const [seen, setSeen] = useState<Folder | null | undefined>(undefined);
  const qc = useQueryClient();
  const toast = useToast();
  const confirm = useConfirm();
  const navigate = useNavigate();
  const current = useParams({ strict: false }).folder;
  if (open && seen !== folder) {
    setSeen(folder);
    setName(folder?.name ?? "");
  }
  const done = () => {
    void qc.invalidateQueries({ queryKey: keys.folders(mailboxId) });
    onClose();
  };
  const save = useMutation({
    mutationFn: () =>
      folder
        ? api<Folder>(`${mbPath(mailboxId)}/folders/${folder.id}`, { method: "PATCH", body: { name: name.trim() } })
        : api<Folder>(`${mbPath(mailboxId)}/folders`, { method: "POST", body: { name: name.trim() } }),
    onSuccess: done,
  });
  const remove = useMutation({
    mutationFn: () => api(`${mbPath(mailboxId)}/folders/${folder!.id}`, { method: "DELETE" }),
    onSuccess: () => {
      toast.info(`Deleted ${folder!.name}.`);
      if (current === String(folder!.id)) void navigate({ to: "/mail/$mailboxId/$folder", params: { mailboxId, folder: "inbox" } });
      done();
    },
  });
  const exists = folders.some((f) => f.name.toLowerCase() === name.trim().toLowerCase() && f.id !== folder?.id);
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={folder ? "Edit folder" : "New folder"}
      footer={
        <>
          {folder && (
            <Button
              variant="danger"
              className="mr-auto"
              busy={remove.isPending}
              onClick={async () => {
                const ok = await confirm({
                  title: `Delete ${folder.name}?`,
                  description: "Every message in it is deleted too. This cannot be undone.",
                  confirmLabel: "Delete folder",
                  danger: true,
                });
                if (ok) remove.mutate();
              }}
            >
              Delete
            </Button>
          )}
          <Button onClick={onClose}>Cancel</Button>
          <Button
            variant="primary"
            busy={save.isPending}
            disabled={!name.trim() || exists || name.trim() === folder?.name}
            onClick={() => save.mutate()}
          >
            {folder ? "Save" : "Create"}
          </Button>
        </>
      }
    >
      <Form
        onSubmit={() => {
          if (name.trim() && !exists) save.mutate();
        }}
      >
        <Field
          label="Name"
          hint="Use / for a folder inside another, such as Projects/2026."
          error={exists ? "A folder with this name already exists." : undefined}
        >
          <Input value={name} onChange={(e) => setName(e.target.value)} maxLength={255} />
        </Field>
      </Form>
      {save.error && <ErrorBox error={save.error} />}
      {remove.error && <ErrorBox error={remove.error} />}
    </Dialog>
  );
}
