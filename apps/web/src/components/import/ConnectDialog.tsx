// Connecting the account to import from.

import { useState, type ReactNode } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import {
  IMPORT_PROVIDERS,
  type CreateImportRequest,
  type ImportJob,
  type ImportProvider,
  type ImportProviderId,
  type ImportSecurity,
} from "@flaremail/api";
import { ExternalLink } from "../icons";
import { api } from "../../lib/api";
import { importsQuery, mbPath } from "../../lib/queries";
import { Button, CheckboxControl, Dialog, ErrorBox, Field, Form, Input, Notice, PlainButton, Select, useToast } from "../ui";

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

export function ConnectDialog({ open, onClose, mailboxId }: { open: boolean; onClose: () => void; mailboxId: string }) {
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
