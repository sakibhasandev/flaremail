import { createFileRoute, Outlet, redirect, useRouterState } from "@tanstack/react-router";
import { useSuspenseQuery } from "@tanstack/react-query";
import { Bot, Globe, Inbox, LayoutDashboard, SlidersHorizontal, Smartphone, Users } from "../components/icons";
import { meQuery } from "../lib/queries";
import { ArrivalScope } from "../lib/motion";
import { NavLink, SectionNav, Shell } from "../components/Shell";
import { UpdateBanner } from "../components/Updates";

export const Route = createFileRoute("/admin")({
  beforeLoad: async ({ context }) => {
    const me = await context.queryClient.ensureQueryData(meQuery);
    if (!me.can_admin) throw redirect({ to: "/" });
  },
  component: AdminLayout,
});

function AdminLayout() {
  const { data: me } = useSuspenseQuery(meQuery);
  const page = useRouterState({ select: (s) => s.location.pathname });
  return (
    <Shell
      title="Admin"
      sidebar={
        <SectionNav label="Admin">
          {me.is_owner && (
            <NavLink to="/admin/overview" icon={LayoutDashboard}>
              Overview
            </NavLink>
          )}
          <NavLink to="/admin/domains" icon={Globe}>
            Domains
          </NavLink>
          <NavLink to="/admin/mailboxes" icon={Inbox}>
            Mailboxes
          </NavLink>
          <NavLink to="/admin/agents" icon={Bot}>
            AI agents
          </NavLink>
          {me.is_owner && (
            <NavLink to="/admin/users" icon={Users}>
              People
            </NavLink>
          )}
          {me.is_owner && (
            <NavLink to="/admin/mail-apps" icon={Smartphone}>
              Mail apps
            </NavLink>
          )}
          {me.is_owner && (
            <NavLink to="/admin/defaults" icon={SlidersHorizontal}>
              Defaults
            </NavLink>
          )}
        </SectionNav>
      }
    >
      <div className="pane-solid scroll-pane flex-1 bg-surface">
        <div className="mx-auto max-w-5xl px-4 py-6 sm:px-8 sm:py-8">
          {me.is_owner && <UpdateBanner />}
          {/* A page shows what it has at once; only what loads after it is open animates in. */}
          <ArrivalScope key={page}>
            <Outlet />
          </ArrivalScope>
        </div>
      </div>
    </Shell>
  );
}
