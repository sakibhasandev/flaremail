// The page frame: a sidebar on the left, and on the right a top bar over the
// screen's content. The top bar holds the screen's own header (the mail search)
// and the account controls. On wide screens the sidebar can collapse to icons;
// on small screens it becomes a drawer.

import {
  createContext,
  useContext,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactElement,
  type ReactNode,
} from "react";
import { Link, useRouterState, type LinkProps } from "@tanstack/react-router";
import { useSuspenseQuery } from "@tanstack/react-query";
import { Drawer } from "@base-ui/react/drawer";
import { ArrowLeft, Menu as MenuIcon, Shield, X, type IconComponent } from "./icons";
import { sidebarPreference } from "../lib/prefs";
import { QuickSettingsButton, QuickSettingsContext, QuickSettingsPanel } from "./QuickSettings";
import { AssistantButton, AssistantContext, AssistantPanel } from "./assistant/AssistantPanel";
import { meQuery } from "../lib/queries";
import { AccountPanel } from "./AccountPanel";
import { cx, IconButton, Tip } from "./ui";

function Brand() {
  return (
    <Link
      to="/"
      className="flex min-h-10 items-center gap-1.5 px-1 text-base leading-none font-medium tracking-tight"
    >
      <img src="/flaremail-mark.png" alt="" className="size-6 shrink-0" />
      <span className="translate-y-px [text-box:trim-both_cap_alphabetic]">flaremail</span>
    </Link>
  );
}

/** Wide enough for the sidebar beside the page, and for a reading pane beside the list. */
export const WIDE = "(min-width: 48rem)";

export function useMediaQuery(query: string): boolean {
  return useSyncExternalStore(
    (onChange) => {
      const list = window.matchMedia(query);
      list.addEventListener("change", onChange);
      return () => list.removeEventListener("change", onChange);
    },
    () => window.matchMedia(query).matches,
  );
}

/** True while the wide sidebar shows icons only. */
const SidebarCollapsed = createContext(false);

/**
 * Names a sidebar item in a tooltip while the sidebar is collapsed and its label
 * is hidden. The item still needs an aria-label, as the tooltip is visual only.
 */
export function SidebarTip({
  label,
  children,
}: {
  label: string;
  children: ReactElement;
}) {
  const collapsed = useContext(SidebarCollapsed);
  return (
    <Tip label={label} side="right" disabled={!collapsed}>
      {children}
    </Tip>
  );
}

export function Shell({
  sidebar,
  header,
  title,
  subtitle,
  children,
}: {
  sidebar: ReactNode;
  /** Shown at the start of the top bar, such as a search box. */
  header?: ReactNode;
  /** Shown at the start of a wide top bar that has no header, such as "Settings". */
  title?: string;
  /** Shown after the title, smaller: whose settings they are. */
  subtitle?: string;
  children: ReactNode;
}) {
  const wide = useMediaQuery(WIDE);
  const [open, setOpen] = useState(false);
  // One side panel at a time: quick settings, or Ask your inbox.
  const [panel, setPanel] = useState<"settings" | "assistant" | null>(null);
  const panelSetter = (which: "settings" | "assistant") => (open: boolean) =>
    setPanel((current) => (open ? which : current === which ? null : current));
  const quickButton = useRef<HTMLButtonElement>(null);
  const assistantButton = useRef<HTMLButtonElement>(null);
  const menuButton = useRef<HTMLButtonElement>(null);
  const [collapsed, setCollapsed] = useState(
    () => sidebarPreference.get() === "collapsed",
  );
  // The sidebar animates its width only once it is folded or unfolded here (index.css).
  const [toggled, setToggled] = useState(false);
  const toggleSidebar = () => {
    sidebarPreference.set(collapsed ? "expanded" : "collapsed");
    setCollapsed(!collapsed);
    setToggled(true);
  };
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const [lastPath, setLastPath] = useState(pathname);
  if (pathname !== lastPath) {
    // Close the drawer after navigating.
    setLastPath(pathname);
    setOpen(false);
  }
  if (wide && open) setOpen(false);
  const body = <div className="flex min-h-0 flex-1 flex-col pb-3">{sidebar}</div>;
  // Drawer.Root wraps only the drawer: every dialog inside it would count as
  // nested in the drawer, and nested dialogs draw no backdrop of their own.
  return (
    <QuickSettingsContext.Provider value={{ open: panel === "settings", setOpen: panelSetter("settings"), button: quickButton }}>
    <AssistantContext.Provider value={{ open: panel === "assistant", setOpen: panelSetter("assistant"), button: assistantButton }}>
    <div className="app-backdrop flex h-full">
      {wide ? (
        <SidebarCollapsed.Provider value={collapsed}>
          <aside
            id="sidebar"
            data-collapsed={collapsed}
            data-animate={toggled || undefined}
            className="app-chrome flex w-64 shrink-0 flex-col"
          >
            <div className="sidebar-header chrome-title flex h-16 shrink-0 items-center gap-1 px-3">
              <IconButton
                label={collapsed ? "Expand sidebar" : "Collapse sidebar"}
                aria-expanded={!collapsed}
                aria-controls="sidebar"
                onClick={toggleSidebar}
                round
                className="size-10"
              >
                <MenuIcon className="size-5" />
              </IconButton>
              <div className="sidebar-label">
                <Brand />
              </div>
            </div>
            {body}
          </aside>
        </SidebarCollapsed.Provider>
      ) : (
        <Drawer.Root open={open} onOpenChange={setOpen} swipeDirection="left">
          <Drawer.Portal>
            <Drawer.Backdrop className="fixed inset-0 z-40 bg-black/30 opacity-[calc(1-var(--drawer-swipe-progress))] transition-opacity duration-300 data-starting-style:opacity-0 data-ending-style:opacity-0 data-swiping:duration-0 supports-[-webkit-touch-callout:none]:absolute" />
            <Drawer.Popup
              aria-label="Navigation"
              aria-modal
              finalFocus={menuButton}
              className="fixed inset-y-0 left-0 z-40 flex w-64 max-w-[85vw] flex-col bg-bg shadow-xl outline-none [transform:translateX(var(--drawer-swipe-movement-x))] transition-transform duration-300 ease-[cubic-bezier(0.32,0.72,0,1)] data-starting-style:[transform:translateX(-100%)] data-ending-style:[transform:translateX(-100%)] data-swiping:duration-0"
            >
              <div className="flex items-center justify-between px-3 py-4">
                <Brand />
                <IconButton label="Close menu" render={<Drawer.Close />}>
                  <X className="size-4" />
                </IconButton>
              </div>
              {body}
            </Drawer.Popup>
          </Drawer.Portal>
        </Drawer.Root>
      )}
      <main className="flex min-w-0 flex-1 flex-col">
        {wide ? (
          <div className="app-chrome flex h-16 shrink-0 items-center gap-3 pr-3">
            <div className="flex min-w-0 max-w-[720px] flex-1">
              {header ??
                (title && (
                  <p className="chrome-title flex min-w-0 items-baseline gap-3 px-2 text-[22px] leading-8 text-fg">
                    {title}
                    {subtitle && <span className="truncate text-sm text-muted">{subtitle}</span>}
                  </p>
                ))}
            </div>
            <AccountBar />
          </div>
        ) : (
          <>
            <div className="flex items-center gap-1 bg-bg px-2 py-1.5">
              <IconButton
                ref={menuButton}
                label="Open menu"
                aria-haspopup="dialog"
                aria-expanded={open}
                onClick={() => setOpen(true)}
              >
                <MenuIcon className="size-5" />
              </IconButton>
              <Brand />
              <AccountBar />
            </div>
            {header && <div className="flex bg-bg px-3 pb-2">{header}</div>}
          </>
        )}
        <div className="flex min-h-0 flex-1 md:mr-3 md:mb-3">
          <div className="app-pane flex min-h-0 min-w-0 flex-1 md:overflow-hidden md:rounded-2xl md:bg-surface">{children}</div>
          <QuickSettingsPanel wide={wide} />
          <AssistantPanel wide={wide} />
        </div>
      </main>
    </div>
    </AssistantContext.Provider>
    </QuickSettingsContext.Provider>
  );
}

