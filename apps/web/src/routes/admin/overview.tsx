import type { ReactNode } from "react";
import { createFileRoute, Link } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { CheckCircle2, ChevronRight, Circle, Globe, Inbox, Users, XCircle, type IconComponent } from "../../components/icons";
import type { SetupStatus } from "@flaremail/api";
import { setupQuery } from "../../lib/queries";
import { Badge, Card, ErrorBox, IconTile, Loading, PageHeader, Section } from "../../components/ui";
import { UpdatesSection } from "../../components/Updates";
import { InstallCountSection } from "../../components/InstallCount";

export const Route = createFileRoute("/admin/overview")({
  component: Overview,
});

function Check({ ok, optional, title, children }: { ok: boolean; optional?: boolean; title: string; children: ReactNode }) {
  return (
    <li className="flex gap-4 px-4 py-3.5">
      {ok ? (
        <CheckCircle2 className="mt-px size-5 shrink-0 text-ok" aria-label="Done" />
      ) : optional ? (
        <Circle className="mt-px size-5 shrink-0 text-faint" aria-label="Not set" />
      ) : (
        <XCircle className="mt-px size-5 shrink-0 text-danger" aria-label="Needs attention" />
      )}
      <div className="min-w-0 text-sm">
        <p className="flex flex-wrap items-center gap-2 font-medium">
          {title}
          {optional && <Badge>Optional</Badge>}
        </p>
        <div className="mt-0.5 text-muted">{children}</div>
      </div>
    </li>
  );
}

function Overview() {
  const setup = useQuery(setupQuery);
  if (setup.isPending) return <Loading />;
  if (setup.isError) return <ErrorBox error={setup.error} />;
  const s = setup.data;
  return (
    <>
      <PageHeader title="Overview" description="How this flaremail is set up. Everything lives in your own Cloudflare account." />
      <div className="mb-8 grid gap-3 sm:grid-cols-3">
        <Stat icon={Globe} label={s.domain_count === 1 ? "Domain" : "Domains"} value={s.domain_count} to="/admin/domains" />
        <Stat icon={Inbox} label={s.mailbox_count === 1 ? "Mailbox" : "Mailboxes"} value={s.mailbox_count} to="/admin/mailboxes" />
        <Stat icon={Users} label={s.user_count === 1 ? "Person" : "People"} value={s.user_count} to="/admin/users" />
      </div>
      <SetupChecks setup={s} />
      <UpdatesSection />
      <InstallCountSection />
    </>
  );
}

/** Each part of setup, whether it is done, and what to do when it is not. */
function SetupChecks({ setup: s }: { setup: SetupStatus }) {
  const accessOk = Boolean(s.access.team_domain && s.access.audience_set);
  const left = [Boolean(s.web_hostname), accessOk, Boolean(s.owner_email)].filter((ok) => !ok).length;
  return (
    <Section
      title="Setup"
      description={
        left === 0 ? "Everything required is done." : `${left} required ${left === 1 ? "setting needs" : "settings need"} attention.`
      }
    >
      <Card>
        <ul className="divide-y divide-line">
          <Check ok={Boolean(s.web_hostname)} title="Web hostname">
            {s.web_hostname ? (
              <>
                The web inbox is served at <code className="font-mono">{s.web_hostname}</code>. Every other hostname of the Worker serves only
                the API.
              </>
            ) : (
              "Not set. Setup normally chooses it; the WEB_HOSTNAME variable overrides it."
            )}
          </Check>
          <Check ok={accessOk} title="Cloudflare Access">
            {accessOk
              ? `Sign-in is checked against ${s.access.team_domain}.${
                  s.access.managed_policy ? " flaremail keeps the Access policy's list of people in step with People." : ""
                }`
              : "Not set. Setup normally creates the Access application; the ACCESS_TEAM_DOMAIN and ACCESS_AUD variables override it."}
          </Check>
          <Check ok={Boolean(s.owner_email)} title="Owner">
            {s.owner_email ?? "No owner yet. Setup makes one, or set OWNER_EMAIL."}
          </Check>
          <Check ok={s.cloudflare_api.token_set} optional title="Cloudflare API token">
            {s.cloudflare_api.token_set
              ? `Domains are set up automatically${s.cloudflare_api.account_id ? ` in account ${s.cloudflare_api.account_id}` : ""}.`
              : "Without the FLAREMAIL_CF_API_TOKEN secret, you set up Email Routing and Email Sending for each domain by hand."}
          </Check>
          <Check ok={Boolean(s.mail_server)} optional title="Mail apps">
            {s.mail_server ? (
              <>
                Mail apps connect to <code className="font-mono">{s.mail_server}</code>, flaremail's proxy.
              </>
            ) : (
              <>
                To use Apple Mail, Outlook or a phone, set up the proxy under{" "}
                <Link to="/admin/mail-apps" className="text-accent hover:underline">
                  Mail apps
                </Link>
                .
              </>
            )}
          </Check>
          <Check ok={s.raw_send_mode === "rest"} optional title="Sending from mail apps">
            {s.raw_send_mode === "rest"
              ? "Mail apps' messages go out in one call for all recipients."
              : "Mail apps' messages go out once per recipient. Setting FLAREMAIL_CF_API_TOKEN sends them in one call."}
          </Check>
        </ul>
      </Card>
    </Section>
  );
}

function Stat({
  icon: Icon,
  label,
  value,
  to,
}: {
  icon: IconComponent;
  label: string;
  value: number;
  to: "/admin/domains" | "/admin/mailboxes" | "/admin/users";
}) {
  return (
    <Link to={to} className="group flex items-center gap-4 rounded-xl border border-line p-4 transition-colors hover:bg-row-hover">
      <IconTile>
        <Icon />
      </IconTile>
      <span className="min-w-0 flex-1">
        <span className="block text-2xl leading-7 tabular-nums">{value}</span>
        <span className="text-sm text-muted">{label}</span>
      </span>
      <ChevronRight className="size-4 shrink-0 text-faint transition-transform group-hover:translate-x-0.5 group-hover:text-fg" aria-hidden />
    </Link>
  );
}
