// Setup: the domain to receive mail for.

import { useState } from "react";
import { useQuery, type UseQueryResult } from "@tanstack/react-query";
import { RadioGroup } from "@base-ui/react/radio-group";
import { Radio } from "@base-ui/react/radio";
import type { CloudflareZone, DomainCheck, TokenCheck } from "@flaremail/api";
import { CheckCircle2, Globe } from "../icons";
import { api } from "../../lib/api";
import { useDebounced } from "../../lib/debounce";
import { zonesQuery } from "../../lib/queries";
import { TOKEN_URL, type Plan } from "../../lib/onboarding";
import { Badge, ErrorBox, Field, Input, Loading, Notice, Spinner } from "../ui";
import { ExternalA, Problems, StepHeader, type StepProps } from "./step";

export const domainCheckQuery = (name: string) => ({
  queryKey: ["onboarding", "domain-check", name] as const,
  queryFn: () => api<DomainCheck>("/v1/onboarding/domain-check", { query: { name } }),
  enabled: name.includes("."),
  staleTime: 30_000,
  retry: false,
});

export function DomainStep({ plan, update, setup }: StepProps) {
  const zones = useQuery(zonesQuery);
  // A domain chosen earlier that is not one of the zones was typed as a subdomain. Known once the zones load.
  const [subdomainChosen, setSubdomain] = useState<boolean | null>(null);
  const subdomain = subdomainChosen ?? (Boolean(plan.domain) && zones.data !== undefined && !zones.data.some((z) => z.name === plan.domain));
  const name = useDebounced(plan.domain.trim().toLowerCase());
  const check = useQuery(domainCheckQuery(name));
  const failedChecks = setup.token_checks.filter((c) => !c.ok);
  const active = (zones.data ?? []).filter((z) => z.status === "active");
  return (
    <>
      <StepHeader title="Your domain">
        <p>
          Pick the domain your addresses will be on. flaremail turns on Cloudflare Email Routing and Email Sending for it, so mail sent to
          it arrives here. Mail it receives somewhere else today stops arriving there.
        </p>
      </StepHeader>
      {failedChecks.length > 0 && <TokenProblems checks={failedChecks} />}
      {zones.isPending ? (
        <Loading label="Finding your domains…" />
      ) : zones.isError ? (
        <ErrorBox error={zones.error} title="Could not list the domains in your Cloudflare account." onRetry={() => void zones.refetch()} />
      ) : active.length === 0 ? (
        <Notice tone="warn">
          This Cloudflare account has no active domains yet. <ExternalA href="https://dash.cloudflare.com/?to=/:account/add-site">Add one</ExternalA>
          , wait until it is active, then reload this page.
        </Notice>
      ) : (
        <div className="flex flex-col gap-4">
          <DomainPicker zones={active} domain={plan.domain} update={update} subdomain={subdomain} setSubdomain={setSubdomain} />
          <DomainCheckStatus name={name} check={check} />
        </div>
      )}
    </>
  );
}

/** What the API token cannot do, from the checks setup ran on it. */
function TokenProblems({ checks }: { checks: TokenCheck[] }) {
  return (
    <div className="mb-5">
      <Notice tone="warn">
        <p className="mb-1 font-medium">flaremail cannot do everything it needs with this API token.</p>
        <ul className="list-disc space-y-0.5 pl-5">
          {checks.map((c) => (
            <li key={c.area}>{c.detail}</li>
          ))}
        </ul>
        <p className="mt-1">
          Edit the token in Cloudflare (its value stays the same), then reload this page. <ExternalA href={TOKEN_URL}>See the permissions</ExternalA>
        </p>
      </Notice>
    </div>
  );
}

/** The account's active domains to choose from, or a subdomain of one typed in. */
function DomainPicker({
  zones,
  domain,
  update,
  subdomain,
  setSubdomain,
}: {
  zones: CloudflareZone[];
  domain: string;
  update: StepProps["update"];
  subdomain: boolean;
  setSubdomain: (subdomain: boolean) => void;
}) {
  return (
    <>
      <RadioGroup
        aria-label="Domain"
        value={subdomain ? null : domain}
        onValueChange={(v) => {
          setSubdomain(false);
          update({ domain: v as string, webHostname: "" });
        }}
        className="grid gap-2 sm:grid-cols-2"
      >
        {zones.map((z) => (
          <Radio.Root
            key={z.id}
            value={z.name}
            className="flex cursor-pointer items-center gap-3 rounded-lg border border-line px-3.5 py-3 text-left text-sm transition-colors hover:bg-hover data-checked:border-accent data-checked:bg-accent-soft/50"
          >
            <Globe className="size-5 shrink-0 text-muted" aria-hidden />
            <span className="min-w-0 flex-1 truncate font-medium">{z.name}</span>
            {z.added && <Badge>Added</Badge>}
            <Radio.Indicator className="text-accent">
              <CheckCircle2 className="size-5" />
            </Radio.Indicator>
          </Radio.Root>
        ))}
      </RadioGroup>
      {subdomain ? (
        <Field label="Subdomain" hint="A subdomain of one of your domains, such as mail.example.com, when the domain itself gets mail elsewhere.">
          <Input value={domain} onChange={(e) => update({ domain: e.target.value.trim(), webHostname: "" })} placeholder="team.example.com" />
        </Field>
      ) : (
        <p className="text-sm">
          <button type="button" className="font-medium text-accent hover:underline" onClick={() => setSubdomain(true)}>
            Use a subdomain instead
          </button>
        </p>
      )}
    </>
  );
}

/** Whether the chosen domain can be set up: a spinner while it is checked, then its problems or that it is ready. */
function DomainCheckStatus({ name, check }: { name: string; check: UseQueryResult<DomainCheck> }) {
  return (
    <>
      {check.isFetching && (
        <p className="flex items-center gap-2 text-sm text-muted">
          <Spinner /> Checking {name}…
        </p>
      )}
      {check.isError && <ErrorBox error={check.error} />}
      {check.data && !check.isFetching && (
        <>
          <Problems problems={check.data.problems} warnings={check.data.warnings} />
          {check.data.problems.length === 0 && (
            <p className="flex items-center gap-2 text-sm text-ok">
              <CheckCircle2 className="size-4" aria-hidden /> {check.data.name} is ready to set up.
            </p>
          )}
        </>
      )}
    </>
  );
}

export function domainReady(plan: Plan, check: DomainCheck | undefined): boolean {
  return Boolean(check && check.name === plan.domain.trim().toLowerCase() && check.problems.length === 0);
}
