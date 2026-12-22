// What the pages of setup share. There is one page per step, each in a file of its own, and the
// wizard in routes/onboarding.tsx shows them. Each edits part of the plan; nothing
// changes in Cloudflare or flaremail until the last page runs the plan, except
// on the Mail apps page: the proxy's server needs its DNS record before the
// proxy is installed there, so that page adds it at once.

import { useEffect, type ReactNode } from "react";
import type { OnboardingSetup } from "@flaremail/api";
import { AlertTriangle, ExternalLink, XCircle } from "../icons";
import type { Plan } from "../../lib/onboarding";

export interface StepProps {
  plan: Plan;
  update: (patch: Partial<Plan>) => void;
  setup: OnboardingSetup;
}

/** A step's title and introduction. The title takes focus when the step opens, so a screen reader starts there. */
export function StepHeader({ title, children }: { title: string; children?: ReactNode }) {
  useEffect(() => {
    document.title = `${title} - Set up flaremail`;
  }, [title]);
  return (
    <div className="mb-7">
      <h1 tabIndex={-1} className="text-[26px] leading-9 font-normal tracking-tight focus:outline-none">
        {title}
      </h1>
      {children && <div className="mt-2 max-w-xl space-y-2 text-sm leading-relaxed text-muted">{children}</div>}
    </div>
  );
}

export function ExternalA({ href, children }: { href: string; children: ReactNode }) {
  return (
    <a href={href} target="_blank" rel="noreferrer" className="inline-flex items-center gap-0.5 font-medium text-accent hover:underline">
      {children}
      <ExternalLink className="size-3.5" aria-hidden />
    </a>
  );
}

export function Problems({ problems, warnings }: { problems: string[]; warnings: string[] }) {
  if (!problems.length && !warnings.length) return null;
  return (
    <div className="flex flex-col gap-2">
      {problems.map((p, i) => (
        <div key={`p${i}`} role="alert" className="flex gap-2 rounded-md border border-danger/30 bg-danger-soft px-3 py-2 text-[13px] text-danger">
          <XCircle className="mt-0.5 size-4 shrink-0" aria-hidden />
          <span>{p}</span>
        </div>
      ))}
      {warnings.map((w, i) => (
        <div key={`w${i}`} className="flex gap-2 rounded-md border border-warn/30 bg-warn-soft px-3 py-2 text-[13px] text-warn">
          <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden />
          <span>{w}</span>
        </div>
      ))}
    </div>
  );
}

export function Group({ title, description, children }: { title: string; description?: string; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-2">
      <div>
        <h2 className="text-sm font-medium">{title}</h2>
        {description && <p className="text-[13px] text-muted">{description}</p>}
      </div>
      {children}
    </section>
  );
}
