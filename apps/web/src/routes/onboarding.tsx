// Setting up a new deployment, on the Worker's workers.dev address right after
// the Deploy button. The person who deployed confirms it is them with the API
// token they gave the button, answers a few pages (domain, themselves, people,
// defaults, theme, sign-in), and flaremail then sets everything up in their
// Cloudflare account while they watch. See apps/worker/src/http/routes/onboarding.ts.
//
// The pages are laid out like the web inbox: the steps in a sidebar over the
// chosen background, and each page on a solid pane beside it, so the Theme
// page shows the inbox as it will look.

import { useEffect, useMemo, useRef, useState, type ComponentType, type ReactNode } from "react";
import { createFileRoute, redirect, useNavigate } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import type { DeploymentDefaults, OnboardingSetup, OnboardingStatus, ProxySettings } from "@flaremail/api";
import {
  AlertTriangle,
  ArrowLeft,
  Check,
  CheckCircle2,
  ChevronRight,
  Globe,
  Info,
  KeyRound,
  Lock,
  Mail,
  RefreshCw,
  ShieldCheck,
  Smartphone,
  Users,
  XCircle,
} from "../components/icons";
import { api, errorMessage } from "../lib/api";
import { onboardingQuery, proxyQuery } from "../lib/queries";
import { BACKDROPS, paintLook } from "../lib/display";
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
  type StepProps,
  suggestMailServer,
  suggestTeam,
  ThemeStep,
  TokenHelp,
  YouStep,
  youReady,
} from "../components/OnboardingSteps";
import { Button, Card, cx, ErrorBox, Field, Form, IconTile, Input, LinkButton, PlainButton, Spinner } from "../components/ui";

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

const stepIndex = (id: StepId) => STEPS.findIndex((s) => s.id === id);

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

function Brand({ className }: { className?: string }) {
  return (
    <div className={cx("flex items-center gap-1.5 text-base leading-none font-medium tracking-tight", className)}>
      <img src="/flaremail-mark.png" alt="" className="size-6 shrink-0" />
      flaremail
    </div>
  );
}

/** One card in the middle of the page, for the screens before and after the steps. */
function Centered({
  icon,
  tone = "accent",
  title,
  children,
  footer,
}: {
  icon: ReactNode;
  tone?: "accent" | "ok" | "warn";
  title: string;
  children: ReactNode;
  /** A band under the card's body, for a second part such as a form. */
  footer?: ReactNode;
}) {
  useEffect(() => {
    document.title = `${title} - flaremail`;
  }, [title]);
  return (
    <div className="app-backdrop scroll-pane flex h-full flex-col items-center overflow-auto px-4 py-10 sm:py-14">
      <div className="my-auto flex w-full max-w-lg flex-col items-center">
        <Brand className="app-chrome mb-7" />
        <Card className="w-full animate-rise-in overflow-hidden shadow-lg">
          <div className="p-6 sm:p-8">
            <div className="mb-5 animate-pop-in [animation-delay:120ms]">
              <IconTile tone={tone}>{icon}</IconTile>
            </div>
            <h1 className="mb-2 text-[26px] leading-9 font-normal tracking-tight">{title}</h1>
            <div className="space-y-4 text-sm leading-relaxed text-muted">{children}</div>
          </div>
          {footer && <div className="border-t border-line bg-subtle/50 p-6 sm:px-8">{footer}</div>}
        </Card>
      </div>
    </div>
  );
}

