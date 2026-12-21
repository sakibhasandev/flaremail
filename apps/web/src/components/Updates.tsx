// New flaremail releases and the workflow that keeps the owner's copy up to
// date, for the owner: the notice at the top of every Admin page when a
// release is out, and the Updates section of Admin → Overview. The Worker
// reads the latest release from GitHub once a day (packages/core/src/updates.ts).
//
// The Deploy to Cloudflare button leaves the Update flaremail workflow out of
// the copy it makes, so a copy cannot update itself until the owner adds it.
// "Add the update workflow" opens GitHub's new-file page in the copy with the
// workflow filled in; the owner clicks Commit changes.

import { useState, type FormEvent, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { UpdateStatus } from "@flaremail/api";
import { api } from "../lib/api";
import { relativeTime } from "../lib/format";
import { dismissedRelease } from "../lib/prefs";
import { updatesQuery } from "../lib/queries";
import { AlertTriangle, CheckCircle2, Circle, ExternalLink, Info, X } from "./icons";
import { Button, Card, cx, ErrorBox, IconButton, Input, LinkButton, Loading, Section } from "./ui";

const UPDATING_HELP = "https://github.com/sakibhasandev/flaremail#updating";
/** Copies take a release within a day; one still behind after two days has stopped updating itself. */
const OVERDUE_MS = 2 * 24 * 60 * 60_000;

const isOverdue = (s: UpdateStatus) => s.latest !== null && Date.now() - s.latest.published_at > OVERDUE_MS;

function External({ href, children }: { href: string; children: ReactNode }) {
  return (
    <a href={href} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 font-medium text-accent hover:underline">
      {children}
      <ExternalLink className="size-3.5" aria-hidden />
    </a>
  );
}

/** Opens GitHub's page that adds the workflow to the copy. */
function AddWorkflow({ href, size = "md" }: { href: string; size?: "sm" | "md" }) {
  return (
    <LinkButton variant="primary" size={size} href={href} target="_blank" rel="noreferrer">
      Add the update workflow
      <ExternalLink className="size-3.5" aria-hidden />
    </LinkButton>
  );
}

/** At the top of every Admin page while a newer release is out, until the owner closes it for that release. */
export function UpdateBanner() {
  const { data: s } = useQuery(updatesQuery);
  const [dismissed, setDismissed] = useState(() => dismissedRelease.get());
  const latest = s?.latest;
  if (!s?.update_available || !latest || dismissed === latest.version) return null;
  const overdue = isOverdue(s);
  const addWorkflow = overdue && s.workflow !== "found" ? s.add_workflow_url : null;
  const close = () => {
    dismissedRelease.set(latest.version);
    setDismissed(latest.version);
  };
  let detail: string;
  if (!overdue) detail = `This deployment runs ${s.version}. Your copy's Update flaremail workflow takes new releases within a day.`;
  else if (addWorkflow)
    detail =
      "Your copy updates itself through the Update flaremail workflow, which the Deploy button leaves out. Add it once: GitHub opens with the file filled in, and you click Commit changes.";
  else if (s.workflow === "found")
    detail = "Your copy has the Update flaremail workflow, but it has not taken the release: it may be turned off, or stopped on a conflict.";
  else
    detail =
      "Your copy updates itself through the Update flaremail workflow in its GitHub repository. It may be missing (the Deploy button leaves it out), turned off, or stopped on a conflict.";
  return (
    <div
      role="status"
      className={cx(
        "mb-6 flex animate-rise-in items-start gap-3 rounded-xl border py-3 pr-2 pl-4 text-sm",
        overdue ? "border-warn/30 bg-warn-soft" : "border-accent/25 bg-accent-soft/50",
      )}
    >
      {overdue ? (
        <AlertTriangle className="mt-0.5 size-5 shrink-0 text-warn" aria-hidden />
      ) : (
        <Info className="mt-0.5 size-5 shrink-0 text-accent" aria-hidden />
      )}
      <div className="min-w-0 flex-1">
        <p className="font-medium">
          {overdue
            ? `flaremail ${latest.version} came out ${relativeTime(latest.published_at)}, and this deployment still runs ${s.version}`
            : `flaremail ${latest.version} is available`}
        </p>
        <p className="mt-0.5 text-muted">{detail}</p>
        <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-2">
          {addWorkflow && <AddWorkflow href={addWorkflow} size="sm" />}
          {overdue && !addWorkflow && <External href={UPDATING_HELP}>How to update</External>}
          <External href={latest.url}>What's new</External>
        </div>
      </div>
      <IconButton label="Hide until the next release" onClick={close}>
        <X className="size-4" />
      </IconButton>
    </div>
  );
}

/** Admin → Overview: the version this deployment runs, the latest release, and the copy's update workflow. */
export function UpdatesSection() {
  const status = useQuery(updatesQuery);

  let body: ReactNode;
  if (status.isPending) body = <Loading label="Checking for updates…" />;
  else if (status.isError) body = <ErrorBox error={status.error} onRetry={() => status.refetch()} />;
  else {
    body = (
      <Card>
        <ul className="divide-y divide-line">
          <ReleaseRow s={status.data} />
          <AutomaticUpdates s={status.data} />
        </ul>
      </Card>
    );
  }
  return (
    <Section title="Updates" description="flaremail checks GitHub once a day for a new release, and says so here and at the top of Admin.">
      {body}
    </Section>
  );
}

/** The version this deployment runs, whether a newer release is out, and when GitHub was last checked. */
function ReleaseRow({ s }: { s: UpdateStatus }) {
  return (
    <li className="flex gap-4 px-4 py-3.5">
      {s.update_available ? (
        <AlertTriangle className="mt-px size-5 shrink-0 text-warn" aria-label="Update available" />
      ) : s.latest ? (
        <CheckCircle2 className="mt-px size-5 shrink-0 text-ok" aria-label="Up to date" />
      ) : (
        <Circle className="mt-px size-5 shrink-0 text-faint" aria-hidden />
      )}
      <div className="min-w-0 text-sm">
        <p className="font-medium">flaremail {s.version}</p>
        <p className="mt-0.5 text-muted">
          {s.update_available && s.latest ? (
            <>
              Version {s.latest.version} came out {relativeTime(s.latest.published_at)}.{" "}
              <External href={s.latest.url}>What's new</External>
            </>
          ) : s.latest ? (
            "This is the latest release."
          ) : s.check_error ? (
            "flaremail could not find out which release is the latest."
          ) : (
            "flaremail has no release yet."
          )}
        </p>
        <p className="mt-1 text-xs text-faint">
          {s.check_error
            ? `The last check, ${relativeTime(s.checked_at)}, failed: ${s.check_error} flaremail tries again within an hour.`
            : `Checked ${relativeTime(s.checked_at)} on GitHub. flaremail checks once a day.`}
        </p>
      </div>
    </li>
  );
}

/** Whether the copy has the workflow, the button that adds it, and the copy's address. */
function AutomaticUpdates({ s }: { s: UpdateStatus }) {
  const qc = useQueryClient();
  const [editing, setEditing] = useState(false);
  const [address, setAddress] = useState("");
  const save = useMutation({
    mutationFn: (copy: string | null) => api<UpdateStatus>("/v1/updates", { method: "PUT", body: { copy } }),
    onSuccess: (next) => {
      qc.setQueryData(updatesQuery.queryKey, next);
      setEditing(false);
    },
  });
  const check = useMutation({
    mutationFn: () => api<UpdateStatus>("/v1/updates/check", { method: "POST", body: {} }),
    onSuccess: (next) => qc.setQueryData(updatesQuery.queryKey, next),
  });
  const copy = s.copy;
  const edit = () => {
    setAddress(copy ? (copy.branch === "main" ? copy.url : `${copy.url}/tree/${copy.branch}`) : "");
    setEditing(true);
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    save.mutate(address.trim() || null);
  };
  const repoLink = copy && <External href={copy.url}>{copy.repo}</External>;

  let icon: ReactNode;
  let text: ReactNode;
  if (!copy) {
    icon = <Circle className="mt-px size-5 shrink-0 text-faint" aria-hidden />;
    text =
      "A copy of flaremail on GitHub, such as the one the Deploy button made, updates itself once it has the Update flaremail workflow. Enter your copy's address to add it. Deployed from your own clone with git pull? Then there is nothing to add.";
  } else if (s.workflow === "found") {
    icon = <CheckCircle2 className="mt-px size-5 shrink-0 text-ok" aria-label="On" />;
    text = <>Your copy, {repoLink}, has the Update flaremail workflow, which takes each release within a day.</>;
  } else {
    icon = <AlertTriangle className="mt-px size-5 shrink-0 text-warn" aria-label="Not set up" />;
    text = (
      <>
        Your copy, {repoLink}, updates itself once it has the Update flaremail workflow, which the Deploy button leaves out. Add it once:
        GitHub opens with the file filled in, and you click <span className="text-fg">Commit changes</span>.
        {s.workflow === "unknown" &&
          " flaremail cannot see whether your copy has it already: the repository is private, or the address is wrong."}
      </>
    );
  }

  return (
    <li className="flex gap-4 px-4 py-3.5">
      {icon}
      <div className="min-w-0 flex-1 text-sm">
        <p className="font-medium">Automatic updates</p>
        <p className="mt-0.5 text-muted">{text}</p>
        {editing || !copy ? (
          <form onSubmit={submit} className="mt-3 flex flex-wrap gap-2">
            <Input
              aria-label="Your copy's address on GitHub"
              placeholder="https://github.com/you/flaremail"
              value={address}
              onValueChange={(v) => setAddress(v)}
              className="min-w-0 flex-1 basis-64"
            />
            <Button type="submit" variant={copy ? "primary" : "secondary"} busy={save.isPending}>
              Save
            </Button>
            {editing && (
              <Button variant="ghost" onClick={() => setEditing(false)}>
                Cancel
              </Button>
            )}
          </form>
        ) : (
          <div className="mt-3 flex flex-wrap items-center gap-2">
            {s.workflow !== "found" && s.add_workflow_url && <AddWorkflow href={s.add_workflow_url} />}
            {s.workflow !== "found" && (
              <Button busy={check.isPending} onClick={() => check.mutate()}>
                Check again
              </Button>
            )}
            <Button variant="ghost" onClick={edit}>
              Change address
            </Button>
          </div>
        )}
        {(save.error ?? check.error) && (
          <div className="mt-3">
            <ErrorBox error={save.error ?? check.error} />
          </div>
        )}
      </div>
    </li>
  );
}
