// Setting up a new deployment, on the Worker's workers.dev address right after
// the Deploy button. The person who deployed confirms it is them with the API
// token they gave the button, answers a few pages (domain, themselves, people,
// defaults, theme, sign-in), and flaremail then sets everything up in their
// Cloudflare account while they watch. See apps/worker/src/http/routes/onboarding.ts.

import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createFileRoute, redirect, useNavigate } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import type { OnboardingSetup, OnboardingStatus } from "@flaremail/api";
import { ArrowLeft, Check, CheckCircle2, KeyRound, Lock, Mail, XCircle } from "../components/icons";
import { api, errorMessage } from "../lib/api";
import { onboardingQuery, proxyQuery } from "../lib/queries";
import { paintLook } from "../lib/display";
import { buildTasks, forgetPlan, loadPlan, savePlan, type Plan, type Task, type TaskState } from "../lib/onboarding";
import {
  DefaultsStep,
  domainCheckQuery,
  domainReady,
  DomainStep,
  hostnameCheckQuery,
  MailAppsStep,
  PeopleStep,
  peopleReady,
  settlePeople,
  SignInStep,
  signInReady,
  StepHeader,
  suggestMailServer,
  suggestTeam,
  ThemeStep,
  TokenHelp,
  YouStep,
  youReady,
} from "../components/OnboardingSteps";
import { Button, Card, cx, ErrorBox, Field, Form, Input, Spinner } from "../components/ui";

const STEPS = [
  { id: "domain", title: "Domain" },
  { id: "you", title: "You" },
  { id: "people", title: "People" },
  { id: "defaults", title: "Default settings" },
  { id: "theme", title: "Theme" },
  { id: "sign-in", title: "Sign-in" },
  { id: "mail-apps", title: "Mail apps" },
  { id: "setup", title: "Set up" },
] as const;

type StepId = (typeof STEPS)[number]["id"];

export const Route = createFileRoute("/onboarding")({
  validateSearch: (search: Record<string, unknown>): { step?: StepId } => {
    const step = STEPS.find((s) => s.id === search.step)?.id;
    return step ? { step } : {};
  },
  loader: async ({ context }) => {
    const status = await context.queryClient.ensureQueryData(onboardingQuery);
    // On the web inbox's own address, people are signed in through Access: setup is behind them.
    if (status.complete && status.web_url && new URL(status.web_url).host === window.location.host) throw redirect({ to: "/" });
    return status;
  },
  component: Onboarding,
});

function Onboarding() {
  const { data: status } = useSuspenseQuery(onboardingQuery);
  const [finished, setFinished] = useState<string | null>(null);
  if (finished) return <Done url={finished} />;
  if (status.complete) return <AlreadySetUp status={status} />;
  if (!status.token_set) return <NoToken />;
  if (!status.connected || !status.setup) return <Connect />;
  return <Wizard setup={status.setup} onFinished={setFinished} />;
}

// ---------------------------------------------------------------- page frames

const LINK_BUTTON =
  "inline-flex h-8.5 items-center gap-1.5 rounded-md bg-accent px-3.5 text-sm font-medium text-accent-fg transition-colors hover:bg-accent-hover";

function Brand({ className }: { className?: string }) {
  return (
    <div className={cx("flex items-center gap-1.5 text-base leading-none font-medium tracking-tight", className)}>
      <img src="/flaremail-mark.png" alt="" className="size-6 shrink-0" />
      flaremail
    </div>
  );
}

/** One card in the middle of the page, for the screens before and after the steps. */
function Centered({ icon, title, children }: { icon: ReactNode; title: string; children: ReactNode }) {
  useEffect(() => {
    document.title = `${title} - flaremail`;
  }, [title]);
  return (
    <div className="app-backdrop scroll-pane flex h-full flex-col items-center overflow-auto px-4 py-10 sm:py-16">
      <Brand className="app-chrome mb-8" />
      <Card className="w-full max-w-lg p-6 shadow-sm sm:p-8">
        <div className="mb-4 flex size-11 items-center justify-center rounded-full bg-accent-soft text-accent">{icon}</div>
        <h1 className="mb-2 text-[22px] leading-8 font-normal">{title}</h1>
        <div className="space-y-4 text-sm leading-relaxed text-muted">{children}</div>
      </Card>
    </div>
  );
}

function NoToken() {
  return (
    <Centered icon={<KeyRound className="size-5" />} title="Add your Cloudflare API token">
      <p>
        flaremail sets itself up in your Cloudflare account with an API token, which it keeps as the Worker's{" "}
        <code className="font-mono text-fg">FLAREMAIL_CF_API_TOKEN</code> secret. This Worker has none yet.
      </p>
      <TokenHelp />
    </Centered>
  );
}

