// Setup at work: each task as it runs, and the end.

import { useMemo, useRef, useState, type ReactNode } from "react";
import type { OnboardingSetup } from "@flaremail/api";
import { AlertTriangle, CheckCircle2, Globe, Info, Lock, RefreshCw, Smartphone, Users, XCircle } from "../icons";
import { errorMessage } from "../../lib/api";
import { buildTasks, forgetPlan, type Plan, type Task, type TaskState } from "../../lib/onboarding";
import { StepHeader } from "./step";
import { Button, cx, LinkButton, Spinner } from "../ui";
import { StepFooter } from "./StepNav";
import { Summary } from "./Summary";
import { Centered } from "./frame";
import type { StepId } from "./steps";

const TASK_ICONS: Record<TaskState, ReactNode> = {
  waiting: <span className="size-5 rounded-full border-2 border-line-strong bg-surface" aria-label="Waiting" />,
  running: <Spinner className="size-5 text-accent" />,
  done: <CheckCircle2 className="size-5 text-ok" aria-label="Done" />,
  warning: <AlertTriangle className="size-5 text-warn" aria-label="Needs attention" />,
  failed: <XCircle className="size-5 text-danger" aria-label="Failed" />,
};

export function SetUp({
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

export function Done({ url }: { url: string }) {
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
