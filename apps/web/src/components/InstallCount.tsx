// Admin → Overview → Install count: whether this deployment tells flaremail's
// install counter that it exists, once a day, and exactly what it sends
// (packages/core/src/install-count.ts). On unless the owner turns it off.

import { useId, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { InstallCountStatus } from "@flaremail/api";
import { api } from "../lib/api";
import { relativeTime } from "../lib/format";
import { installCountQuery } from "../lib/queries";
import { AlertTriangle, CheckCircle2, Circle, ExternalLink } from "./icons";
import { Card, ErrorBox, Loading, Section, Switch } from "./ui";

function icon(s: InstallCountStatus): ReactNode {
  if (s.enabled && s.sent_at && s.send_error) return <AlertTriangle className="mt-px size-5 shrink-0 text-warn" aria-label="Last send failed" />;
  if (s.enabled && s.sent_at) return <CheckCircle2 className="mt-px size-5 shrink-0 text-ok" aria-label="Sent" />;
  return <Circle className="mt-px size-5 shrink-0 text-faint" aria-hidden />;
}

function detail(s: InstallCountStatus): ReactNode {
  if (!s.enabled) return "Off. flaremail sends nothing about this deployment.";
  if (!s.sent_at) return `Not sent yet. flaremail sends it once a day, with the version you run (${s.version}).`;
  if (s.send_error) return `The last send, ${relativeTime(s.sent_at)}, failed: ${s.send_error} flaremail tries again tomorrow.`;
  return (
    <>
      Last sent {relativeTime(s.sent_at)}: ID <code className="font-mono">{s.install_id}</code>, version {s.version}.
    </>
  );
}

export function InstallCountSection() {
  const qc = useQueryClient();
  const status = useQuery(installCountQuery);
  const labelId = useId();
  const save = useMutation({
    mutationFn: (enabled: boolean) => api<InstallCountStatus>("/v1/install-count", { method: "PUT", body: { enabled } }),
    onSuccess: (next) => qc.setQueryData(installCountQuery.queryKey, next),
  });

  let body: ReactNode;
  if (status.isPending) body = <Loading />;
  else if (status.isError) body = <ErrorBox error={status.error} onRetry={() => status.refetch()} />;
  else {
    const s = status.data;
    body = (
      <Card>
        <div className="flex items-start gap-4 px-4 py-3.5">
          {icon(s)}
          <div className="min-w-0 flex-1 text-sm">
            <p id={labelId} className="font-medium">
              Count this install
            </p>
            <p className="mt-0.5 text-muted">
              Once a day, flaremail tells the project that this install exists, so its maintainer knows how many people use it. It sends a
              random ID and the version you run, nothing else: no domains, addresses, names or mail. Turning it off also removes this install
              from the count.
            </p>
            <p className="mt-1 text-xs text-faint">{detail(s)}</p>
            <a
              href={`${s.counter_url}/v1/count`}
              target="_blank"
              rel="noreferrer"
              className="mt-2 inline-flex items-center gap-1 text-xs font-medium text-accent hover:underline"
            >
              See the count
              <ExternalLink className="size-3" aria-hidden />
            </a>
          </div>
          <Switch
            aria-labelledby={labelId}
            checked={save.isPending ? save.variables : s.enabled}
            disabled={save.isPending}
            onCheckedChange={(on) => save.mutate(on)}
            className="mt-0.5"
          />
        </div>
        {save.error && (
          <div className="pr-4 pb-3.5 pl-13">
            <ErrorBox error={save.error} />
          </div>
        )}
      </Card>
    );
  }
  return (
    <Section title="Install count" description="How flaremail's maintainer learns how many people use flaremail, and exactly what this deployment sends for it.">
      {body}
    </Section>
  );
}
