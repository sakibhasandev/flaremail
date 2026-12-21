// The pages of setup, one per step. Each edits part of the plan; nothing
// changes in Cloudflare or flaremail until the last page runs the plan, except
// on the Mail apps page: the proxy's server needs its DNS record before the
// proxy is installed there, so that page adds it at once.

import { useEffect, useState, type ReactNode } from "react";
import { useQuery, type UseQueryResult } from "@tanstack/react-query";
import { RadioGroup } from "@base-ui/react/radio-group";
import { Radio } from "@base-ui/react/radio";
import {
  CATEGORIES,
  type Category,
  type CloudflareZone,
  type DomainCheck,
  type HostnameCheck,
  type OnboardingSetup,
  type Role,
  type TokenCheck,
} from "@flaremail/api";
import { AlertTriangle, CheckCircle2, ExternalLink, Globe, Plus, Trash2, Users, XCircle } from "./icons";
import { api } from "../lib/api";
import { useDebounced } from "../lib/debounce";
import { zonesQuery } from "../lib/queries";
import { TAB_CATEGORIES, defaultsOfLook, lookOfDefaults, previewLook } from "../lib/display";
import { isEmail, isLocalPart, newPerson, suggestLocal, TOKEN_URL, type Plan } from "../lib/onboarding";
import { CATEGORY_META } from "./categories";
import { DensityOptions, InboxTypeOptions, ReadingPaneOptions, ThemeOptions } from "./DisplaySettings";
import { MailServerSetup } from "./MailServerSetup";
import {
  Avatar,
  Badge,
  Button,
  Card,
  CheckboxControl,
  cx,
  ErrorBox,
  Field,
  IconButton,
  IconTile,
  Input,
  Loading,
  Notice,
  PlainInput,
  Select,
  Spinner,
} from "./ui";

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

function ExternalA({ href, children }: { href: string; children: ReactNode }) {
  return (
    <a href={href} target="_blank" rel="noreferrer" className="inline-flex items-center gap-0.5 font-medium text-accent hover:underline">
      {children}
      <ExternalLink className="size-3.5" aria-hidden />
    </a>
  );
}

/** How to make the API token, for when it is missing or lost, as numbered steps. */
export function TokenHelp() {
  const steps: ReactNode[] = [
    <>
      <ExternalA href={TOKEN_URL}>Create a token with flaremail's permissions</ExternalA>. The page ticks all of them. Leave it on all zones, or
      pick the ones you will use.
    </>,
    <>
      Set it as the <code className="rounded bg-subtle px-1 py-0.5 font-mono text-[12px] text-fg">FLAREMAIL_CF_API_TOKEN</code> secret in the
      Worker's settings, under Settings → Variables and Secrets.
    </>,
    <>Reload this page.</>,
  ];
  return (
    <ol className="flex flex-col gap-3 text-sm text-muted">
      {steps.map((s, i) => (
        <li key={i} className="flex gap-3">
          <span className="grid size-6 shrink-0 place-items-center rounded-full bg-subtle text-xs font-medium text-fg" aria-hidden>
            {i + 1}
          </span>
          <span className="min-w-0 pt-0.5 leading-relaxed">{s}</span>
        </li>
      ))}
    </ol>
  );
}

