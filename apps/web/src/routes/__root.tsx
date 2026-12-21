import type { QueryClient } from "@tanstack/react-query";
import { createRootRouteWithContext, Link, Outlet, type ErrorComponentProps } from "@tanstack/react-router";
import { Lock, MailX } from "../components/icons";
import { meQuery } from "../lib/queries";
import { ApiError, errorMessage } from "../lib/api";
import { Button, Loading } from "../components/ui";
import { NewBuild } from "../components/NewBuild";
import { isNewBuildError } from "../lib/newBuild";
import { signOut } from "../lib/persist";

export const Route = createRootRouteWithContext<{ queryClient: QueryClient }>()({
  // Setup runs before there is anyone to be: its page asks for nothing here.
  loader: ({ context, location }) =>
    location.pathname.startsWith("/onboarding") ? null : context.queryClient.ensureQueryData(meQuery),
  component: Outlet,
  pendingComponent: () => (
    <div className="flex h-full items-center justify-center">
      <Loading label="Opening flaremail…" />
    </div>
  ),
  errorComponent: RootError,
  notFoundComponent: NotFound,
});

function FullPage({ icon, title, children }: { icon: React.ReactNode; title: string; children: React.ReactNode }) {
  return (
    <div className="flex h-full items-center justify-center p-6">
      <div className="w-full max-w-md animate-rise-in rounded-xl border border-line bg-surface p-8 text-center shadow-sm">
        <div className="mx-auto mb-4 flex size-12 items-center justify-center rounded-full bg-accent-soft text-accent">{icon}</div>
        <h1 className="mb-2 text-lg font-semibold">{title}</h1>
        <div className="space-y-3 text-sm text-muted">{children}</div>
      </div>
    </div>
  );
}

function RootError({ error, reset }: ErrorComponentProps) {
  if (error instanceof ApiError && error.status === 403) {
    return (
      <FullPage icon={<Lock className="size-5" />} title="Not a flaremail user">
        <p>{error.message}</p>
        <p>
          <a className="font-medium text-accent hover:underline" href="/cdn-cgi/access/logout" onClick={signOut}>
            Sign out
          </a>{" "}
          and sign in with another account.
        </p>
      </FullPage>
    );
  }
  if (error instanceof ApiError && error.code === "not_configured") {
    return (
      <FullPage icon={<Lock className="size-5" />} title="Sign-in is not set up yet">
        <p>{error.message}</p>
        <p>The owner finishes setup on the Worker's workers.dev address, which sets up sign-in. See the README.</p>
      </FullPage>
    );
  }
  if (isNewBuildError(error)) {
    return (
      <div className="flex h-full items-center justify-center">
        <NewBuild />
      </div>
    );
  }
  return (
    <FullPage icon={<MailX className="size-5" />} title="Something went wrong">
      <p>{errorMessage(error)}</p>
      <Button variant="primary" onClick={reset}>
        Try again
      </Button>
    </FullPage>
  );
}

function NotFound() {
  return (
    <FullPage icon={<MailX className="size-5" />} title="Page not found">
      <p>This page does not exist, or you cannot open it.</p>
      <Link to="/" className="font-medium text-accent hover:underline">
        Go to your inbox
      </Link>
    </FullPage>
  );
}
