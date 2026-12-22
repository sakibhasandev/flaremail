// Setup: the web address, and signing in to it through Cloudflare Access.

import { useQuery } from "@tanstack/react-query";
import type { HostnameCheck, OnboardingSetup } from "@flaremail/api";
import { api } from "../../lib/api";
import { useDebounced } from "../../lib/debounce";
import type { Plan } from "../../lib/onboarding";
import { cx, ErrorBox, Field, Input, Notice, PlainInput, Spinner } from "../ui";
import { INLINE_INPUT } from "./AddressField";
import { Problems, StepHeader, type StepProps } from "./step";

export const hostnameCheckQuery = (hostname: string) => ({
  queryKey: ["onboarding", "hostname-check", hostname] as const,
  queryFn: () => api<HostnameCheck>("/v1/onboarding/hostname-check", { query: { hostname } }),
  enabled: hostname.includes("."),
  staleTime: 30_000,
  retry: false,
});

const TEAM = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export function suggestTeam(setup: OnboardingSetup): string {
  return (
    setup.account.name
      .toLowerCase()
      .replace(/['’]s account$/, "")
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40) || "flaremail"
  );
}

export function SignInStep({ plan, update, setup }: StepProps) {
  const hostname = useDebounced(plan.webHostname.trim().toLowerCase());
  const check = useQuery({ ...hostnameCheckQuery(hostname), enabled: !setup.sign_in.from_vars && hostname.includes(".") });
  if (setup.sign_in.from_vars) {
    return (
      <>
        <StepHeader title="Sign-in" />
        <Notice>
          The web inbox's address and Cloudflare Access are set by the Worker's variables: the web inbox is at{" "}
          <strong>{setup.sign_in.web_hostname}</strong>. Change them in the Worker's settings.
        </Notice>
      </>
    );
  }
  return (
    <>
      <StepHeader title="Sign-in">
        <p>
          The web inbox gets an address on your domain, and Cloudflare Access in front of it lets in only the people you added. flaremail
          sets both up.
        </p>
      </StepHeader>
      <div className="flex flex-col gap-6">
        <Field label="Web inbox address" hint="A name on one of your domains that is not in use yet.">
          <div className="flex items-center rounded-md border border-line-strong bg-surface focus-within:border-accent">
            <span className="shrink-0 pl-2.5 text-sm text-muted">https://</span>
            <PlainInput
              value={plan.webHostname}
              onChange={(e) => update({ webHostname: e.target.value.trim().toLowerCase() })}
              className={cx(INLINE_INPUT, "pl-0.5")}
            />
          </div>
        </Field>
        {check.isFetching && (
          <p className="-mt-3 flex items-center gap-2 text-sm text-muted">
            <Spinner /> Checking {hostname}…
          </p>
        )}
        {check.isError && <ErrorBox error={check.error} />}
        {check.data && !check.isFetching && <Problems problems={check.data.problems} warnings={[]} />}
        {setup.zero_trust ? (
          <Notice>
            People sign in through your Zero Trust team, <strong>{setup.zero_trust.team_domain}</strong>, with a code emailed to their
            sign-in address.
          </Notice>
        ) : (
          <Field
            label="Zero Trust team name"
            hint={
              <>
                Your account has no Zero Trust team yet; flaremail creates it. People see{" "}
                <strong>{plan.teamName || "name"}.cloudflareaccess.com</strong> when they sign in. Access is free for up to 50 people.
              </>
            }
            error={plan.teamName && !TEAM.test(plan.teamName) ? "Letters, digits and hyphens." : undefined}
          >
            <Input value={plan.teamName} onChange={(e) => update({ teamName: e.target.value.trim().toLowerCase() })} />
          </Field>
        )}
      </div>
    </>
  );
}

export function signInReady(plan: Plan, setup: OnboardingSetup, check: HostnameCheck | undefined): boolean {
  if (setup.sign_in.from_vars) return true;
  if (!setup.zero_trust && !TEAM.test(plan.teamName)) return false;
  return Boolean(check && check.hostname === plan.webHostname.trim().toLowerCase() && check.problems.length === 0);
}
