// Imports from another provider's account, and how each is getting on.

import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { ImportJob } from "@flaremail/api";
import { Download, FolderInput } from "../icons";
import { api } from "../../lib/api";
import { relativeTime } from "../../lib/format";
import { importsQuery, mbPath } from "../../lib/queries";
import { Badge, Button, Card, EmptyState, IconTile, QueryList, Section, cx, useConfirm, useToast } from "../ui";
import { ConnectDialog } from "./ConnectDialog";
import { count, ProgressBar } from "./progress";

export function AccountImports({ mailboxId }: { mailboxId: string }) {
  const list = useQuery(importsQuery(mailboxId));
  const [connecting, setConnecting] = useState(false);
  return (
    <Section
      title="From another email account"
      description="flaremail signs in to your old account and copies its mail here. It keeps going on its own, so you can close this page."
      actions={
        <Button variant="primary" onClick={() => setConnecting(true)}>
          Import from an account
        </Button>
      }
    >
      <QueryList
        query={list}
        empty={
          <EmptyState icon={<FolderInput className="size-8" />} title="No imports yet">
            Connect a Gmail, Yahoo, iCloud or other account, and its mail is copied into this mailbox.
          </EmptyState>
        }
        retry
      >
        {(items) => (
          <Card className="overflow-hidden">
            <ul aria-label="Imports" className="divide-y divide-line">
              {items.map((job) => (
                <ImportRow key={job.id} job={job} mailboxId={mailboxId} />
              ))}
            </ul>
          </Card>
        )}
      </QueryList>
      <p className="mt-3 max-w-2xl text-[13px] text-muted">
        Outlook.com and Microsoft 365 can't be imported this way, because Microsoft doesn't let other services sign in to
        them with a password. Instead, add both accounts to a mail app such as Thunderbird (see Mail apps) and drag the
        folders across.
      </p>
      <ConnectDialog open={connecting} onClose={() => setConnecting(false)} mailboxId={mailboxId} />
    </Section>
  );
}

const STATUS: Record<ImportJob["status"], { label: string; tone: "accent" | "warn" | "ok" | "danger" | "neutral" }> = {
  running: { label: "Importing", tone: "accent" },
  waiting: { label: "Paused", tone: "warn" },
  done: { label: "Done", tone: "ok" },
  failed: { label: "Stopped", tone: "danger" },
};

function ImportRow({ job, mailboxId }: { job: ImportJob; mailboxId: string }) {
  const qc = useQueryClient();
  const toast = useToast();
  const confirm = useConfirm();
  const active = job.status === "running" || job.status === "waiting";
  const handled = job.imported + job.duplicates + job.skipped;
  const percent = job.total > 0 ? Math.min(100, Math.round((handled / job.total) * 100)) : 0;
  const remove = useMutation({
    mutationFn: () => api(`${mbPath(mailboxId)}/imports/${job.id}`, { method: "DELETE" }),
    onSuccess: () => {
      if (active) toast.info("Import stopped. The mail it copied stays.");
      void qc.invalidateQueries({ queryKey: importsQuery(mailboxId).queryKey });
    },
    onError: (e) => toast.error(e),
  });
  const status = STATUS[job.status];
  const details = importDetails(job, active, handled);

  return (
    <li className="flex flex-col gap-3 px-4 py-3">
      <div className="flex items-center gap-4">
        <IconTile tone={job.status === "failed" ? "danger" : job.status === "done" ? "ok" : "accent"}>
          <Download />
        </IconTile>
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-sm font-medium">
            <span className="min-w-0 break-all">{job.account}</span>
            <Badge tone={status.tone}>{status.label}</Badge>
          </span>
          <span className="text-[13px] text-muted">{details.join(" · ")}</span>
        </div>
        <Button
          size="sm"
          variant={active ? "danger" : "secondary"}
          busy={remove.isPending}
          onClick={async () => {
            if (active) {
              const ok = await confirm({
                title: "Stop this import?",
                description: "The mail it has copied stays. If you start it again later, it skips what is already here.",
                confirmLabel: "Stop import",
                danger: true,
              });
              if (!ok) return;
            }
            remove.mutate();
          }}
        >
          {active ? "Stop" : "Remove"}
        </Button>
      </div>
      {active && <ProgressBar value={percent} label={`Importing ${job.account}`} />}
      {job.error && (
        <p className={cx("text-[13px]", job.status === "failed" ? "text-danger" : "text-warn")}>
          {job.error.message}
          {job.status === "waiting" && job.retry_at && (
            <> It tries again at {new Date(job.retry_at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}.</>
          )}
        </p>
      )}
      {job.folders.length > 0 && <ImportFolders folders={job.folders} />}
    </li>
  );
}

/** The line under an import's account: how far it got, what it found already here or skipped, and when it started or finished. */
function importDetails(job: ImportJob, active: boolean, handled: number): string[] {
  return [
    job.status === "running" && job.total === 0
      ? "Looking at the folders…"
      : active
        ? `${count(handled)} of ${count(job.total)} messages`
        : `${count(job.imported)} imported`,
    active && job.imported > 0 && `${count(job.imported)} imported`,
    job.duplicates > 0 && `${count(job.duplicates)} already here`,
    job.skipped > 0 && `${count(job.skipped)} skipped`,
    job.finished_at ? `Finished ${relativeTime(job.finished_at)}` : `Started ${relativeTime(job.created_at)}`,
  ].filter((d): d is string => typeof d === "string");
}

/** An import's folders, each with where it goes and how many of its messages are copied, folded away until opened. */
function ImportFolders({ folders }: { folders: ImportJob["folders"] }) {
  return (
    <details className="text-[13px]">
      <summary className="cursor-pointer text-muted select-none">
        {folders.length === 1 ? "1 folder" : `${folders.length} folders`}
      </summary>
      <table className="mt-2 w-full">
        <thead>
          <tr className="text-left text-xs text-muted">
            <th className="py-1 pr-4 font-medium">From</th>
            <th className="py-1 pr-4 font-medium">Into</th>
            <th className="py-1 text-right font-medium">Messages</th>
          </tr>
        </thead>
        <tbody>
          {folders.map((f) => (
            <tr key={f.source} className="border-t border-line">
              <td className="py-1 pr-4 break-all">{f.source}</td>
              <td className="py-1 pr-4 break-all">{f.target}</td>
              {f.error ? (
                // A folder the provider would not open was left out, and the import went on.
                <td className="py-1 text-right text-warn" title={f.error}>
                  Could not be opened
                </td>
              ) : (
                <td className="py-1 text-right whitespace-nowrap tabular-nums">
                  {f.done === f.total ? count(f.total) : `${count(f.done)} of ${count(f.total)}`}
                </td>
              )}
            </tr>
          ))}
        </tbody>
      </table>
    </details>
  );
}
