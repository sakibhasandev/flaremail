// Setting up a new deployment, on the Worker's workers.dev address right after
// the Deploy button. The person who deployed confirms it is them with the API
// token they gave the button, answers a few pages (domain, themselves, people,
// defaults, theme, sign-in), and flaremail then sets everything up in their
// Cloudflare account while they watch. See apps/worker/src/cloudflare/routes.ts.
//
// The pages are laid out like the web inbox: the steps in a sidebar over the
// chosen background, and each page on a solid pane beside it, so the Theme
// page shows the inbox as it will look.

import { useEffect, useRef, useState, type ComponentType } from "react";
import { createFileRoute, redirect, useNavigate } from "@tanstack/react-router";
import { useQuery, useSuspenseQuery } from "@tanstack/react-query";
import type { OnboardingSetup, ProxySettings } from "@flaremail/api";
import { onboardingQuery, proxyQuery } from "../lib/queries";
import { paintLook } from "../lib/display";
import { loadPlan, savePlan, type Plan } from "../lib/onboarding";
import { DefaultsStep } from "../components/onboarding/DefaultsStep";
import { domainCheckQuery, domainReady, DomainStep } from "../components/onboarding/DomainStep";
import { hostnameCheckQuery, SignInStep, signInReady, suggestTeam } from "../components/onboarding/SignInStep";
import { MailAppsStep, suggestMailServer } from "../components/onboarding/MailAppsStep";
import { PeopleStep, peopleReady, settlePeople } from "../components/onboarding/PeopleStep";
import type { StepProps } from "../components/onboarding/step";
import { ThemeStep } from "../components/onboarding/ThemeStep";
import { YouStep, youReady } from "../components/onboarding/YouStep";
import { Button, cx } from "../components/ui";
import { AlreadySetUp, Connect, NoToken } from "../components/onboarding/Connect";
import { Done, SetUp } from "../components/onboarding/SetUp";
import { StepFooter, StepLink, type Mark } from "../components/onboarding/StepNav";
import { themeName } from "../components/onboarding/Summary";
import { Brand } from "../components/onboarding/frame";
import { stepIndex, STEPS, type StepId } from "../components/onboarding/steps";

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
