// Setting up the proxy for mail apps, in three steps: point a name at the
// owner's server (flaremail adds the DNS record), run the install command
// there, and test it the way a mail app reaches it. Used by setup's Mail apps
// page and by Admin → Mail apps. See apps/worker/src/http/routes/proxy.ts.

import type { ReactNode } from "react";
import { useMutation, useQuery, useQueryClient, type UseMutationResult } from "@tanstack/react-query";
import type { ProxyHostnameCheck, ProxySettings, ProxyTestResult } from "@flaremail/api";
import { AlertTriangle, CheckCircle2, XCircle } from "./icons";
import { api } from "../lib/api";
import { useDebounced } from "../lib/debounce";
import { proxyQuery } from "../lib/queries";
import { Button, cx, ErrorBox, Field, Input, Notice, SecretField, Spinner } from "./ui";

export interface MailServerDraft {
  hostname: string;
  ipv4: string;
  ipv6: string;
}

const IPV4 = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;
const looksLikeHost = (s: string) => /^[a-z0-9-]+(\.[a-z0-9-]+){2,}$/.test(s);

/** Whether the server's DNS record matches what is typed. */
export function mailServerSaved(saved: ProxySettings | undefined, draft: MailServerDraft): boolean {
  return Boolean(
    saved?.hostname &&
      saved.hostname === draft.hostname.trim().toLowerCase() &&
      saved.ipv4 === draft.ipv4.trim() &&
      (saved.ipv6 ?? "") === draft.ipv6.trim(),
  );
}

function Stage({ n, title, done, disabled, children }: { n: number; title: string; done?: boolean; disabled?: boolean; children: ReactNode }) {
  return (
    <section className={cx("flex gap-4", disabled && "opacity-50")} aria-disabled={disabled || undefined}>
      <span
        className={cx(
          "grid size-7 shrink-0 place-items-center rounded-full border text-[13px]",
          done ? "border-transparent bg-accent text-accent-fg" : "border-line-strong",
        )}
      >
        {done ? <CheckCircle2 className="size-4" aria-label="Done" /> : n}
      </span>
      <div className="min-w-0 flex-1">
        <h2 className="mb-2 text-[15px] leading-7 font-medium">{title}</h2>
        <div className="flex flex-col gap-4 text-sm text-muted">{children}</div>
      </div>
    </section>
  );
}

function Messages({ problems, warnings }: { problems: string[]; warnings: string[] }) {
  return (
    <>
      {problems.map((p) => (
        <p key={p} role="alert" className="flex gap-2 text-[13px] text-danger">
          <XCircle className="mt-0.5 size-4 shrink-0" aria-hidden />
          {p}
        </p>
      ))}
      {warnings.map((w) => (
        <p key={w} className="flex gap-2 text-[13px] text-warn">
          <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden />
          {w}
        </p>
      ))}
    </>
  );
}

export function MailServerSetup({ draft, onChange }: { draft: MailServerDraft; onChange: (patch: Partial<MailServerDraft>) => void }) {
  const saved = useQuery(proxyQuery);
  const isSaved = mailServerSaved(saved.data, draft);
  const test = useMutation({
    mutationFn: () => api<ProxyTestResult>("/v1/proxy/test", { method: "POST", body: {} }),
  });
  const installed = test.data?.ok;
  return (
    <div className="flex flex-col gap-8">
      <Stage n={1} title="Point a name at your server" done={isSaved}>
        <PointName draft={draft} onChange={onChange} saved={saved.data} isSaved={isSaved} onPointed={() => test.reset()} />
      </Stage>

      <Stage n={2} title="Install the proxy" done={installed} disabled={!isSaved}>
        <InstallProxy saved={isSaved ? saved.data : undefined} />
      </Stage>

      <Stage n={3} title="Test it" done={installed} disabled={!isSaved}>
        <TestProxy test={test} disabled={!isSaved} hostname={saved.data?.hostname} />
      </Stage>
    </div>
  );
}

/** Whether the typed name can point at the typed addresses, asked once typing pauses. */
function useHostnameCheck(hostname: string, ipv4: string, ipv6: string, enabled: boolean) {
  const checkFor = useDebounced({ hostname, ipv4, ipv6 });
  const check = useQuery({
    queryKey: ["proxy", "hostname-check", checkFor] as const,
    queryFn: () =>
      api<ProxyHostnameCheck>("/v1/proxy/hostname-check", {
        query: { hostname: checkFor.hostname, ipv4: checkFor.ipv4, ipv6: checkFor.ipv6 },
      }),
    enabled: looksLikeHost(checkFor.hostname) && enabled,
    staleTime: 30_000,
    retry: false,
  });
  // An answer about what is typed now, not what was typed before.
  const current = check.data && check.data.hostname === hostname && checkFor.ipv4 === ipv4 && checkFor.ipv6 === ipv6 ? check.data : undefined;
  return { check, current };
}