function AlreadySetUp({ status }: { status: OnboardingStatus }) {
  return (
    <Centered icon={<CheckCircle2 className="size-5" />} title="flaremail is set up">
      <p>This address now serves only flaremail's API, for mail apps and other applications.</p>
      {status.web_url && (
        <a href={status.web_url} className={LINK_BUTTON}>
          Open the web inbox
        </a>
      )}
    </Centered>
  );
}

function Connect() {
  const [token, setToken] = useState("");
  const qc = useQueryClient();
  const connect = useMutation({
    mutationFn: () => api<OnboardingStatus>("/v1/onboarding/session", { method: "POST", body: { token: token.trim() } }),
    onSuccess: (status) => qc.setQueryData(onboardingQuery.queryKey, status),
  });
  return (
    <Centered icon={<Lock className="size-5" />} title="Set up flaremail">
      <p>
        flaremail is running in your Cloudflare account. In a few steps it gets your domain, your mailbox and your people ready, and sets
        up Cloudflare for you.
      </p>
      <p>
        Anyone can open this address, so first confirm it is you: paste the Cloudflare API token you gave when you deployed. flaremail
        only compares it with the one it has.
      </p>
      <Form onSubmit={() => connect.mutate()} className="flex flex-col gap-4">
        <Field label="Cloudflare API token">
          <Input type="password" autoComplete="off" spellCheck={false} value={token} onChange={(e) => setToken(e.target.value)} autoFocus />
        </Field>
        {connect.error && <ErrorBox error={connect.error} />}
        <Button type="submit" variant="primary" busy={connect.isPending} disabled={!token.trim()} className="self-start">
          Continue
        </Button>
      </Form>
      <details className="text-[13px]">
        <summary className="cursor-pointer font-medium text-fg">Lost the token?</summary>
        <div className="mt-2">
          <TokenHelp />
        </div>
      </details>
    </Centered>
  );
}

// ---------------------------------------------------------------- the steps

