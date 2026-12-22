// Setup's first page, where the person who deployed shows it is them, and what it says when there is nothing to set up.

import { useState, type ReactNode } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { OnboardingStatus } from "@flaremail/api";
import { CheckCircle2, ChevronRight, Globe, KeyRound, Lock, Mail, RefreshCw, ShieldCheck, Users } from "../icons";
import { api } from "../../lib/api";
import { onboardingQuery } from "../../lib/queries";
import { TokenHelp } from "./TokenHelp";
import { Button, ErrorBox, Field, Form, Input, LinkButton } from "../ui";
import { Centered } from "./frame";

export function NoToken() {
  return (
    <Centered
      icon={<KeyRound />}
      tone="warn"
      title="Add your Cloudflare API token"
      footer={
        <Button variant="primary" onClick={() => window.location.reload()}>
          <RefreshCw className="size-4" aria-hidden /> Reload
        </Button>
      }
    >
      <p>
        flaremail sets itself up in your Cloudflare account with an API token, which it keeps as the Worker's{" "}
        <code className="font-mono text-fg">FLAREMAIL_CF_API_TOKEN</code> secret. This Worker has none yet.
      </p>
      <TokenHelp />
    </Centered>
  );
}

export function AlreadySetUp({ status }: { status: OnboardingStatus }) {
  return (
    <Centered icon={<CheckCircle2 />} tone="ok" title="flaremail is set up">
      <p>This address now serves only flaremail's API, for mail apps and other applications.</p>
      {status.web_url && (
        <LinkButton variant="primary" href={status.web_url}>
          Open the web inbox
        </LinkButton>
      )}
    </Centered>
  );
}

/** What the steps ahead do, on the first page. */
const OVERVIEW: { icon: ReactNode; title: string; detail: string }[] = [
  { icon: <Globe />, title: "Choose your domain and address", detail: "Any domain in your Cloudflare account." },
  { icon: <Users />, title: "Add your people and pick a look", detail: "Or skip it and add them later." },
  { icon: <ShieldCheck />, title: "flaremail sets up Cloudflare", detail: "Email Routing, sign-in and Access, in about a minute." },
];

export function Connect() {
  const [token, setToken] = useState("");
  const qc = useQueryClient();
  const connect = useMutation({
    mutationFn: () => api<OnboardingStatus>("/v1/onboarding/session", { method: "POST", body: { token: token.trim() } }),
    onSuccess: (status) => qc.setQueryData(onboardingQuery.queryKey, status),
  });
  return (
    <Centered
      icon={<Mail />}
      title="Set up flaremail"
      footer={
        <Form onSubmit={() => connect.mutate()} className="flex flex-col gap-4">
          <div>
            <h2 className="flex items-center gap-2 text-sm font-medium text-fg">
              <Lock className="size-4 text-muted" aria-hidden /> First, confirm it is you
            </h2>
            <p className="mt-1 text-[13px] leading-relaxed text-muted">
              Anyone can open this address. Paste the Cloudflare API token you gave when you deployed; flaremail only compares it with
              the one it has.
            </p>
          </div>
          <Field label="Cloudflare API token">
            <Input type="password" autoComplete="off" spellCheck={false} value={token} onChange={(e) => setToken(e.target.value)} autoFocus />
          </Field>
          {connect.error && <ErrorBox error={connect.error} />}
          <Button type="submit" variant="primary" busy={connect.isPending} disabled={!token.trim()} className="w-full">
            Continue
          </Button>
          <details className="group text-[13px]">
            <summary className="flex cursor-pointer list-none items-center gap-1 font-medium text-accent hover:underline [&::-webkit-details-marker]:hidden">
              <ChevronRight className="size-4 transition-transform duration-200 ease-smooth group-open:rotate-90" aria-hidden />
              Lost the token?
            </summary>
            <div className="mt-3 pl-1">
              <TokenHelp />
            </div>
          </details>
        </Form>
      }
    >
      <p>flaremail is running in your Cloudflare account. Answer a few questions, check what will change, and it sets itself up.</p>
      <ol className="flex flex-col gap-3">
        {OVERVIEW.map((o) => (
          <li key={o.title} className="flex items-center gap-3">
            <span className="grid size-8 shrink-0 place-items-center rounded-full bg-accent-soft text-accent [&_svg]:size-4" aria-hidden>
              {o.icon}
            </span>
            <span className="min-w-0">
              <span className="block font-medium text-fg">{o.title}</span>
              <span className="block text-[13px]">{o.detail}</span>
            </span>
          </li>
        ))}
      </ol>
    </Centered>
  );
}
