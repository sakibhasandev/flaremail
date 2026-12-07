// Setting up the proxy for mail apps, in three steps: point a name at the
// owner's server (flaremail adds the DNS record), run the install command
// there, and test it the way a mail app reaches it. Used by setup's Mail apps
// page and by Admin → Mail apps. See apps/worker/src/http/routes/proxy.ts.

import { useEffect, useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { ProxyHostnameCheck, ProxySettings, ProxyTestResult } from "@flaremail/api";
import { AlertTriangle, CheckCircle2, XCircle } from "./icons";
import { api } from "../lib/api";
import { proxyQuery } from "../lib/queries";
import { Button, cx, ErrorBox, Field, Input, Notice, SecretField, Spinner } from "./ui";

export interface MailServerDraft {
  hostname: string;
  ipv4: string;
  ipv6: string;
}

const IPV4 = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;
const looksLikeHost = (s: string) => /^[a-z0-9-]+(\.[a-z0-9-]+){2,}$/.test(s);

function useDebounced<T>(value: T, ms = 400): T {
  const [v, setV] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setV(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return v;
}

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
  const qc = useQueryClient();
  const saved = useQuery(proxyQuery);
  const hostname = draft.hostname.trim().toLowerCase();
  const ipv4 = draft.ipv4.trim();
  const ipv6 = draft.ipv6.trim();
  const isSaved = mailServerSaved(saved.data, draft);

  const checkFor = useDebounced({ hostname, ipv4, ipv6 });
  const check = useQuery({
    queryKey: ["proxy", "hostname-check", checkFor] as const,
    queryFn: () =>
      api<ProxyHostnameCheck>("/v1/proxy/hostname-check", {
        query: { hostname: checkFor.hostname, ipv4: checkFor.ipv4, ipv6: checkFor.ipv6 },
      }),
    enabled: looksLikeHost(checkFor.hostname) && !isSaved,
    staleTime: 30_000,
    retry: false,
  });
  const checked = check.data && check.data.hostname === hostname && checkFor.ipv4 === ipv4 && checkFor.ipv6 === ipv6;

  const point = useMutation({
    mutationFn: () => api<ProxySettings>("/v1/proxy", { method: "PUT", body: { hostname, ipv4, ipv6: ipv6 || null } }),
    onSuccess: (s) => {
      qc.setQueryData(proxyQuery.queryKey, s);
      test.reset();
    },
  });
  const test = useMutation({
    mutationFn: () => api<ProxyTestResult>("/v1/proxy/test", { method: "POST", body: {} }),
  });

  const ipError = ipv4 && !IPV4.test(ipv4) ? "An IPv4 address, such as 203.0.113.10." : undefined;
  const canPoint = Boolean(!isSaved && looksLikeHost(hostname) && IPV4.test(ipv4) && checked && check.data!.problems.length === 0);
  const installed = test.data?.ok;

  return (
    <div className="flex flex-col gap-8">
      <Stage n={1} title="Point a name at your server" done={isSaved}>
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
          <Field label="IPv6 address (optional)">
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
        {checked && !check.isFetching && <Messages problems={check.data!.problems} warnings={check.data!.warnings} />}
        {point.error && <ErrorBox error={point.error} />}
        {isSaved ? (
          <p className="flex items-center gap-2 text-fg">
            <CheckCircle2 className="size-4 text-ok" aria-hidden />
            {saved.data!.hostname} points at {[saved.data!.ipv4, saved.data!.ipv6].filter(Boolean).join(" and ")}, DNS only.
          </p>
        ) : (
          <Button variant="primary" className="self-start" disabled={!canPoint} busy={point.isPending} onClick={() => point.mutate()}>
            {saved.data?.hostname ? "Update DNS record" : "Add DNS record"}
          </Button>
        )}
      </Stage>

      <Stage n={2} title="Install the proxy" done={installed} disabled={!isSaved}>
        <p>
          Sign in to the server over SSH and run this. It installs Docker if the server has none, builds flaremail's proxy, and starts it on
          ports 80, 993, 995, 465 and 587. It also adds a small service that asks flaremail for updates, so you update the proxy later
          from Admin → Mail apps, without signing in to the server.
        </p>
        {isSaved && saved.data?.install_command ? (
          <SecretField label="Install command" value={saved.data.install_command} />
        ) : isSaved ? (
          <Notice tone="warn">
            flaremail does not know its API address yet. Open this page on the Worker's workers.dev address to see the command.
          </Notice>
        ) : null}
        <p className="text-[13px]">
          The proxy stores no mail: it turns each mail app's IMAP, POP3 and SMTP commands into calls to flaremail. If your provider has a
          firewall of its own, allow those ports there.
        </p>
      </Stage>

      <Stage n={3} title="Test it" done={installed} disabled={!isSaved}>
        <p>flaremail connects to the proxy the way a mail app does, on every port, and checks its certificate.</p>
        <Button className="self-start" disabled={!isSaved} busy={test.isPending} onClick={() => test.mutate()}>
          {test.data ? "Test again" : "Test the proxy"}
        </Button>
        {test.isPending && (
          <p className="text-[13px]">The first test can take half a minute while the proxy gets its certificate from Let's Encrypt.</p>
        )}
        {test.error && <ErrorBox error={test.error} />}
        {test.data && !test.isPending && (
          <ul className="flex flex-col gap-2.5" aria-label="Test results">
            {test.data.checks.map((c) => (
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
        )}
        {installed && (
          <Notice tone="ok">
            The proxy works. In a mail app, use <strong>{saved.data?.hostname}</strong> as the server, the full email address as the
            username, and an app password from Settings → Mail apps.
          </Notice>
        )}
      </Stage>
    </div>
  );
}
