import { useEffect, useRef, useState, type ReactNode } from "react";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import {
  IMPORT_PROVIDERS,
  type CreateImportRequest,
  type ImportJob,
  type ImportProvider,
  type ImportProviderId,
  type ImportSecurity,
} from "@flaremail/api";
import { Download, ExternalLink, FileArchive, FolderInput } from "../../components/icons";
import { api } from "../../lib/api";
import { importFiles, type FileImportProgress } from "../../lib/fileImport";
import { formatBytes, relativeTime } from "../../lib/format";
import { importsQuery, keys, mbPath, meQuery } from "../../lib/queries";
import {
  Badge,
  Button,
  Card,
  CheckboxControl,
  Dialog,
  EmptyState,
  ErrorBox,
  Field,
  Form,
  IconTile,
  Input,
  Loading,
  Notice,
  PageHeader,
  PlainButton,
  Section,
  Select,
  cx,
  useConfirm,
  useToast,
} from "../../components/ui";

export const Route = createFileRoute("/settings/import")({
  validateSearch: (s: Record<string, unknown>): { mailbox?: string } => ({
    mailbox: typeof s.mailbox === "string" ? s.mailbox : undefined,
  }),
  component: ImportMail,
});

const count = (n: number) => n.toLocaleString();

function ImportMail() {
  const { data: me } = useSuspenseQuery(meQuery);
  const search = Route.useSearch();
  const navigate = useNavigate();
  const mailboxId = me.mailboxes.find((m) => m.id === search.mailbox)?.id ?? me.mailboxes[0]?.id;
  if (!mailboxId) {
    return (
      <>
        <PageHeader title="Import mail" />
        <EmptyState title="No mailboxes">Mail is imported into a mailbox, and you have none yet.</EmptyState>
      </>
    );
  }
  return (
    <>
      <PageHeader
        title="Import mail"
        description="Bring your existing mail into flaremail from Gmail, Yahoo, iCloud or another provider. Folders, dates, and read and starred state come along. Importing the same mail again skips what is already here."
        actions={
          me.mailboxes.length > 1 && (
            <Select
              aria-label="Mailbox"
              className="w-56"
              value={mailboxId}
              onValueChange={(v) => void navigate({ to: "/settings/import", search: { mailbox: v } })}
              items={me.mailboxes.map((m) => ({ value: m.id, label: m.display_name }))}
            />
          )
        }
      />
      <AccountImports key={`a-${mailboxId}`} mailboxId={mailboxId} />
      <FileImport key={`f-${mailboxId}`} mailboxId={mailboxId} />
    </>
  );
}

// ---------------------------------------------------------------- from an account

