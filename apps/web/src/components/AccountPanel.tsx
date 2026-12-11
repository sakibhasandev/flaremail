// The account panel that opens from the avatar at the end of the top bar, laid
// out like Gmail's: the mailbox open, the other mailboxes to switch to, adding
// one and signing out, then settings, the theme and the open mailbox's storage.

import { useState } from "react";
import { Link, useRouterState } from "@tanstack/react-router";
import { useQuery, useSuspenseQuery } from "@tanstack/react-query";
import { Popover } from "@base-ui/react/popover";
import type { Mailbox } from "@flaremail/api";
import { ChevronDown, LogOut, Moon, Plus, Settings, X } from "./icons";
import { foldersQuery, meQuery } from "../lib/queries";
import { mailboxListPreference } from "../lib/prefs";
import { useCurrentMailbox } from "../lib/currentMailbox";
import { useTheme } from "../lib/theme";
import { chooseLook, chooseTextBackground, useLook } from "../lib/display";
import { formatUsage } from "../lib/format";
import { Avatar, Badge, Collapse, cx, Tip } from "./ui";

// Cards on a tinted panel, a hair apart. In the dark theme the cards are darker
// than the panel, as in Gmail.
const panel = "bg-subtle dark:bg-[#1e1e1e]";
const card = "bg-surface dark:bg-bg";
const row = cx(
  card,
  "flex w-full items-center gap-4 px-5 text-left text-sm text-fg transition-colors duration-150 ease-smooth hover:bg-hover/60 focus-visible:-outline-offset-2",
);
const pill = cx(row, "min-h-13 rounded-full py-2.5");
/** Keeps icons in line with the avatars above them. */
const iconBox = "grid size-8 shrink-0 place-items-center text-muted";

export function AccountPanel() {
  const { data: me } = useSuspenseQuery(meQuery);
  // On a mailbox's settings page, another mailbox opens at the same page; elsewhere, at its inbox.
  const settingsPage = useRouterState({ select: (s) => s.matches[s.matches.length - 1]?.fullPath });
  const [open, setOpen] = useState(false);
  const [listOpen, setListOpen] = useState(() => mailboxListPreference.get() !== "collapsed");
  const theme = useTheme();
  const look = useLook(theme);
  const dark = theme === "dark";
  // Over a background, the theme is the mail panel's color: switching it keeps the background.
  const toggleTheme = () => (look === theme ? chooseLook : chooseTextBackground)(dark ? "light" : "dark");
  const email = me.user?.email ?? null;
  const current = useCurrentMailbox();
  const others = me.mailboxes.filter((m) => m !== current);
  const name = current?.display_name ?? email ?? "Signed in";
  const address = current?.addresses[0];
  const moreAddresses = (current?.addresses.length ?? 0) - 1;
  const close = () => setOpen(false);
  const toggleList = () => {
    mailboxListPreference.set(listOpen ? "collapsed" : "expanded");
    setListOpen(!listOpen);
  };

  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Tip
        disabled={open}
        label={
          <>
            <span className="block">{name}</span>
            {address && <span className="block font-normal opacity-75">{address}</span>}
          </>
        }
      >
        <Popover.Trigger
          aria-label={`Account: ${address ? `${name}, ${address}` : name}`}
          className="ml-1 grid size-10 place-items-center rounded-full transition-[background-color,scale] duration-150 ease-smooth hover:bg-hover active:scale-95 data-popup-open:bg-hover"
        >
          <Avatar name={name} size="sm" />
        </Popover.Trigger>
      </Tip>
      <Popover.Portal>
        <Popover.Positioner side="bottom" align="end" sideOffset={6} collisionPadding={8} className="z-50">
          <Popover.Popup
            className={cx(
              panel,
              "scroll-pane max-h-(--available-height) w-[min(25.5rem,calc(100vw-1rem))] origin-(--transform-origin) rounded-[28px] border border-line px-3 pt-2 pb-4 text-fg shadow-xl outline-none transition-[opacity,scale] duration-200 ease-smooth data-starting-style:scale-95 data-starting-style:opacity-0 data-ending-style:scale-95 data-ending-style:opacity-0 data-ending-style:duration-100",
            )}
          >
            <div className="flex items-center justify-end">
              <Popover.Title className="sr-only">Account</Popover.Title>
              <Popover.Close
                aria-label="Close"
                className="grid size-9 place-items-center rounded-full text-muted transition-[color,background-color,scale] duration-150 ease-smooth hover:bg-hover hover:text-fg active:scale-90"
              >
                <X className="size-5" />
              </Popover.Close>
            </div>

            <div className="mt-1 flex flex-col overflow-hidden rounded-3xl">
              <div className={cx(card, "flex items-center gap-4 py-4 pr-3 pl-5")}>
                <Avatar name={name} size="lg" />
                <div className="min-w-0 flex-1">
                  <p className="truncate text-lg leading-6">{name}</p>
                  {address ? (
                    <p className="truncate text-sm text-muted">
                      {address}
                      {moreAddresses > 0 && <span className="text-faint"> +{moreAddresses} more</span>}
                    </p>
                  ) : (
                    !current && <p className="truncate text-sm text-muted">No mailboxes yet</p>
                  )}
                </div>
                {others.length > 0 && (
                  <button
                    type="button"
                    aria-expanded={listOpen}
                    aria-controls="account-mailboxes"
                    aria-label={listOpen ? "Hide other mailboxes" : "Show other mailboxes"}
                    onClick={toggleList}
                    className={cx(
                      panel,
                      "grid size-9 shrink-0 place-items-center rounded-full text-fg transition-[background-color,scale] duration-150 ease-smooth hover:bg-hover active:scale-90",
                    )}
                  >
                    <ChevronDown className={cx("size-5 transition-transform duration-250 ease-smooth", listOpen && "rotate-180")} />
                  </button>
                )}
              </div>

              {others.length > 0 && (
                <Collapse open={listOpen} id="account-mailboxes">
                  {others.map((m) => (
                    <Link
                      key={m.id}
                      {...(isSettingsPage(settingsPage)
                        ? { to: settingsPage, params: { mailboxId: m.id } }
                        : { to: "/$mailboxId/$folder", params: { mailboxId: m.id, folder: "inbox" } })}
                      onClick={close}
                      className={cx(row, "mt-0.5 py-2.5")}
                    >
                      <Avatar name={m.display_name} size="sm" />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate font-medium">{m.display_name}</span>
                        {m.addresses[0] && <span className="block truncate text-xs text-muted">{m.addresses[0]}</span>}
                      </span>
                      {m.status === "disabled" && <Badge>Disabled</Badge>}
                    </Link>
                  ))}
                </Collapse>
              )}

              {me.can_admin && (
                <Link to="/admin/mailboxes" onClick={close} className={cx(row, "mt-0.5 py-3")}>
                  <span className={iconBox}>
                    <Plus className="size-5" />
                  </span>
                  Add a mailbox
                </Link>
              )}
              <a href="/cdn-cgi/access/logout" className={cx(row, "mt-0.5 py-3")}>
                <span className={iconBox}>
                  <LogOut className="size-5" />
                </span>
                Sign out
              </a>
            </div>

            <div className="mt-3 flex flex-col gap-2">
              <Link
                {...(current ? { to: "/$mailboxId/settings", params: { mailboxId: current.id } } : { to: "/settings" })}
                onClick={close}
                className={pill}
              >
                <span className={iconBox}>
                  <Settings className="size-5" />
                </span>
                All settings
              </Link>
              <button type="button" role="switch" aria-checked={dark} onClick={toggleTheme} className={pill}>
                <span className={iconBox}>
                  <Moon className="size-5" />
                </span>
                <span className="flex-1">Dark theme</span>
                <span
                  aria-hidden
                  className={cx(
                    "relative h-5 w-9 shrink-0 rounded-full transition-colors duration-200 ease-smooth",
                    dark ? "bg-accent" : "bg-line-strong",
                  )}
                >
                  <span
                    className={cx(
                      "absolute top-0.5 left-0.5 size-4 rounded-full bg-surface shadow-sm transition-transform duration-200 ease-smooth",
                      dark && "translate-x-4",
                    )}
                  />
                </span>
              </button>
              {current && <StorageUsed mailbox={current} />}
            </div>

            {current && email && (
              <p className="mt-4 px-4 text-center text-xs break-words text-muted">
                Signed in as <span className="text-fg">{email}</span> through Cloudflare Access
              </p>
            )}
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}

