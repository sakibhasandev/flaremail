import { createFileRoute, Outlet } from "@tanstack/react-router";
import { Filter, FolderInput, Inbox, KeyRound, SlidersHorizontal, Smartphone, Sparkles, Webhook } from "../components/icons";
import { NavLink, SectionNav, Shell } from "../components/Shell";

export const Route = createFileRoute("/settings")({
  component: SettingsLayout,
});

function SettingsLayout() {
  return (
    <Shell
      title="Settings"
      sidebar={
        <SectionNav label="Settings">
          <NavLink to="/settings/general" icon={SlidersHorizontal}>
            General
          </NavLink>
          <NavLink to="/settings/inbox" icon={Inbox}>
            Inbox
          </NavLink>
          <NavLink to="/settings/import" icon={FolderInput}>
            Import
          </NavLink>
          <NavLink to="/settings/app-passwords" icon={Smartphone}>
            Mail apps
          </NavLink>
          <NavLink to="/settings/filters" icon={Filter}>
            Sender lists
          </NavLink>
          <NavLink to="/settings/ai" icon={Sparkles}>
            AI
          </NavLink>
          <NavLink to="/settings/api-keys" icon={KeyRound}>
            API keys
          </NavLink>
          <NavLink to="/settings/webhooks" icon={Webhook}>
            Webhooks
          </NavLink>
        </SectionNav>
      }
    >
      <div className="pane-solid scroll-pane flex-1 bg-surface">
        <div className="page-enter mx-auto max-w-4xl px-4 py-6 sm:px-8 sm:py-8">
          <Outlet />
        </div>
      </div>
    </Shell>
  );
}