function AccountImports({ mailboxId }: { mailboxId: string }) {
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
      {list.isPending ? (
        <Loading />
      ) : list.isError ? (
        <ErrorBox error={list.error} onRetry={() => void list.refetch()} />
      ) : list.data.length === 0 ? (
        <Card>
          <EmptyState icon={<FolderInput className="size-8" />} title="No imports yet">
            Connect a Gmail, Yahoo, iCloud or other account, and its mail is copied into this mailbox.
          </EmptyState>
        </Card>
      ) : (
        <Card className="overflow-hidden">
          <ul aria-label="Imports" className="divide-y divide-line">
            {list.data.map((job) => (
              <ImportRow key={job.id} job={job} mailboxId={mailboxId} />
            ))}
          </ul>
        </Card>
      )}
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

function ProgressBar({ value, label }: { value: number; label: string }) {
  return (
    <div
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={value}
      className="h-1.5 overflow-hidden rounded-full bg-line"
    >
      <div className="h-full rounded-full bg-accent transition-[width] duration-500" style={{ width: `${value}%` }} />
    </div>
  );
}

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
  const details = [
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
      {job.folders.length > 0 && (
        <details className="text-[13px]">
          <summary className="cursor-pointer text-muted select-none">
            {job.folders.length === 1 ? "1 folder" : `${job.folders.length} folders`}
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
              {job.folders.map((f) => (
                <tr key={f.source} className="border-t border-line">
                  <td className="py-1 pr-4 break-all">{f.source}</td>
                  <td className="py-1 pr-4 break-all">{f.target}</td>
                  <td className="py-1 text-right whitespace-nowrap tabular-nums">
                    {f.done === f.total ? count(f.total) : `${count(f.done)} of ${count(f.total)}`}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </details>
      )}
    </li>
  );
}

function ProviderHelp({ provider }: { provider: ImportProvider }) {
  const text: Record<ImportProviderId, ReactNode> = {
    gmail: (
      <>
        Gmail needs an app password: turn on 2-Step Verification in your Google Account, then create one. Your normal
        Google password won't work. Gmail lets about 2.5 GB be downloaded a day, so a large account takes a few days; for
        those, a Google Takeout file (below) is faster.
      </>
    ),
    yahoo: <>Create an app password in your Yahoo account's security settings. Your normal password won't work.</>,
    aol: <>Create an app password in your AOL account's security settings. Your normal password won't work.</>,
    icloud: <>Create an app-specific password at account.apple.com. It needs two-factor authentication turned on.</>,
    fastmail: <>Create an app password under Settings, Privacy &amp; Security. Fastmail's Basic plan doesn't include IMAP.</>,
    zoho: (
      <>
        Turn on IMAP access in Zoho Mail's settings. With two-factor authentication on, use an app-specific password.
        Business accounts may need the server imappro.zoho.com.
      </>
    ),
    other: (
      <>
        Use the IMAP server your provider lists for mail apps. If your account uses two-step sign-in, you may need an app
        password instead of your normal one.
      </>
    ),
  };
  return (
    <Notice>
      {text[provider.id]}
      {provider.help_url && (
        <>
          {" "}
          <a href={provider.help_url} target="_blank" rel="noreferrer noopener" className="inline-flex items-center gap-0.5 font-medium text-accent underline">
            How to create one
            <ExternalLink className="size-3.5" aria-hidden />
          </a>
        </>
      )}
    </Notice>
  );
}

function ConnectDialog({ open, onClose, mailboxId }: { open: boolean; onClose: () => void; mailboxId: string }) {
  const [providerId, setProviderId] = useState<ImportProviderId>("gmail");
  const provider = IMPORT_PROVIDERS.find((p) => p.id === providerId)!;
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [changeServer, setChangeServer] = useState(false);
  const [host, setHost] = useState(provider.host);
  const [port, setPort] = useState(String(provider.port));
  const [security, setSecurity] = useState<ImportSecurity>(provider.security);
  const [includeTrash, setIncludeTrash] = useState(false);
  const qc = useQueryClient();
  const toast = useToast();
  const showServer = providerId === "other" || changeServer;

  const start = useMutation({
    mutationFn: () => {
      const body: CreateImportRequest = {
        provider: providerId,
        username: username.trim(),
        password,
        include_trash_and_junk: includeTrash,
        ...(showServer && { host: host.trim(), port: Number(port), security }),
      };
      return api<ImportJob>(`${mbPath(mailboxId)}/imports`, { method: "POST", body });
    },
    onSuccess: () => {
      toast.info("Import started. It keeps going if you close this page.");
      void qc.invalidateQueries({ queryKey: importsQuery(mailboxId).queryKey });
      onClose();
    },
  });

  const chooseProvider = (id: ImportProviderId) => {
    const p = IMPORT_PROVIDERS.find((x) => x.id === id)!;
    setProviderId(id);
    setHost(p.host);
    setPort(String(p.port));
    setSecurity(p.security);
    setChangeServer(false);
    start.reset();
  };
  const reset = () => {
    chooseProvider("gmail");
    setUsername("");
    setPassword("");
    setIncludeTrash(false);
  };
  const portNumber = Number(port);
  const canStart =
    username.trim() !== "" && password !== "" && (!showServer || (host.trim() !== "" && Number.isInteger(portNumber) && portNumber > 0));

  return (
    <Dialog
      open={open}
      onClose={onClose}
      onClosed={reset}
      title="Import from an account"
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" busy={start.isPending} disabled={!canStart} onClick={() => start.mutate()}>
            {start.isPending ? "Signing in…" : "Start import"}
          </Button>
        </>
      }
    >
      <Form
        className="flex flex-col gap-4"
        onSubmit={() => {
          if (canStart && !start.isPending) start.mutate();
        }}
      >
        <Select
          label="Provider"
          value={providerId}
          onValueChange={chooseProvider}
          items={IMPORT_PROVIDERS.map((p) => ({ value: p.id, label: p.name }))}
        />
        <ProviderHelp provider={provider} />
        <Field label="Email address" hint={providerId === "other" ? "Or the username your provider gave you." : undefined}>
          <Input
            value={username}
            onChange={(e) => setUsername(e.target.value)}
            inputMode="email"
            autoComplete="off"
            spellCheck={false}
            maxLength={320}
          />
        </Field>
        <Field label={provider.password_label}>
          <Input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="new-password" />
        </Field>
        {showServer ? (
          <div className="grid grid-cols-[1fr_6rem] gap-3 sm:grid-cols-[1fr_6rem_9rem]">
            <Field label="IMAP server">
              <Input value={host} onChange={(e) => setHost(e.target.value)} placeholder="imap.example.com" spellCheck={false} />
            </Field>
            <Field label="Port">
              <Input value={port} onChange={(e) => setPort(e.target.value.replace(/\D/g, ""))} inputMode="numeric" maxLength={5} />
            </Field>
            <Select
              label="Security"
              className="col-span-2 sm:col-span-1"
              value={security}
              onValueChange={(v) => {
                setSecurity(v);
                if (port === "993" || port === "143") setPort(v === "tls" ? "993" : "143");
              }}
              items={[
                { value: "tls", label: "SSL/TLS" },
                { value: "starttls", label: "STARTTLS" },
              ]}
            />
          </div>
        ) : (
          <p className="text-xs text-muted">
            Server {provider.host}, port {provider.port}.{" "}
            <PlainButton className="font-medium text-accent underline" onClick={() => setChangeServer(true)}>
              Change
            </PlainButton>
          </p>
        )}
        <label className="flex cursor-pointer items-start gap-2 text-sm">
          <CheckboxControl checked={includeTrash} onCheckedChange={setIncludeTrash} className="mt-0.5" />
          <span>
            Also import Trash and Spam
            <span className="block text-xs text-muted">They go to flaremail's Trash and Junk folders.</span>
          </span>
        </label>
        {start.error && <ErrorBox error={start.error} />}
        <p className="text-xs text-muted">
          flaremail only reads your old account; it never changes or deletes anything there. The password is kept in your
          Cloudflare account while the import runs, and deleted when it ends.
        </p>
      </Form>
    </Dialog>
  );
}

// ---------------------------------------------------------------- from a file

type Where = "inbox" | "archive" | "sent" | "named";

function baseName(fileName: string): string {
  return fileName.replace(/\.(mbox|mbx|eml)$/i, "").trim();
}

function FileImport({ mailboxId }: { mailboxId: string }) {
  const [files, setFiles] = useState<File[]>([]);
  const [where, setWhere] = useState<Where>("inbox");
  const [folderName, setFolderName] = useState("");
  const [progress, setProgress] = useState<FileImportProgress | null>(null);
  const [state, setState] = useState<"idle" | "running" | "done" | "stopped" | "failed">("idle");
  const [error, setError] = useState<unknown>(null);
  const [dragging, setDragging] = useState(false);
  const abort = useRef<AbortController | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const qc = useQueryClient();

  // Ask before leaving while files upload, and stop when this page goes away.
  useEffect(() => {
    if (state !== "running") return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [state]);
  useEffect(() => () => abort.current?.abort(), []);

  const choose = (list: FileList | null) => {
    const picked = [...(list ?? [])];
    if (picked.length === 0) return;
    setFiles(picked);
    setFolderName(picked.length === 1 ? baseName(picked[0]!.name) : "");
    setState("idle");
    setProgress(null);
    setError(null);
  };

  const run = async () => {
    const controller = new AbortController();
    abort.current = controller;
    setState("running");
    setError(null);
    try {
      const final = await importFiles({
        mailboxId,
        files,
        target: where === "named" ? { folder_name: folderName.trim() } : { folder: where },
        signal: controller.signal,
        onProgress: setProgress,
      });
      setProgress(final);
      setState(controller.signal.aborted ? "stopped" : "done");
    } catch (err) {
      if (controller.signal.aborted) {
        setState("stopped");
      } else {
        setError(err);
        setState("failed");
      }
    } finally {
      void qc.invalidateQueries({ queryKey: keys.mailbox(mailboxId) });
    }
  };

  const running = state === "running";
  const total = files.reduce((n, f) => n + f.size, 0);
  const percent = progress && progress.bytesTotal > 0 ? Math.round((progress.bytesRead / progress.bytesTotal) * 100) : 0;

  return (
    <Section
      title="From a file"
      description="Import an .mbox or .eml file, such as a Google Takeout export of Gmail, a mailbox exported from Apple Mail (Mailbox, Export Mailbox) or a Thunderbird folder file."
    >
      <Card
        className={cx("p-4 transition-colors", dragging && "border-accent bg-accent-soft/40")}
      >
        <div
          className="flex flex-col gap-4"
          onDragOver={(e) => {
            if (running) return;
            e.preventDefault();
            setDragging(true);
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={(e) => {
            e.preventDefault();
            setDragging(false);
            if (!running) choose(e.dataTransfer.files);
          }}
        >
          <div className="flex flex-wrap items-center gap-3">
            <IconTile tone="neutral">
              <FileArchive />
            </IconTile>
            <div className="min-w-0 flex-1 text-sm">
              {files.length === 0 ? (
                <span className="text-muted">Choose files, or drop them here.</span>
              ) : (
                <>
                  <span className="font-medium break-all">
                    {files.length === 1 ? files[0]!.name : `${files.length} files`}
                  </span>
                  <span className="block text-[13px] text-muted">{formatBytes(total)}</span>
                </>
              )}
            </div>
            <input
              ref={input}
              type="file"
              multiple
              hidden
              onChange={(e) => {
                choose(e.target.files);
                e.target.value = "";
              }}
            />
            <Button disabled={running} onClick={() => input.current?.click()}>
              {files.length ? "Choose other files" : "Choose files"}
            </Button>
          </div>

          {files.length > 0 && (
            <>
              <div className="grid gap-3 sm:grid-cols-2">
                <Select
                  label="Put messages in"
                  hint="Messages from Google Takeout go to the folder of their Gmail label instead."
                  disabled={running}
                  value={where}
                  onValueChange={setWhere}
                  items={[
                    { value: "inbox", label: "Inbox" },
                    { value: "archive", label: "Archive" },
                    { value: "sent", label: "Sent" },
                    { value: "named", label: "A folder named…" },
                  ]}
                />
                {where === "named" && (
                  <Field label="Folder name" hint="Created if it doesn't exist. Use / for a folder inside another.">
                    <Input value={folderName} disabled={running} onChange={(e) => setFolderName(e.target.value)} maxLength={255} />
                  </Field>
                )}
              </div>

              {progress && (
                <div className="flex flex-col gap-2">
                  {running && <ProgressBar value={percent} label="Importing files" />}
                  <p className="text-[13px] text-muted">
                    {[
                      running && progress.fileCount > 1 && `File ${progress.fileIndex + 1} of ${progress.fileCount}`,
                      running && `${formatBytes(progress.bytesRead)} of ${formatBytes(progress.bytesTotal)} read`,
                      `${count(progress.imported)} imported`,
                      progress.duplicates > 0 && `${count(progress.duplicates)} already here`,
                      progress.skipped > 0 && `${count(progress.skipped)} skipped`,
                      progress.resumed > 0 && `${count(progress.resumed)} done in an earlier try`,
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </p>
                </div>
              )}
              {state === "done" && <Notice tone="ok">Import finished.</Notice>}
              {state === "stopped" && (
                <Notice>Stopped. Choose the same file again to continue where it stopped.</Notice>
              )}
              {state === "failed" && <ErrorBox error={error} title="The import stopped" />}

              <div className="flex flex-wrap items-center justify-between gap-3">
                <p className="text-xs text-muted">
                  {running
                    ? "Keep this page open while the files upload."
                    : "Your browser reads the file and uploads it message by message. Keep this page open until it finishes."}
                </p>
                {running ? (
                  <Button variant="danger" onClick={() => abort.current?.abort()}>
                    Stop
                  </Button>
                ) : (
                  state !== "done" && (
                    <Button
                      variant="primary"
                      disabled={where === "named" && folderName.trim() === ""}
                      onClick={() => void run()}
                    >
                      {state === "stopped" || state === "failed" ? "Continue import" : "Start import"}
                    </Button>
                  )
                )}
              </div>
            </>
          )}
        </div>
      </Card>
    </Section>
  );
}