function NoToken() {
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

function AlreadySetUp({ status }: { status: OnboardingStatus }) {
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

function Connect() {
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

// ---------------------------------------------------------------- the steps

/** How a step shows in the list: the one open, done, visited but now incomplete, the next to do, or not reached. */
type Mark = "current" | "done" | "attention" | "next" | "locked";

function themeName(d: DeploymentDefaults): string {
  if (d.background) return BACKDROPS.find((b) => b.id === d.background)?.name ?? "Custom";
  return d.theme === "dark" ? "Dark" : "Light";
}

/** Each step's page, but Set up's, which is `SetUp`. */
const STEP_PAGES: Partial<Record<StepId, ComponentType<StepProps>>> = {
  domain: DomainStep,
  you: YouStep,
  people: PeopleStep,
  defaults: DefaultsStep,
  theme: ThemeStep,
  "sign-in": SignInStep,
  "mail-apps": MailAppsStep,
};

/** What was chosen on each step, under its name in the list. */
function chosenOn(plan: Plan, setup: OnboardingSetup, proxy: ProxySettings | undefined): Partial<Record<StepId, string | null>> {
  return {
    domain: plan.domain,
    you: plan.ownerLocal && plan.domain ? `${plan.ownerLocal}@${plan.domain}` : null,
    people: plan.people.length === 0 ? "Just you" : plan.people.length === 1 ? "1 person" : `${plan.people.length} people`,
    theme: themeName(plan.defaults),
    "sign-in": setup.sign_in.from_vars ? setup.sign_in.web_hostname : plan.webHostname,
    "mail-apps": proxy ? (proxy.hostname ?? "Later") : null,
  };
}

/** Whether a step's main button skips it: People with nobody added, and Mail apps without a mail server. */
function skipsStep(stepId: StepId, plan: Plan, proxy: ProxySettings | undefined): boolean {
  return (stepId === "people" && plan.people.length === 0) || (stepId === "mail-apps" && !proxy?.hostname);
}

/** Which way the step at `index` is sliding in, while it does: the next from the right, the one before from the left (index.css). */
function useStepEntering(index: number): "forward" | "back" | undefined {
  const [entering, setEntering] = useState<{ index: number; direction: "forward" | "back" } | null>({ index, direction: "forward" });
  const [lastIndex, setLastIndex] = useState(index);
  if (lastIndex !== index) {
    setLastIndex(index);
    setEntering({ index, direction: index > lastIndex ? "forward" : "back" });
  }
  useEffect(() => {
    if (!entering) return;
    const timer = setTimeout(() => setEntering(null), 450);
    return () => clearTimeout(timer);
  }, [entering]);
  return entering?.direction;
}

/** The pane the steps show in. A new step starts at its top, with its title focused for screen readers. */
function useStepFocus(stepId: StepId) {
  const pane = useRef<HTMLDivElement>(null);
  const shown = useRef(stepId);
  useEffect(() => {
    if (shown.current === stepId) return;
    shown.current = stepId;
    pane.current?.scrollTo({ top: 0 });
    pane.current?.querySelector<HTMLElement>("h1")?.focus({ preventScroll: true });
  }, [stepId]);
  return pane;
}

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
  const index = Math.min(stepIndex(stepParam ?? "domain"), plan.reached);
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

  const entering = useStepEntering(index);
  const pane = useStepFocus(step.id);

  // Each step's own check, for whether Continue is allowed and how the step list marks it.
  const domainCheck = useQuery(domainCheckQuery(plan.domain.trim().toLowerCase()));
  const hostCheck = useQuery({
    ...hostnameCheckQuery(plan.webHostname.trim().toLowerCase()),
    enabled:
      (step.id === "sign-in" || plan.reached > stepIndex("sign-in")) && !setup.sign_in.from_vars && plan.webHostname.includes("."),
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
  const mailServer = useQuery({ ...proxyQuery, enabled: plan.reached >= stepIndex("mail-apps") });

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

  const markOf = (i: number): Mark => {
    if (i === index) return "current";
    if (i > plan.reached) return "locked";
    if (i === plan.reached) return "next";
    return ready[STEPS[i]!.id] ? "done" : "attention";
  };
  const chosen = chosenOn(plan, setup, mailServer.data);

  const props = { plan, update, setup };
  const Page = STEP_PAGES[step.id];
  const skip = skipsStep(step.id, plan, mailServer.data);
  return (
    <div className="app-backdrop flex h-full">
      <aside className="app-chrome hidden w-72 shrink-0 flex-col md:flex">
        <div className="chrome-title flex h-16 shrink-0 items-center px-6">
          <Brand />
        </div>
        <nav aria-label="Setup steps" className="scroll-pane min-h-0 flex-1 px-3 pt-3">
          <ol className="flex flex-col gap-0.5">
            {STEPS.map((s, i) => (
              <StepLink
                key={s.id}
                title={s.title}
                number={i + 1}
                mark={markOf(i)}
                detail={chosen[s.id]}
                last={i === STEPS.length - 1}
                onClick={() => go(i)}
              />
            ))}
          </ol>
        </nav>
        {setup.account.id && (
          <div className="flex items-center px-6 py-5 text-xs text-muted">
            <span className="min-w-0 truncate">
              Cloudflare account: <span className="text-fg">{setup.account.name || setup.account.id}</span>
            </span>
          </div>
        )}
      </aside>
      <main className="flex min-w-0 flex-1 flex-col md:py-3 md:pr-3">
        <div className="flex flex-col gap-3 bg-bg px-4 pt-4 pb-3 md:hidden">
          <div className="flex items-center justify-between">
            <Brand />
            <span className="text-[13px] text-muted">
              Step {index + 1} of {STEPS.length}
            </span>
          </div>
          <div className="flex gap-1" aria-hidden>
            {STEPS.map((s, i) => (
              <span key={s.id} className={cx("h-1 flex-1 rounded-full transition-colors duration-300 ease-smooth", i <= index ? "bg-accent" : "bg-line")} />
            ))}
          </div>
        </div>
        <div className="app-pane flex min-h-0 flex-1 md:overflow-hidden md:rounded-2xl md:bg-surface">
          <div ref={pane} className="pane-solid scroll-pane flex-1 bg-surface">
            <div
              data-entering={entering}
              className="step-enter mx-auto flex min-h-full w-full max-w-2xl flex-col px-4 pt-6 sm:px-8 sm:pt-12"
            >
              <p className="mb-2 hidden text-[13px] font-medium text-accent md:block">
                Step {index + 1} of {STEPS.length}
              </p>
              {Page && <Page {...props} />}
              {step.id === "setup" ? (
                <SetUp
                  plan={plan}
                  setup={setup}
                  mailServer={mailServer.data?.hostname ?? null}
                  onFinished={onFinished}
                  onBack={() => go(index - 1)}
                  onEdit={(id) => go(stepIndex(id))}
                />
              ) : (
                <StepFooter onBack={index > 0 ? () => go(index - 1) : undefined}>
                  <Button variant={skip ? "secondary" : "primary"} disabled={!ready[step.id]} onClick={next}>
                    {skip ? "Skip for now" : "Continue"}
                  </Button>
                </StepFooter>
              )}
            </div>
          </div>
        </div>
      </main>
    </div>
  );
}

/** One step in the sidebar: a numbered circle on a line joining the steps, its name, and what was chosen there. */
function StepLink({
  title,
  number,
  mark,
  detail,
  last,
  onClick,
}: {
  title: string;
  number: number;
  mark: Mark;
  detail: string | null | undefined;
  last: boolean;
  onClick: () => void;
}) {
  const current = mark === "current";
  const sub = mark === "attention" ? "Needs a look" : mark === "done" ? detail : null;
  return (
    <li className="relative">
      {!last && (
        <span
          aria-hidden
          className={cx(
            "absolute top-9 left-[23.5px] h-[calc(100%-30px)] w-px transition-colors duration-300 ease-smooth",
            mark === "done" ? "bg-accent" : "bg-line-strong/60",
          )}
        />
      )}
      <button
        type="button"
        disabled={mark === "locked"}
        onClick={onClick}
        aria-current={current ? "step" : undefined}
        className={cx(
          "relative flex w-full items-start gap-3 rounded-2xl px-3 py-2 text-left text-sm transition-colors duration-200 ease-smooth",
          current ? "bg-selected" : mark === "locked" ? "cursor-default" : "hover:bg-hover",
        )}
      >
        <StepCircle mark={mark} number={number} />
        <span className="flex min-w-0 flex-1 flex-col pt-0.5">
          <span className={cx("leading-5", current && "font-medium", mark === "locked" && "text-faint")}>{title}</span>
          {sub && <span className={cx("animate-drop-in truncate text-xs leading-4", mark === "attention" ? "text-warn" : "text-muted")}>{sub}</span>}
        </span>
      </button>
    </li>
  );
}

/** The circle's colours for each mark. */
const CIRCLE_CLASSES: Record<Mark, string> = {
  done: "bg-accent text-accent-fg",
  current: "border-2 border-accent bg-bg text-accent",
  attention: "border border-warn bg-bg text-warn",
  next: "border border-line-strong bg-bg",
  locked: "border border-line-strong/60 bg-bg text-faint",
};

/** A step's circle in the sidebar: a check once done, a warning when it needs a look, otherwise its number. */
function StepCircle({ mark, number }: { mark: Mark; number: number }) {
  return (
    <span
      className={cx(
        "grid size-6 shrink-0 place-items-center rounded-full text-xs font-medium transition-[color,background-color,border-color] duration-200 ease-smooth",
        CIRCLE_CLASSES[mark],
      )}
    >
      {mark === "done" ? (
        <Check className="size-3.5 animate-pop-in" aria-label="Done" />
      ) : mark === "attention" ? (
        <AlertTriangle className="size-3.5 animate-pop-in" aria-label="Needs a look" />
      ) : (
        number
      )}
    </span>
  );
}

/** Back and the step's main button, kept in view at the bottom of the pane while a long step scrolls. */
function StepFooter({ onBack, backDisabled, children }: { onBack?: () => void; backDisabled?: boolean; children: ReactNode }) {
  return (
    <div data-step-footer className="pointer-events-none sticky bottom-0 z-10 -mx-4 mt-auto px-4 sm:-mx-8 sm:px-8">
      <div className="h-10 bg-linear-to-b from-transparent to-surface" />
      <div className="pointer-events-auto flex items-center justify-between gap-3 border-t border-line bg-surface py-4">
        {onBack ? (
          <Button variant="ghost" onClick={onBack} disabled={backDisabled}>
            <ArrowLeft className="size-4" aria-hidden /> Back
          </Button>
        ) : (
          <span />
        )}
        <div className="flex items-center gap-3">{children}</div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- set up

function Summary({
  plan,
  setup,
  mailServer,
  onEdit,
}: {
  plan: Plan;
  setup: OnboardingSetup;
  mailServer: string | null;
  onEdit: (step: StepId) => void;
}) {
  const rows: { label: string; value: ReactNode; step: StepId }[] = [
    { label: "Domain", value: plan.domain, step: "domain" },
    {
      label: "Owner",
      value: (
        <>
          {plan.ownerLocal}@{plan.domain}
          <span className="block text-[13px] text-muted">Signs in as {plan.ownerEmail}</span>
        </>
      ),
      step: "you",
    },
    {
      label: "People",
      value: plan.people.length ? plan.people.map((p) => p.email).join(", ") : <span className="text-muted">Just you for now</span>,
      step: "people",
    },
    { label: "Theme", value: themeName(plan.defaults), step: "theme" },
    {
      label: "Web inbox",
      value: setup.sign_in.from_vars ? setup.sign_in.web_hostname : `https://${plan.webHostname}`,
      step: "sign-in",
    },
    { label: "Mail apps", value: mailServer ?? <span className="text-muted">Not now</span>, step: "mail-apps" },
  ];
  return (
    <Card className="mb-8 overflow-hidden">
      <dl className="divide-y divide-line">
        {rows.map((r) => (
          <div key={r.label} className="flex items-center gap-4 px-4 py-3 sm:px-5">
            <dt className="w-20 shrink-0 text-[13px] text-muted sm:w-24">{r.label}</dt>
            <dd className="min-w-0 flex-1 text-sm break-words">{r.value}</dd>
            <PlainButton
              onClick={() => onEdit(r.step)}
              aria-label={`Change ${r.label.toLowerCase()}`}
              className="shrink-0 rounded-md px-2 py-1 text-[13px] font-medium text-accent transition-colors duration-150 hover:bg-hover"
            >
              Change
            </PlainButton>
          </div>
        ))}
      </dl>
    </Card>
  );
}

const TASK_ICONS: Record<TaskState, ReactNode> = {
  waiting: <span className="size-5 rounded-full border-2 border-line-strong bg-surface" aria-label="Waiting" />,
  running: <Spinner className="size-5 text-accent" />,
  done: <CheckCircle2 className="size-5 text-ok" aria-label="Done" />,
  warning: <AlertTriangle className="size-5 text-warn" aria-label="Needs attention" />,
  failed: <XCircle className="size-5 text-danger" aria-label="Failed" />,
};

function SetUp({
  plan,
  setup,
  mailServer,
  onFinished,
  onBack,
  onEdit,
}: {
  plan: Plan;
  setup: OnboardingSetup;
  mailServer: string | null;
  onFinished: (url: string) => void;
  onBack: () => void;
  onEdit: (step: StepId) => void;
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
  const doneCount = states.filter((s) => s.state === "done" || s.state === "warning").length;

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
            Check your answers. flaremail then makes these changes in your Cloudflare account and its own directory, in about a minute. If
            a step fails, fix what it says and try again: steps that are done stay done.
          </p>
        )}
      </StepHeader>
      {!started && <Summary plan={plan} setup={setup} mailServer={mailServer} onEdit={onEdit} />}
      <section aria-labelledby="setup-tasks">
        <div className="mb-3 flex items-baseline justify-between gap-3">
          <h2 id="setup-tasks" className="text-sm font-medium">
            {started ? "Progress" : "What flaremail does"}
          </h2>
          {started && (
            <span className="text-[13px] text-muted" aria-live="polite">
              {doneCount} of {tasks.length} done
            </span>
          )}
        </div>
        {started && (
          <div className="mb-5 h-1.5 overflow-hidden rounded-full bg-subtle" aria-hidden>
            <div
              className={cx("h-full rounded-full transition-[width,background-color] duration-500 ease-smooth", failedAt >= 0 ? "bg-danger" : "bg-accent")}
              style={{ width: `${(doneCount / tasks.length) * 100}%` }}
            />
          </div>
        )}
        <ol className="flex flex-col">
          {tasks.map((t, i) => {
            const s = states[i]!;
            return (
              <li key={t.id} className="relative flex gap-3 pb-4 last:pb-0">
                {i < tasks.length - 1 && (
                  <span
                    aria-hidden
                    className={cx(
                      "absolute top-6 bottom-0 left-[9.5px] w-px",
                      "transition-colors duration-300 ease-smooth",
                      s.state === "done" || s.state === "warning" ? "bg-ok/60" : "bg-line",
                    )}
                  />
                )}
                <span key={s.state} className="relative grid size-5 shrink-0 animate-pop-in place-items-center bg-surface">
                  {TASK_ICONS[s.state]}
                </span>
                <span className="min-w-0 flex-1 text-sm">
                  <span className={cx(s.state === "waiting" && "text-muted", s.state === "running" && "font-medium")}>{t.label}</span>
                  {s.detail &&
                    (s.state === "failed" ? (
                      <span role="alert" className="mt-1.5 block animate-drop-in rounded-md bg-danger-soft px-3 py-2 text-[13px] break-words text-danger">
                        {s.detail}
                      </span>
                    ) : (
                      <span className={cx("mt-0.5 block animate-drop-in text-[13px] break-words", s.state === "warning" ? "text-warn" : "text-muted")}>
                        {s.detail}
                      </span>
                    ))}
                </span>
              </li>
            );
          })}
        </ol>
      </section>
      <StepFooter onBack={onBack} backDisabled={running}>
        {failedAt >= 0 ? (
          <Button variant="primary" busy={running} onClick={() => void run(failedAt)}>
            Try again
          </Button>
        ) : (
          <Button variant="primary" busy={running} disabled={started} onClick={() => void run(0)}>
            Set up flaremail
          </Button>
        )}
      </StepFooter>
    </>
  );
}

// ---------------------------------------------------------------- done

function Done({ url }: { url: string }) {
  const host = new URL(url).host;
  const notes: { icon: ReactNode; text: ReactNode }[] = [
    { icon: <Info />, text: "A new address can take a few minutes to work while Cloudflare issues its certificate." },
    { icon: <Users />, text: "People you added sign in at the same address with their sign-in address." },
    {
      icon: <Smartphone />,
      text: (
        <>
          For a mail app, create an app password in the web inbox under Settings → Mail apps. Admin → Mail apps sets up the proxy that mail
          apps connect to, if you skipped it.
        </>
      ),
    },
    {
      icon: <Globe />,
      text: (
        <>
          This address, <span className="text-fg">{window.location.host}</span>, now serves only flaremail's API, for the proxy and other
          applications.
        </>
      ),
    },
    {
      icon: <RefreshCw />,
      text: "To keep flaremail up to date, add the update workflow to your copy on GitHub: Admin → Overview has a button for it.",
    },
    {
      icon: <Info />,
      text: "Once a day, flaremail tells the project that this install exists: a random ID and the version, nothing else. Turn it off under Admin → Overview → Install count.",
    },
  ];
  return (
    <Centered
      icon={<CheckCircle2 />}
      tone="ok"
      title="flaremail is ready"
      footer={
        <ul className="flex flex-col gap-3.5 text-[13px] leading-relaxed text-muted">
          {notes.map((n, i) => (
            <li key={i} className="flex gap-3">
              <span className="mt-0.5 shrink-0 text-faint [&_svg]:size-4" aria-hidden>
                {n.icon}
              </span>
              <span className="min-w-0">{n.text}</span>
            </li>
          ))}
        </ul>
      }
    >
      <p>Sign in to your web inbox with your sign-in address; Cloudflare emails you a code.</p>
      <div className="flex flex-col gap-3 rounded-xl border border-line bg-subtle/60 p-4 sm:flex-row sm:items-center">
        <span className="flex min-w-0 flex-1 items-center gap-2.5">
          <Lock className="size-4 shrink-0 text-ok" aria-hidden />
          <span className="truncate text-base font-medium text-fg">{host}</span>
        </span>
        <LinkButton variant="primary" href={url} className="shrink-0">
          Open your inbox
        </LinkButton>
      </div>
    </Centered>
  );
}
