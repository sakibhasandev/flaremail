// The settings screen: its pages in the sidebar, beside the page open. A mailbox's
// settings (/mbx_…/settings) hold that mailbox's own pages and the person's; the account
// panel switches mailbox. People with no mailbox get /settings, with only the person's.

import { Outlet, useRouterState } from "@tanstack/react-router";
import { useSuspenseQuery } from "@tanstack/react-query";
import { Filter, FolderInput, Inbox, KeyRound, SlidersHorizontal, Smartphone, Sparkles, Webhook } from "./icons";
import { meQuery } from "../lib/queries";
import { ArrivalScope } from "../lib/motion";
import { NavLink, SectionNav, Shell } from "./Shell";

export function SettingsLayout({ mailboxId }: { mailboxId?: string }) {
  const { data: me } = useSuspenseQuery(meQuery);
  const mailbox = me.mailboxes.find((m) => m.id === mailboxId);
  const page = useRouterState({ select: (s) => s.location.pathname });
  return (
    <Shell
      title="Settings"
      // With several mailboxes, which one's settings these are.
      subtitle={me.mailboxes.length > 1 ? (mailbox?.addresses[0] ?? mailbox?.display_name) : undefined}
      sidebar={<SectionNav label="Settings">{mailboxId ? <MailboxPages mailboxId={mailboxId} /> : <AccountPages />}</SectionNav>}
    >
      <div className="pane-solid scroll-pane flex-1 bg-surface">
        <div className="mx-auto max-w-4xl px-4 py-6 sm:px-8 sm:py-8">
          {/* A page shows what it has at once; only what loads after it is open animates in. */}
          <ArrivalScope key={page}>
            <Outlet />
          </ArrivalScope>
        </div>
      </div>
    </Shell>
  );
}

function MailboxPages({ mailboxId }: { mailboxId: string }) {
  const params = { mailboxId };
  return (
    <>
      <NavLink to="/$mailboxId/settings/general" params={params} icon={SlidersHorizontal}>
        General
      </NavLink>
      <NavLink to="/$mailboxId/settings/inbox" params={params} icon={Inbox}>
        Inbox
      </NavLink>
      <NavLink to="/$mailboxId/settings/import" params={params} icon={FolderInput}>
        Import
      </NavLink>
      <NavLink to="/$mailboxId/settings/app-passwords" params={params} icon={Smartphone}>
        Mail apps
      </NavLink>
      <NavLink to="/$mailboxId/settings/filters" params={params} icon={Filter}>
        Sender lists
      </NavLink>
      <NavLink to="/$mailboxId/settings/ai" params={params} icon={Sparkles}>
        AI
      </NavLink>
      <NavLink to="/$mailboxId/settings/api-keys" params={params} icon={KeyRound}>
        API keys
      </NavLink>
      <NavLink to="/$mailboxId/settings/webhooks" params={params} icon={Webhook}>
        Webhooks
      </NavLink>
    </>
  );
}

function AccountPages() {
  return (
    <>
      <NavLink to="/settings/general" icon={SlidersHorizontal}>
        General
      </NavLink>
      <NavLink to="/settings/api-keys" icon={KeyRound}>
        API keys
      </NavLink>
      <NavLink to="/settings/webhooks" icon={Webhook}>
        Webhooks
      </NavLink>
    </>
  );
}