function Problems({ problems, warnings }: { problems: string[]; warnings: string[] }) {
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

// ---------------------------------------------------------------- domain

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

// ---------------------------------------------------------------- you

export function YouStep({ plan, update }: StepProps) {
  const onDomain = plan.ownerEmail.trim().toLowerCase().endsWith(`@${plan.domain}`);
  return (
    <>
      <StepHeader title="You">
        <p>You are the owner: you manage the domain, its mailboxes and its people.</p>
      </StepHeader>
      <div className="flex flex-col gap-5">
        <Field
          label="Your sign-in address"
          hint="You sign in to the web inbox with this address. Use one outside flaremail, such as the address of your Cloudflare account."
          error={plan.ownerEmail && !isEmail(plan.ownerEmail) ? "Enter an email address." : undefined}
        >
          <Input type="email" autoComplete="email" value={plan.ownerEmail} onChange={(e) => update({ ownerEmail: e.target.value })} />
        </Field>
        {onDomain && (
          <Notice tone="warn">
            Sign in with an address outside {plan.domain}. Sign-in codes are sent by email, and until flaremail is set up, mail to{" "}
            {plan.domain} goes nowhere.
          </Notice>
        )}
        <Field label="Your name" hint="Shown on the mail you send.">
          <Input autoComplete="name" value={plan.ownerName} onChange={(e) => {
            const ownerName = e.target.value;
            update({ ownerName, ...(plan.ownerLocal && plan.ownerLocal !== suggestLocal(plan.ownerName, plan.ownerEmail) ? {} : { ownerLocal: suggestLocal(ownerName, plan.ownerEmail) }) });
          }} />
        </Field>
        <AddressField label="Your new address" domain={plan.domain} value={plan.ownerLocal} onChange={(ownerLocal) => update({ ownerLocal })} />
        {isLocalPart(plan.ownerLocal) && <SenderPreview name={plan.ownerName.trim()} address={`${plan.ownerLocal}@${plan.domain}`} />}
      </div>
    </>
  );
}

/** How the owner's mail will look to the people who get it. */
function SenderPreview({ name, address }: { name: string; address: string }) {
  return (
    <div className="rounded-lg border border-line bg-subtle/60 px-4 py-3">
      <p className="mb-2 text-xs text-muted">People see your mail as from</p>
      <div className="flex min-w-0 items-center gap-3">
        <Avatar name={name || address} size="sm" />
        <p className="min-w-0 text-sm break-words">
          {name && <span className="font-medium">{name} </span>}
          <span className={name ? "text-muted" : "font-medium"}>{name ? `<${address}>` : address}</span>
        </p>
      </div>
    </div>
  );
}

/** An input inside a bordered box that also holds fixed text, such as "@example.com". */
const INLINE_INPUT = "h-8.5 min-w-0 flex-1 bg-transparent px-2.5 text-sm text-fg placeholder:text-faint focus:outline-none";

function AddressField({ label, domain, value, onChange }: { label: string; domain: string; value: string; onChange: (v: string) => void }) {
  return (
    <Field label={label} error={value && !isLocalPart(value) ? "Use letters, digits, dots, hyphens and underscores." : undefined}>
      <div className="flex items-center rounded-md border border-line-strong bg-surface focus-within:border-accent">
        <PlainInput
          value={value}
          onChange={(e) => onChange(e.target.value.trim().toLowerCase())}
          placeholder="name"
          className={INLINE_INPUT}
        />
        <span className="shrink-0 pr-2.5 text-sm text-muted">@{domain}</span>
      </div>
    </Field>
  );
}

export function youReady(plan: Plan): boolean {
  return isEmail(plan.ownerEmail) && isLocalPart(plan.ownerLocal);
}

// ---------------------------------------------------------------- people

const ROLE_ITEMS: { value: Role; label: string }[] = [
  { value: "member", label: "Member" },
  { value: "domain_admin", label: "Admin of this domain" },
  { value: "owner", label: "Owner" },
];

export function PeopleStep({ plan, update }: StepProps) {
  // The person just added, whose name field takes focus.
  const [added, setAdded] = useState<string | null>(null);
  const setPerson = (key: string, patch: Partial<Plan["people"][number]>) =>
    update({ people: plan.people.map((p) => (p.key === key ? { ...p, ...patch } : p)) });
  const addPerson = () => {
    const p = newPerson();
    setAdded(p.key);
    update({ people: [...plan.people, p] });
  };
  return (
    <>
      <StepHeader title="People">
        <p>
          Add the people who will use this flaremail, or skip this and add them later under Admin → People. They sign in with a code that
          Cloudflare emails to their sign-in address, so use an address they read today, outside {plan.domain}.
        </p>
      </StepHeader>
      <div className="flex flex-col gap-4">
        {plan.people.length === 0 && (
          <div className="flex flex-col items-center gap-3 rounded-xl border border-dashed border-line-strong px-6 py-10 text-center">
            <IconTile tone="neutral">
              <Users />
            </IconTile>
            <div>
              <p className="text-sm font-medium">Just you so far</p>
              <p className="mt-0.5 text-[13px] text-muted">Each person can get an address of their own, or share yours.</p>
            </div>
            <Button onClick={addPerson}>
              <Plus className="size-4" aria-hidden /> Add a person
            </Button>
          </div>
        )}
        {plan.people.map((p, i) => {
          const local = p.local || suggestLocal(p.name, p.email);
          const title = p.name.trim() || `Person ${i + 1}`;
          return (
            <Card key={p.key} className="p-4 sm:p-5">
              <div className="mb-4 flex items-center gap-3">
                <Avatar name={p.name.trim() || p.email || "?"} size="sm" />
                <div className="min-w-0 flex-1">
                  <h2 className="truncate text-sm font-medium">{title}</h2>
                  <p className="truncate text-xs text-muted">
                    {p.mailbox === "own" && isLocalPart(local)
                      ? `${local}@${plan.domain}`
                      : p.mailbox === "shared"
                        ? `Shares ${plan.ownerLocal}@${plan.domain}`
                        : "No mailbox yet"}
                  </p>
                </div>
                <IconButton label={`Remove ${title}`} onClick={() => update({ people: plan.people.filter((x) => x.key !== p.key) })}>
                  <Trash2 className="size-4" />
                </IconButton>
              </div>
              <div className="grid gap-4 sm:grid-cols-2">
                <Field label="Name">
                  <Input value={p.name} autoFocus={p.key === added} onChange={(e) => setPerson(p.key, { name: e.target.value })} />
                </Field>
                <Field label="Sign-in address" error={p.email && !isEmail(p.email) ? "Enter an email address." : undefined}>
                  <Input type="email" value={p.email} onChange={(e) => setPerson(p.key, { email: e.target.value })} />
                </Field>
                <Select<Role> label="Role" value={p.role} onValueChange={(role) => setPerson(p.key, { role })} items={ROLE_ITEMS} />
                <Select<"own" | "shared" | "none">
                  label="Mailbox"
                  value={p.mailbox}
                  onValueChange={(mailbox) => setPerson(p.key, { mailbox, local })}
                  items={[
                    { value: "own", label: "Their own address" },
                    { value: "shared", label: `Share ${plan.ownerLocal}@${plan.domain}` },
                    { value: "none", label: "None for now" },
                  ]}
                />
                {p.mailbox === "own" && (
                  <div className="sm:col-span-2">
                    <AddressField label="Their address" domain={plan.domain} value={local} onChange={(v) => setPerson(p.key, { local: v })} />
                  </div>
                )}
              </div>
              {p.email.trim().toLowerCase().endsWith(`@${plan.domain}`) && (
                <div className="mt-3">
                  <Notice tone="warn">Use a sign-in address outside {plan.domain}: whoever reads that mailbox could sign in as them.</Notice>
                </div>
              )}
            </Card>
          );
        })}
        {plan.people.length > 0 && (
          <div>
            <Button onClick={addPerson}>
              <Plus className="size-4" aria-hidden /> Add another person
            </Button>
          </div>
        )}
      </div>
    </>
  );
}

export function peopleReady(plan: Plan): boolean {
  const emails = new Set([plan.ownerEmail.trim().toLowerCase()]);
  const locals = new Set([plan.ownerLocal]);
  for (const p of plan.people) {
    const email = p.email.trim().toLowerCase();
    if (!isEmail(email) || emails.has(email)) return false;
    emails.add(email);
    if (p.mailbox === "own") {
      const local = p.local || suggestLocal(p.name, p.email);
      if (!isLocalPart(local) || locals.has(local)) return false;
      locals.add(local);
    }
  }
  return true;
}

/** Fills in each person's address from their name when it was left as suggested. */
export function settlePeople(plan: Plan): Plan["people"] {
  return plan.people.map((p) => ({ ...p, local: p.local || suggestLocal(p.name, p.email) }));
}

// ---------------------------------------------------------------- defaults

const QUOTAS: { value: string; label: string }[] = [
  { value: "none", label: "No limit" },
  { value: String(1e9), label: "1 GB" },
  { value: String(5e9), label: "5 GB" },
  { value: String(15e9), label: "15 GB" },
  { value: String(50e9), label: "50 GB" },
];

function Group({ title, description, children }: { title: string; description?: string; children: ReactNode }) {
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

/** The deployment's defaults, without the theme. Also on Admin → Defaults. */
export function DefaultsFields({ value, onChange }: { value: Plan["defaults"]; onChange: (patch: Partial<Plan["defaults"]>) => void }) {
  const [limit, setLimit] = useState(String(value.mailbox_daily_send_limit));
  const tabs = (c: Category, on: boolean) =>
    onChange({ inbox_tabs: CATEGORIES.filter((x) => (x === c ? on : value.inbox_tabs.includes(x))) });
  const quotaValue = value.mailbox_quota_bytes === null ? "none" : String(value.mailbox_quota_bytes);
  return (
    <div className="flex flex-col gap-7">
      <Group title="Density" description="How much room each message gets in the list.">
        <div className="max-w-md">
          <DensityOptions value={value.density} onChange={(density) => onChange({ density })} />
        </div>
      </Group>
      <Group title="Reading pane" description="Open a message beside or below the list, or in its place.">
        <div className="max-w-md">
          <ReadingPaneOptions value={value.reading_pane} onChange={(reading_pane) => onChange({ reading_pane })} />
        </div>
      </Group>
      <Group title="Inbox type">
        <div className="max-w-md">
          <InboxTypeOptions value={value.inbox_type} onChange={(inbox_type) => onChange({ inbox_type })} />
        </div>
      </Group>
      <Group title="Inbox tabs" description="Categories with a tab of their own. Other mail shows in Primary.">
        <div className="flex flex-wrap gap-x-5 gap-y-2">
          {TAB_CATEGORIES.map((c) => {
            const meta = CATEGORY_META[c];
            const Icon = meta.icon;
            return (
              <label key={c} className="flex cursor-pointer items-center gap-2 text-sm">
                <CheckboxControl checked={value.inbox_tabs.includes(c)} onCheckedChange={(on) => tabs(c, on)} />
                <Icon className={cx("size-4", meta.color)} aria-hidden />
                {meta.label}
              </label>
            );
          })}
        </div>
      </Group>
      <Group title="Images">
        <label className="flex cursor-pointer items-start gap-3 text-sm">
          <CheckboxControl className="mt-0.5" checked={value.show_images} onCheckedChange={(show_images) => onChange({ show_images })} />
          <span>
            Show images in messages automatically
            <span className="block text-[13px] text-muted">Loading them can tell senders when a message was opened.</span>
          </span>
        </label>
      </Group>
      <Group title="New mailboxes">
        <div className="grid max-w-md gap-4 sm:grid-cols-2">
          <Select
            label="Storage"
            value={QUOTAS.some((q) => q.value === quotaValue) ? quotaValue : null}
            onValueChange={(v) => onChange({ mailbox_quota_bytes: v === "none" ? null : Number(v) })}
            items={QUOTAS}
          />
          <Field label="Messages sent a day" error={/^\d+$/.test(limit) && Number(limit) >= 1 ? undefined : "1 or more."}>
            <Input
              inputMode="numeric"
              value={limit}
              onChange={(e) => {
                setLimit(e.target.value);
                const n = Number(e.target.value);
                if (Number.isSafeInteger(n) && n >= 1 && n <= 100_000) onChange({ mailbox_daily_send_limit: n });
              }}
            />
          </Field>
        </div>
      </Group>
    </div>
  );
}

export function DefaultsStep({ plan, update }: StepProps) {
  return (
    <>
      <StepHeader title="Default settings">
        <p>How the web inbox starts out for everyone. Each person can still change these for themselves in Settings.</p>
      </StepHeader>
      <DefaultsFields value={plan.defaults} onChange={(patch) => update({ defaults: { ...plan.defaults, ...patch } })} />
    </>
  );
}

// ---------------------------------------------------------------- theme

export function ThemeStep({ plan, update }: StepProps) {
  const value = lookOfDefaults(plan.defaults);
  return (
    <>
      <StepHeader title="Theme">
        <p>The look everyone starts with. This page shows it as you choose.</p>
      </StepHeader>
      <ThemeOptions
        grouped
        className="grid-cols-3 sm:grid-cols-4"
        value={value}
        onChange={(v) => {
          const next = { ...plan.defaults, ...defaultsOfLook(v.look, v.pane) };
          update({ defaults: next });
          previewLook(next.background, next.theme);
        }}
      />
    </>
  );
}

// ---------------------------------------------------------------- sign-in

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

// ---------------------------------------------------------------- mail apps

/** The proxy's name: mail.<zone>, which mail apps guess, unless the web inbox took it. */
export function suggestMailServer(zone: string, webHostname: string): string {
  return `mail.${zone}` === webHostname.trim().toLowerCase() ? `imap.${zone}` : `mail.${zone}`;
}

export function MailAppsStep({ plan, update }: StepProps) {
  return (
    <>
      <StepHeader title="Mail apps">
        <p>
          The web inbox works on its own. To also use Apple Mail, Outlook, Thunderbird or a phone's mail app, run flaremail's proxy on a
          server of yours. You can skip this and do it later under Admin → Mail apps.
        </p>
      </StepHeader>
      <MailServerSetup
        draft={{ hostname: plan.proxyHostname, ipv4: plan.proxyIpv4, ipv6: plan.proxyIpv6 }}
        onChange={(p) =>
          update({
            ...(p.hostname !== undefined && { proxyHostname: p.hostname }),
            ...(p.ipv4 !== undefined && { proxyIpv4: p.ipv4 }),
            ...(p.ipv6 !== undefined && { proxyIpv6: p.ipv6 }),
          })
        }
      />
    </>
  );
}
