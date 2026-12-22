// The sidebar of a mailbox: Compose, folders and labels.

import { useRef, useState } from "react";
import { Link, useRouterState, useParams, useSearch } from "@tanstack/react-router";
import { useSuspenseQuery } from "@tanstack/react-query";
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
  ShieldAlert,
  Trash2,
  type IconComponent,
} from "../icons";
import { CATEGORIES, type Category, type Folder, type FolderRole } from "@flaremail/api";
import { foldersQuery } from "../../lib/queries";
import { categoryPrefs, inboxType as inboxTypePref, sidebarMore } from "../../lib/display";
import { CATEGORY_META } from "../categories";
import { useMessageActions } from "../../lib/actions";
import { messageDrag, useDropTargets } from "../../lib/drag";
import { folderDepth, folderLabel, folderSlug, sortFolders } from "../../lib/format";
import { listCounts } from "../../lib/conversations";
import { SidebarTip } from "../Shell";
import { Collapse, cx, IconButton, PlainButton, Tip, useToast } from "../ui";
import { FolderDialog } from "./FolderDialog";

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
    "sidebar-item flex h-8 items-center gap-[18px] rounded-r-full pr-4 text-sm transition-colors duration-150 ease-smooth hover:bg-hover",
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

export function MailSidebar({ mailboxId }: { mailboxId: string }) {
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
      (drag) => void drag.ids().then((ids) => ids && actions.move(ids, f)),
    );
  const starDrop = dropTarget(
    "starred",
    () => true,
    (drag) =>
      void drag.ids().then((ids) => {
        if (!ids) return;
        actions.setFlagged(ids, true);
        toast.info(ids.length === 1 ? "Message starred." : `${ids.length} messages starred.`);
      }),
  );
  const byRole = (roles: FolderRole[]) => roles.map((r) => folders.find((f) => f.role === r)).filter((f): f is Folder => Boolean(f));

  const folderLink = (f: Folder) => {
    const slug = folderSlug(f);
    // With inbox tabs, the inbox counts only Primary's unread mail, as Gmail does.
    const tabUnseen = f.role === "inbox" ? tabsShown.reduce((sum, c) => sum + listCounts(f.categories?.[c]).unseen, 0) : 0;
    // Unread conversations, as the list shows them.
    const count = f.role === "drafts" ? f.total : f.role === "sent" || f.role === "trash" ? 0 : listCounts(f).unseen - tabUnseen;
    return (
      <div key={f.id} className="group relative">
        <SidebarTip label={folderLabel(f)}>
          <Link
            to="/$mailboxId/$folder"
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
          <Tip label="Label options">
            <PlainButton
              aria-label={`Options for ${f.name}`}
              onClick={() => setEditing(f)}
              className="sidebar-label absolute top-1/2 right-1 -translate-y-1/2 rounded-full p-1 text-muted opacity-0 transition-opacity duration-150 group-hover:opacity-100 hover:bg-line hover:text-fg focus-visible:opacity-100"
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
        to="/$mailboxId/$folder"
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
              to="/$mailboxId/$folder"
              params={{ mailboxId, folder: "inbox" }}
              search={{ category: c }}
              aria-label={meta.label}
              aria-current={categoryView === c ? "page" : undefined}
              className={cx(itemClass(categoryView === c), "pl-[26px]")}
            >
              <ItemBody icon={meta.icon} label={meta.label} count={inbox.categories?.[c] && listCounts(inbox.categories[c]).unseen} filled={categoryView === c} />
            </Link>
          </SidebarTip>
        );
      })
    : [];
  const outbound = (
    <SidebarTip key="outbound" label="Delivery status">
      <Link
        to="/$mailboxId/outbound"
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
            to="/$mailboxId/compose"
            params={{ mailboxId }}
            aria-label="Compose"
            className="sidebar-item inline-flex h-14 items-center gap-3 rounded-2xl bg-compose pr-6 pl-4 text-sm font-semibold text-compose-ink shadow-sm transition-[box-shadow,scale] duration-200 ease-smooth hover:shadow-md active:scale-[0.97]"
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
        <Collapse open={more} id="sidebar-more">
          {moreFolders.map(folderLink)}
          {outbound}
          <SidebarTip label="Create new label">
            <PlainButton onClick={() => setCreating(true)} className={cx(itemClass(false), "w-full pl-[26px] text-left")}>
              <ItemBody icon={Plus} label="Create new label" />
            </PlainButton>
          </SidebarTip>
        </Collapse>
        <div className="sidebar-folder-heading mt-5 flex items-center justify-between pr-2 pl-6">
          <h2 className="sidebar-label text-base font-medium">Labels</h2>
          <IconButton label="Create new label" round onClick={() => setCreating(true)}>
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