function Wizard({ setup, onFinished }: { setup: OnboardingSetup; onFinished: (url: string) => void }) {
  const { step: stepParam } = Route.useSearch();
  const navigate = useNavigate({ from: Route.fullPath });
  const [plan, setPlan] = useState<Plan>(() => {
    const p = loadPlan();
    return {
      ...p,
      ownerEmail: p.ownerEmail || setup.owner?.email || setup.owner_email_hint || "",
      teamName: p.teamName || suggestTeam(setup),
    };
  });
  const update = (patch: Partial<Plan>) =>
    setPlan((p) => {
      const next = { ...p, ...patch };
      savePlan(next);
      return next;
    });
  const index = Math.min(
    STEPS.findIndex((s) => s.id === (stepParam ?? "domain")),
    plan.reached,
  );
  const step = STEPS[Math.max(0, index)]!;
  const go = (i: number) => {
    if (i > plan.reached) update({ reached: i });
    void navigate({ search: { step: STEPS[i]!.id } });
  };

  // The page wears the theme being chosen.
  useEffect(() => {
    paintLook(plan.defaults.background, plan.defaults.theme);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Each step's own check, for whether Continue is allowed.
  const domainCheck = useQuery(domainCheckQuery(plan.domain.trim().toLowerCase()));
  const hostCheck = useQuery({
    ...hostnameCheckQuery(plan.webHostname.trim().toLowerCase()),
    enabled: step.id === "sign-in" && !setup.sign_in.from_vars && plan.webHostname.includes("."),
  });
  const ready: Record<StepId, boolean> = {
    domain: domainReady(plan, domainCheck.data),
    you: youReady(plan),
    people: peopleReady(plan),
    defaults: true,
    theme: true,
    "sign-in": signInReady(plan, setup, hostCheck.data),
    "mail-apps": true,
    setup: true,
  };
  const mailServer = useQuery({ ...proxyQuery, enabled: step.id === "mail-apps" || step.id === "setup" });

  const next = () => {
    const zone = domainCheck.data?.zone_name ?? plan.domain;
    // The web inbox at webmail.<zone>, so mail.<zone>, which mail apps guess, is left for the proxy.
    if (step.id === "domain" && !plan.webHostname) update({ webHostname: `webmail.${zone}` });
    if (step.id === "sign-in" && !plan.proxyHostname) {
      update({ proxyHostname: suggestMailServer(zone, setup.sign_in.from_vars ? (setup.sign_in.web_hostname ?? "") : plan.webHostname) });
    }
    if (step.id === "people") update({ people: settlePeople(plan) });
    go(index + 1);
  };

  const props = { plan, update, setup };
  return (
    <div className="app-backdrop flex h-full">
      <aside className="app-chrome hidden w-72 shrink-0 flex-col gap-8 px-6 py-8 md:flex">
        <Brand />
        <nav aria-label="Setup steps">
          <ol className="flex flex-col gap-1">
            {STEPS.map((s, i) => {
              const done = i < index || (i <= plan.reached && i !== index && ready[s.id]);
              const reachable = i <= plan.reached;
              return (
                <li key={s.id}>
                  <button
                    type="button"
                    disabled={!reachable}
                    onClick={() => go(i)}
                    aria-current={i === index ? "step" : undefined}
                    className={cx(
                      "flex w-full items-center gap-3 rounded-full px-3 py-2 text-left text-sm transition-colors",
                      i === index ? "bg-selected font-medium" : reachable ? "hover:bg-hover" : "cursor-default text-faint",
                    )}
                  >
                    <span
                      className={cx(
                        "grid size-6 shrink-0 place-items-center rounded-full border text-xs",
                        done ? "border-transparent bg-accent text-accent-fg" : "border-line-strong",
                      )}
                    >
                      {done ? <Check className="size-3.5" /> : i + 1}
                    </span>
                    {s.title}
                  </button>
                </li>
              );
            })}
          </ol>
        </nav>
        {setup.account.id && <p className="mt-auto text-xs text-muted">Cloudflare account: {setup.account.name || setup.account.id}</p>}
      </aside>
      <main className="scroll-pane flex min-w-0 flex-1 justify-center overflow-auto px-4 py-6 sm:px-8 sm:py-10">
        <div className="w-full max-w-2xl">
          <div className="mb-4 flex items-center justify-between md:hidden">
            <Brand className="app-chrome" />
            <span className="app-chrome text-[13px] text-muted">
              Step {index + 1} of {STEPS.length}
            </span>
          </div>
          <Card className="p-5 shadow-sm sm:p-8">
            {step.id === "domain" && <DomainStep {...props} />}
            {step.id === "you" && <YouStep {...props} />}
            {step.id === "people" && <PeopleStep {...props} />}
            {step.id === "defaults" && <DefaultsStep {...props} />}
            {step.id === "theme" && <ThemeStep {...props} />}
            {step.id === "sign-in" && <SignInStep {...props} />}
            {step.id === "mail-apps" && <MailAppsStep {...props} />}
            {step.id === "setup" && (
              <SetUp plan={plan} setup={setup} mailServer={mailServer.data?.hostname ?? null} onFinished={onFinished} onBack={() => go(index - 1)} />
            )}
            {step.id !== "setup" && (
              <div className="mt-8 flex items-center justify-between gap-3 border-t border-line pt-5">
                {index > 0 ? (
                  <Button variant="ghost" onClick={() => go(index - 1)}>
                    <ArrowLeft className="size-4" aria-hidden /> Back
                  </Button>
                ) : (
                  <span />
                )}
                <Button variant="primary" disabled={!ready[step.id]} onClick={next}>
                  {(step.id === "people" && plan.people.length === 0) || (step.id === "mail-apps" && !mailServer.data?.hostname)
                    ? "Skip for now"
                    : "Continue"}
                </Button>
              </div>
            )}
          </Card>
        </div>
      </main>
    </div>
  );
}

// ---------------------------------------------------------------- set up

function Summary({ plan, setup, mailServer }: { plan: Plan; setup: OnboardingSetup; mailServer: string | null }) {
  const rows: [string, ReactNode][] = [
    ["Domain", plan.domain],
    ["Owner", `${plan.ownerEmail}, with ${plan.ownerLocal}@${plan.domain}`],
    [
      "People",
      plan.people.length
        ? plan.people.map((p) => p.email).join(", ")
        : "Just you for now",
    ],
    ["Web inbox", setup.sign_in.from_vars ? setup.sign_in.web_hostname : `https://${plan.webHostname}`],
    ["Mail apps", mailServer ?? "Not now"],
  ];
  return (
    <dl className="mb-6 grid grid-cols-[auto_1fr] gap-x-6 gap-y-2 text-sm">
      {rows.map(([k, v]) => (
        <div key={k} className="contents">
          <dt className="text-muted">{k}</dt>
          <dd className="min-w-0 break-words">{v}</dd>
        </div>
      ))}
    </dl>
  );
}

const TASK_ICONS: Record<TaskState, ReactNode> = {
  waiting: <span className="size-5 rounded-full border-2 border-line-strong" aria-label="Waiting" />,
  running: <Spinner className="size-5 text-accent" />,
  done: <CheckCircle2 className="size-5 text-ok" aria-label="Done" />,
  warning: <CheckCircle2 className="size-5 text-warn" aria-label="Needs attention" />,
  failed: <XCircle className="size-5 text-danger" aria-label="Failed" />,
};

function SetUp({
  plan,
  setup,
  mailServer,
  onFinished,
  onBack,
}: {
  plan: Plan;
  setup: OnboardingSetup;
  mailServer: string | null;
  onFinished: (url: string) => void;
  onBack: () => void;
}) {
  const finishedUrl = useRef<string | null>(null);
  const tasks = useMemo<Task[]>(
    () =>
      buildTasks(plan, setup, (url) => {
        finishedUrl.current = url;
      }),
    [plan, setup],
  );
  const [states, setStates] = useState<{ state: TaskState; detail?: string | null }[]>(() => tasks.map(() => ({ state: "waiting" })));
  const [running, setRunning] = useState(false);
  const started = states.some((s) => s.state !== "waiting");
  const failedAt = states.findIndex((s) => s.state === "failed");

  const run = async (from: number) => {
    setRunning(true);
    for (let i = from; i < tasks.length; i++) {
      setStates((s) => s.map((x, j) => (j === i ? { state: "running" } : x)));
      try {
        const out = (await tasks[i]!.run()) ?? {};
        setStates((s) => s.map((x, j) => (j === i ? { state: out.warning ? "warning" : "done", detail: out.detail } : x)));
      } catch (err) {
        setStates((s) => s.map((x, j) => (j === i ? { state: "failed", detail: errorMessage(err) } : x)));
        setRunning(false);
        return;
      }
    }
    setRunning(false);
    forgetPlan();
    if (finishedUrl.current) onFinished(finishedUrl.current);
  };

  return (
    <>
      <StepHeader title={started ? "Setting up flaremail" : "Ready to set up"}>
        {!started && (
          <p>
            flaremail now makes these changes in your Cloudflare account and its own directory. It takes about a minute. If a step fails,
            fix what it says and try again: steps that are done stay done.
          </p>
        )}
      </StepHeader>
      {!started && <Summary plan={plan} setup={setup} mailServer={mailServer} />}
      <ol className="flex flex-col gap-3.5">
        {tasks.map((t, i) => (
          <li key={t.id} className="flex gap-3 text-sm">
            <span className="mt-px grid size-5 shrink-0 place-items-center">{TASK_ICONS[states[i]!.state]}</span>
            <span className="min-w-0 flex-1">
              <span className={cx(states[i]!.state === "waiting" && "text-muted")}>{t.label}</span>
              {states[i]!.detail && (
                <span className={cx("mt-0.5 block text-[13px] break-words", states[i]!.state === "failed" ? "text-danger" : "text-muted")}>
                  {states[i]!.detail}
                </span>
              )}
            </span>
          </li>
        ))}
      </ol>
      <div className="mt-8 flex items-center justify-between gap-3 border-t border-line pt-5">
        <Button variant="ghost" onClick={onBack} disabled={running}>
          <ArrowLeft className="size-4" aria-hidden /> Back
        </Button>
        {failedAt >= 0 ? (
          <Button variant="primary" busy={running} onClick={() => void run(failedAt)}>
            Try again
          </Button>
        ) : (
          <Button variant="primary" busy={running} disabled={started} onClick={() => void run(0)}>
            Set up flaremail
          </Button>
        )}
      </div>
    </>
  );
}

// ---------------------------------------------------------------- done

function Done({ url }: { url: string }) {
  const host = new URL(url).host;
  return (
    <Centered icon={<Mail className="size-5" />} title="flaremail is ready">
      <p>
        Your web inbox is at <strong className="text-fg">{host}</strong>. Sign in there with your sign-in address; Cloudflare emails you a
        code.
      </p>
      <a href={url} className={LINK_BUTTON}>
        Open your inbox
      </a>
      <ul className="list-disc space-y-1.5 pl-5">
        <li>A new address can take a few minutes to work while Cloudflare issues its certificate.</li>
        <li>People you added sign in at the same address with their sign-in address.</li>
        <li>
          For a mail app, create an app password in the web inbox under Settings → Mail apps. Admin → Mail apps sets up the proxy that
          mail apps connect to, if you skipped it.
        </li>
        <li>This address, {window.location.host}, now serves only flaremail's API, for the proxy and other applications.</li>
      </ul>
    </Centered>
  );
}