function PointName({
  draft,
  onChange,
  saved,
  isSaved,
  onPointed,
}: {
  draft: MailServerDraft;
  onChange: (patch: Partial<MailServerDraft>) => void;
  saved: ProxySettings | undefined;
  isSaved: boolean;
  onPointed: () => void;
}) {
  const qc = useQueryClient();
  const hostname = draft.hostname.trim().toLowerCase();
  const ipv4 = draft.ipv4.trim();
  const ipv6 = draft.ipv6.trim();
  const { check, current } = useHostnameCheck(hostname, ipv4, ipv6, !isSaved);
  const point = useMutation({
    mutationFn: () => api<ProxySettings>("/v1/proxy", { method: "PUT", body: { hostname, ipv4, ipv6: ipv6 || null } }),
    onSuccess: (s) => {
      qc.setQueryData(proxyQuery.queryKey, s);
      onPointed();
    },
  });
  const ipError = ipv4 && !IPV4.test(ipv4) ? "An IPv4 address, such as 203.0.113.10." : undefined;
  const canPoint = Boolean(!isSaved && looksLikeHost(hostname) && IPV4.test(ipv4) && current && current.problems.length === 0);
  return (
    <>
      <p>
        Any Linux server with a public IP address works, such as a small VPS. Mail apps use the name as their incoming and outgoing
        server; flaremail adds its DNS record.
      </p>
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Server's IPv4 address" error={ipError}>
          <Input
            value={draft.ipv4}
            onChange={(e) => onChange({ ipv4: e.target.value.trim() })}
            placeholder="203.0.113.10"
            inputMode="decimal"
            spellCheck={false}
          />
        </Field>
        <Field
          label="IPv6 address (optional)"
          hint="Enter it if the server has one. The proxy reaches flaremail over IPv6 when it can, and flaremail tells the proxy apart from other callers by these addresses."
        >
          <Input value={draft.ipv6} onChange={(e) => onChange({ ipv6: e.target.value.trim() })} placeholder="2001:db8::10" spellCheck={false} />
        </Field>
      </div>
      <Field label="Mail server name" hint="Many mail apps find a server called mail.your-domain on their own.">
        <Input value={draft.hostname} onChange={(e) => onChange({ hostname: e.target.value.trim().toLowerCase() })} spellCheck={false} />
      </Field>
      {check.isFetching && (
        <p className="flex items-center gap-2">
          <Spinner /> Checking {hostname}…
        </p>
      )}
      {check.isError && <ErrorBox error={check.error} />}
      {current && !check.isFetching && <Messages problems={current.problems} warnings={current.warnings} />}
      {point.error && <ErrorBox error={point.error} />}
      {isSaved ? (
        <p className="flex items-center gap-2 text-fg">
          <CheckCircle2 className="size-4 text-ok" aria-hidden />
          {saved!.hostname} points at {[saved!.ipv4, saved!.ipv6].filter(Boolean).join(" and ")}, DNS only.
        </p>
      ) : (
        <Button variant="primary" className="self-start" disabled={!canPoint} busy={point.isPending} onClick={() => point.mutate()}>
          {saved?.hostname ? "Update DNS record" : "Add DNS record"}
        </Button>
      )}
    </>
  );
}

/** How to install the proxy, once its name points at the server (`saved` is set). */
function InstallProxy({ saved }: { saved: ProxySettings | undefined }) {
  return (
    <>
      <p>
        Sign in to the server over SSH and run this. It installs Docker if the server has none, builds flaremail's proxy, and starts it on
        ports 80, 993, 995, 465 and 587. It also adds a small service that asks flaremail for updates, so you update the proxy later
        from Admin → Mail apps, without signing in to the server.
      </p>
      {saved?.install_command ? (
        <SecretField label="Install command" value={saved.install_command} />
      ) : saved ? (
        <Notice tone="warn">
          flaremail does not know its API address yet. Open this page on the Worker's workers.dev address to see the command.
        </Notice>
      ) : null}
      <p className="text-[13px]">
        The proxy stores no mail: it turns each mail app's IMAP, POP3 and SMTP commands into calls to flaremail. If your provider has a
        firewall of its own, allow those ports there.
      </p>
    </>
  );
}

function TestProxy({
  test,
  disabled,
  hostname,
}: {
  test: UseMutationResult<ProxyTestResult, Error, void>;
  disabled: boolean;
  hostname: string | null | undefined;
}) {
  return (
    <>
      <p>flaremail connects to the proxy the way a mail app does, on every port, and checks its certificate.</p>
      <Button className="self-start" disabled={disabled} busy={test.isPending} onClick={() => test.mutate()}>
        {test.data ? "Test again" : "Test the proxy"}
      </Button>
      {test.isPending && (
        <p className="text-[13px]">The first test can take half a minute while the proxy gets its certificate from Let's Encrypt.</p>
      )}
      {test.error && <ErrorBox error={test.error} />}
      {test.data && !test.isPending && <TestChecks checks={test.data.checks} />}
      {test.data?.ok && (
        <Notice tone="ok">
          The proxy works. In a mail app, use <strong>{hostname}</strong> as the server, the full email address as the username, and an
          app password from Settings → Mail apps.
        </Notice>
      )}
    </>
  );
}

function TestChecks({ checks }: { checks: ProxyTestResult["checks"] }) {
  return (
    <ul className="flex flex-col gap-2.5" aria-label="Test results">
      {checks.map((c) => (
        <li key={c.id} className="flex gap-2.5">
          {c.ok ? (
            <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-ok" aria-label="Works" />
          ) : (
            <XCircle className="mt-0.5 size-4 shrink-0 text-danger" aria-label="Failed" />
          )}
          <span className="min-w-0">
            <span className="font-medium text-fg">{c.label}</span>
            <span className="block text-[13px] break-words">{c.detail}</span>
          </span>
        </li>
      ))}
    </ul>
  );
}