const barButton =
  "grid size-10 shrink-0 place-items-center rounded-full text-muted transition-[color,background-color,scale] duration-150 ease-smooth hover:bg-hover hover:text-fg active:scale-90";

/** Ask your inbox, Settings, Admin and the account panel, at the end of the top bar. */
function AccountBar() {
  const { data: me } = useSuspenseQuery(meQuery);
  return (
    <div className="chrome-actions ml-auto flex shrink-0 items-center gap-0.5">
      <AssistantButton className={barButton} />
      <QuickSettingsButton className={barButton} />
      {me.can_admin && (
        <Tip label="Admin">
          <Link to="/admin" aria-label="Admin" className={barButton} activeProps={{ className: "bg-hover text-fg" }}>
            <Shield className="size-5" />
          </Link>
        </Tip>
      )}
      <AccountPanel />
    </div>
  );
}

const navItem =
  "sidebar-item group flex h-8 items-center gap-[18px] rounded-r-full pr-4 pl-[26px] text-sm text-fg transition-colors duration-150 ease-smooth hover:bg-hover";

/** A link in a settings or admin sidebar, shaped like the mail sidebar's folders. */
export function NavLink({
  to,
  params,
  icon: Icon,
  children,
}: {
  to: LinkProps["to"];
  params?: LinkProps["params"];
  icon: IconComponent;
  children: string;
}) {
  return (
    <SidebarTip label={children}>
      <Link to={to} params={params} aria-label={children} className={navItem} activeProps={{ className: "bg-selected font-semibold" }}>
        {({ isActive }) => (
          <>
            {/* Solid for the page open, as in Gmail's sidebar. */}
            <Icon className="size-5 shrink-0" filled={isActive} />
            <span className="sidebar-label truncate">{children}</span>
          </>
        )}
      </Link>
    </SidebarTip>
  );
}

/** The sidebar of the settings and admin screens: a way back to mail, then the screen's pages. */
export function SectionNav({ label, children }: { label: string; children: ReactNode }) {
  return (
    <nav className="scroll-pane flex flex-1 flex-col pt-2 pr-4" aria-label={label}>
      <SidebarTip label="Back to mail">
        <Link to="/" aria-label="Back to mail" className={cx(navItem, "mb-3 text-muted hover:text-fg")}>
          <ArrowLeft className="size-5 shrink-0" />
          <span className="sidebar-label">Back to mail</span>
        </Link>
      </SidebarTip>
      {children}
    </nav>
  );
}
