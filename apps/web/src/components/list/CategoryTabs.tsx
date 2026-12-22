// The inbox's tabs.

import { useState } from "react";
import { Link } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import type { Category, Folder } from "@flaremail/api";
import { tabPreviewQuery } from "../../lib/queries";
import { listCounts } from "../../lib/conversations";
import { displayName } from "../../lib/format";
import { CATEGORY_META } from "../categories";
import { cx } from "../ui";
import { useDropTargets } from "../../lib/drag";

/** When an inbox tab was last clicked. The tab it opens draws its underline in; one shown any other way just has it. */
let tabClickedAt = -Infinity;

/** The inbox's tabs: Primary, then each category shown as a tab, with how many are unread. */
export function CategoryTabs({
  mailboxId,
  folder,
  tabs,
  current,
  onDropOn,
}: {
  mailboxId: string;
  folder: Folder;
  tabs: Category[];
  current: Category | "primary";
  /** Moves the messages dropped on a tab into it. */
  onDropOn: (category: Category | "primary", ids: string[]) => void;
}) {
  const dropTarget = useDropTargets(mailboxId);
  // Dropped once drawn: shown again after a message is closed, the tab would draw it again.
  const [drawing, setDrawing] = useState(() => performance.now() - tabClickedAt < 1000);
  return (
    <nav aria-label="Inbox categories" className="flex overflow-x-auto">
      {(["primary", ...tabs] as const).map((c) => {
        const meta = CATEGORY_META[c];
        const Icon = meta.icon;
        const active = c === current;
        const unseen = c === "primary" ? 0 : listCounts(folder.categories?.[c]).unseen;
        return (
          <Link
            key={c}
            to="/$mailboxId/$folder"
            params={{ mailboxId, folder: "inbox" }}
            search={c === "primary" ? {} : { category: c }}
            aria-current={active ? "page" : undefined}
            onClick={() => (tabClickedAt = performance.now())}
            onAnimationEnd={() => active && setDrawing(false)}
            // Messages from the inbox dropped here move to this tab.
            {...dropTarget(
              c,
              (drag) => !active && drag.from?.id === folder.id,
              (drag) => void drag.ids().then((ids) => ids && onDropOn(c, ids)),
            )}
            className={cx(
              "relative flex h-14 max-w-64 min-w-fit flex-1 items-center gap-4 px-4 text-sm transition-colors duration-150 ease-smooth hover:bg-hover sm:min-w-0",
              "data-drop:bg-accent-soft data-drop:text-fg",
              active
                ? cx(
                    "font-semibold after:absolute after:inset-x-0 after:bottom-0 after:h-[3px] after:origin-bottom after:rounded-t-full after:bg-current",
                    drawing && "after:animate-[tab-underline_260ms_var(--ease-smooth)_backwards]",
                    meta.color,
                  )
                : "text-muted",
            )}
          >
            <Icon className="size-5 shrink-0" filled={active} />
            <span className="flex min-w-0 flex-col">
              <span className="flex min-w-0 items-center gap-2">
                <span className={cx("truncate", unseen > 0 && !active && "font-semibold text-fg")}>{meta.label}</span>
                {unseen > 0 && !active && (
                  <span className={cx("shrink-0 rounded-full px-1.5 text-[11px] leading-4 font-semibold", meta.badge)}>{unseen} new</span>
                )}
              </span>
              {c !== "primary" && unseen > 0 && !active && <TabPreview mailboxId={mailboxId} folder={folder} category={c} />}
            </span>
          </Link>
        );
      })}
    </nav>
  );
}

/** Under a tab's name: who sent its newest unread mail, and the newest subject. */
function TabPreview({ mailboxId, folder, category }: { mailboxId: string; folder: Folder; category: Category }) {
  const { data: items = [] } = useQuery(tabPreviewQuery(mailboxId, String(folder.id), category));
  if (items.length === 0) return null;
  const senders = [...new Set(items.map((m) => displayName(m.from)))].join(", ");
  return (
    <span className="hidden max-w-48 truncate text-xs font-normal text-muted lg:block">
      {senders} – {items[0]!.subject || "(no subject)"}
    </span>
  );
}
