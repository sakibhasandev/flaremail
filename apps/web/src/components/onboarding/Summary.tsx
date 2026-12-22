// Setup's last page before anything changes: what will be set up.

import type { ReactNode } from "react";
import type { DeploymentDefaults, OnboardingSetup } from "@flaremail/api";
import { BACKDROPS } from "../../lib/display";
import type { Plan } from "../../lib/onboarding";
import { Card, PlainButton } from "../ui";
import type { StepId } from "./steps";

export function themeName(d: DeploymentDefaults): string {
  if (d.background) return BACKDROPS.find((b) => b.id === d.background)?.name ?? "Custom";
  return d.theme === "dark" ? "Dark" : "Light";
}

export function Summary({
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