/** A page of a mailbox's settings, as a route's path. Not the settings' index, which only redirects. */
function isSettingsPage<T extends string>(path: T | undefined): path is Exclude<Extract<T, `/$mailboxId/settings/${string}`>, "/$mailboxId/settings/"> {
  return !!path?.startsWith("/$mailboxId/settings/") && path !== "/$mailboxId/settings/";
}

/** The open mailbox's storage against its quota, with a ring that fills as it does. */
function StorageUsed({ mailbox }: { mailbox: Mailbox }) {
  const { data: folders } = useQuery(foldersQuery(mailbox.id));
  const quota = mailbox.quota_bytes;
  const used = folders?.reduce((sum, f) => sum + f.size, 0);
  const share = used !== undefined && quota ? Math.min(1, used / quota) : null;
  return (
    <div
      className={cx(card, "flex min-h-13 items-center gap-4 rounded-full px-5 py-2.5 text-sm")}
      {...(share !== null && {
        role: "meter",
        "aria-label": "Storage used",
        "aria-valuemin": 0,
        "aria-valuemax": quota!,
        "aria-valuenow": Math.min(used!, quota!),
        "aria-valuetext": formatUsage(used!, quota),
      })}
    >
      <span className={iconBox}>
        <svg viewBox="0 0 24 24" className="size-6 -rotate-90" aria-hidden>
          <circle cx="12" cy="12" r="9" fill="none" strokeWidth="3" className="stroke-line" />
          {share !== null && (
            <circle
              cx="12"
              cy="12"
              r="9"
              fill="none"
              strokeWidth="3"
              strokeLinecap="round"
              pathLength={100}
              strokeDasharray={`${Math.max(share * 100, 1)} 100`}
              className={cx(
                "transition-[stroke-dasharray] duration-500 ease-smooth",
                share > 0.9 ? "stroke-danger" : share > 0.75 ? "stroke-warn" : "stroke-accent",
              )}
            />
          )}
        </svg>
      </span>
      <span className={cx("tabular-nums", used === undefined && "text-muted")}>
        {used === undefined ? "Checking storage…" : formatUsage(used, quota)}
      </span>
    </div>
  );
}
