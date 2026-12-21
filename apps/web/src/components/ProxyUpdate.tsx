// Which version of the proxy for mail apps runs, with a button that updates it,
// on Admin → Mail apps. Pressing Update asks the updater that the install
// command left on the server to rebuild the proxy from this deployment's
// source; it asks flaremail once a minute. See packages/core/src/proxy/update.ts.

import { useEffect, useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { ProxyUpdateState, ProxyUpdateStatus } from "@flaremail/api";
import { api } from "../lib/api";
import { relativeTime } from "../lib/format";
import { proxyUpdateQuery } from "../lib/queries";
import { AlertTriangle, CheckCircle2, Circle, XCircle } from "./icons";
import { Button, Card, ErrorBox, Notice, Spinner } from "./ui";

/** The updater asks once a minute, so one quiet for longer is not running. */
const UPDATER_QUIET_MS = 3 * 60_000;
/** A build takes a minute or two; past this, something went wrong. */
const SLOW_BUILD_MS = 10 * 60_000;

const inProgress = (state: ProxyUpdateState | undefined) => state === "waiting" || state === "updating";

const Code = ({ children }: { children: ReactNode }) => <code className="font-mono text-[12.5px]">{children}</code>;
const LOGS = <Code>journalctl -u flaremail-proxy-update</Code>;

export function ProxyUpdate() {
  const qc = useQueryClient();
  const status = useQuery({
    ...proxyUpdateQuery,
    refetchInterval: (q) => (inProgress(q.state.data?.state) ? 5_000 : false),
  });
  const update = useMutation({
    mutationFn: () => api<ProxyUpdateStatus>("/v1/proxy/update", { method: "POST", body: {} }),
    onSuccess: (s) => qc.setQueryData(proxyUpdateQuery.queryKey, s),
  });
  // Says "Updated" when an update this page watched finishes.
  const [watched, setWatched] = useState(false);
  const s = status.data;
  useEffect(() => {
    if (inProgress(s?.state)) setWatched(true);
  }, [s?.state]);

  if (status.isPending) {
    return (
      <Card className="mb-6 flex items-center gap-3 p-5 text-sm text-muted sm:px-6">
        <Spinner /> Checking which version of the proxy runs…
      </Card>
    );
  }
  if (status.isError) {
    return (
      <div className="mb-6">
        <ErrorBox error={status.error} onRetry={() => status.refetch()} />
      </div>
    );
  }
  // Nothing to update until the proxy is installed: the steps below do that.
  if (!s?.installed) return null;

  const now = status.dataUpdatedAt;
  const quiet = s.checked_at === null || now - s.checked_at > UPDATER_QUIET_MS;
  const { icon, title, detail, action, needsUpdater, notice: stateNotice } = stateView(s, watched, now);
  const notice = needsUpdater && quiet ? <UpdaterNotice checkedAt={s.checked_at} /> : stateNotice;

  return (
    <Card className="mb-6 p-5 sm:p-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="flex min-w-0 flex-1 gap-3">
          <span className="mt-0.5 grid size-5 shrink-0 place-items-center">{icon}</span>
          <div className="min-w-0 text-sm" aria-live="polite">
            <h2 className="text-[15px] leading-6 font-medium">{title}</h2>
            <p className="mt-0.5 text-muted">{detail}</p>
          </div>
        </div>
        {/* Without an updater that ever asked, an update would wait forever: the notice says what to do. */}
        {action !== undefined && s.checked_at !== null && (
          <Button variant="primary" busy={update.isPending} onClick={() => update.mutate()}>
            {action}
          </Button>
        )}
      </div>
      {update.error && (
        <div className="mt-4">
          <ErrorBox error={update.error} />
        </div>
      )}
      {notice && <div className="mt-4">{notice}</div>}
    </Card>
  );
}

/** How the card shows one of the proxy's states. */
interface StateView {
  icon: ReactNode;
  title: string;
  detail: ReactNode;
  /** The Update button's label, in a state that has one. */
  action?: string;
  /** The state waits on the updater, so the card says so when the updater has gone quiet. */
  needsUpdater?: boolean;
  /** A warning of the state's own. */
  notice?: ReactNode;
}

/** The card for the proxy's state. `watched`: this page saw the update run. */
function stateView(s: ProxyUpdateStatus, watched: boolean, now: number): StateView {
  switch (s.state) {
    case "current":
      return {
        icon: <CheckCircle2 className="size-5 text-ok" aria-hidden />,
        title: watched ? "The proxy is updated" : "The proxy is up to date",
        detail: <>It runs version {s.latest}, the one this flaremail comes with.</>,
      };
    case "outdated":
      return {
        icon: <AlertTriangle className="size-5 text-warn" aria-hidden />,
        title: s.running ? "A new version of the proxy is available" : "flaremail cannot tell which version of the proxy runs",
        detail: s.running ? (
          <>
            Your server runs version {s.running}; this flaremail comes with {s.latest}. Updating takes a minute or two, and mail apps
            reconnect on their own.
          </>
        ) : (
          <>
            {s.running_error} This flaremail comes with version {s.latest}.
          </>
        ),
        action: "Update proxy",
        needsUpdater: true,
      };
    case "waiting":
      return {
        icon: <Spinner className="size-5 text-accent" />,
        title: "Waiting for your server",
        detail: "It asks flaremail once a minute whether to update, then builds the new version.",
        needsUpdater: true,
      };
    case "updating":
      return {
        icon: <Spinner className="size-5 text-accent" />,
        title: "Updating the proxy",
        detail: <>Your server is building version {s.latest}. This takes a minute or two, and mail apps reconnect on their own.</>,
        notice:
          s.requested_at !== null && now - s.requested_at > SLOW_BUILD_MS ? (
            <Notice tone="warn">This is taking longer than it should. On the server, {LOGS} shows what happened.</Notice>
          ) : null,
      };
    case "failed":
      return {
        icon: <XCircle className="size-5 text-danger" aria-hidden />,
        title: "The update failed",
        detail: <>The previous version is still running. On the server, {LOGS} shows why.</>,
        action: "Try again",
        needsUpdater: true,
      };
    case "unavailable":
      return {
        icon: <Circle className="size-5 text-faint" aria-hidden />,
        title: "flaremail cannot update the proxy",
        detail: "This deployment was built without the proxy's source, so it has no version to update it to.",
      };
    default:
      // A state from a newer Worker than this page: an empty card, as before.
      return { icon: null, title: "", detail: null };
  }
}

/** Says the server's updater never asked for updates, or has stopped asking, and what to do. */
function UpdaterNotice({ checkedAt }: { checkedAt: number | null }) {
  return checkedAt === null ? (
    <Notice tone="warn">
      To update the proxy from here, run the install command in step 2 below once more. It adds a small service that asks flaremail for
      updates; from then on, an Update button here is all you need.
    </Notice>
  ) : (
    <Notice tone="warn">
      Your server last asked flaremail for updates {relativeTime(checkedAt)}. Check that it is on and its updater is running:{" "}
      <Code>systemctl status flaremail-proxy-update</Code>.
    </Notice>
  );
}
