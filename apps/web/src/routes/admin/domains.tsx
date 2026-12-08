import { useId, useState, type ReactNode } from "react";
import { createFileRoute } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { AlertTriangle, CheckCircle2, ChevronDown, Globe, MinusCircle, RefreshCw, Wrench, XCircle } from "../../components/icons";
import type { CreateDomainRequest, Domain, DomainSetupStep } from "@flaremail/api";
import { api } from "../../lib/api";
import { adminMailboxesQuery, domainsQuery, keys, meQuery, setupQuery, zonesQuery } from "../../lib/queries";
import {
  Badge,
  Button,
  Card,
  Collapse,
  Dialog,
  EmptyState,
  ErrorBox,
  Field,
  IconTile,
  Input,
  Loading,
  Notice,
  PageHeader,
  PlainButton,
  QueryList,
  Select,
  cx,
  useConfirm,
  useToast,
} from "../../components/ui";

export const Route = createFileRoute("/admin/domains")({
  component: Domains,
});

function Domains() {
  const { data: me } = useSuspenseQuery(meQuery);
  const list = useQuery(domainsQuery);
  const [adding, setAdding] = useState(false);
  return (
    <>
      <PageHeader
        title="Domains"
        description="The domains flaremail receives and sends mail for. Each must use Cloudflare DNS in your account."
        actions={
          me.is_owner && (
            <Button variant="primary" onClick={() => setAdding(true)}>
              Add domain
            </Button>
          )
        }
      />
      <QueryList
        query={list}
        empty={
          <EmptyState icon={<Globe className="size-8" />} title="No domains yet">
            {me.is_owner ? "Add a domain to start receiving mail." : "You do not administer any domains."}
          </EmptyState>
        }
      >
        {(items) => (
          <div className="flex flex-col gap-4">
            {items.map((d, i) => (
              // The top domain and any that need attention start open; the rest start closed so a long list stays short.
              <DomainCard key={d.id} domain={d} owner={me.is_owner} defaultOpen={i === 0 || d.status === "error"} />
            ))}
          </div>
        )}
      </QueryList>
      {me.is_owner && <AddDomainDialog open={adding} onClose={() => setAdding(false)} />}
    </>
  );
}

const STEP_LABELS: Record<DomainSetupStep["step"], string> = {
  check_zone: "Domain is on Cloudflare",
  enable_routing: "Email Routing on",
  routing_rule: "Incoming mail goes to flaremail",
  remove_old_rules: "Old routing rules removed",
  enable_sending: "Email Sending on",
  sending_settings: "Sending settings",
  event_subscription: "Delivery events",
};

const STEP_STATUS: Record<DomainSetupStep["status"], { icon: ReactNode; label: string; tone: "ok" | "danger" | "warn" | "neutral" }> = {
  done: { icon: <CheckCircle2 className="size-[18px] text-ok" aria-hidden />, label: "Done", tone: "ok" },
  failed: { icon: <XCircle className="size-[18px] text-danger" aria-hidden />, label: "Failed", tone: "danger" },
  manual: { icon: <Wrench className="size-[18px] text-warn" aria-hidden />, label: "By hand", tone: "warn" },
  skipped: { icon: <MinusCircle className="size-[18px] text-faint" aria-hidden />, label: "Skipped", tone: "neutral" },
};

const DOMAIN_STATUS: Record<Domain["status"], string> = { active: "Active", pending: "Setting up", error: "Needs attention" };

function DomainCard({ domain: d, owner, defaultOpen }: { domain: Domain; owner: boolean; defaultOpen: boolean }) {
  const [open, setOpen] = useState(defaultOpen);
  const bodyId = useId();
  const mailboxes = useQuery(adminMailboxesQuery);
  const qc = useQueryClient();
  const toast = useToast();
  const confirm = useConfirm();
  const refresh = () => void qc.invalidateQueries({ queryKey: keys.admin });
  const update = useMutation({
    mutationFn: (catchAll: string | null) =>
      api<Domain>(`/v1/domains/${d.id}`, { method: "PATCH", body: { catch_all_mailbox_id: catchAll } }),
    onSuccess: refresh,
    onError: (e) => toast.error(e),
  });
  const rerun = useMutation({
    mutationFn: () => api<Domain>(`/v1/domains/${d.id}/setup`, { method: "POST", body: {} }),
    onSuccess: (res) => {
      toast.info(res.status === "active" ? `${d.name} is set up.` : `Setup for ${d.name} still needs attention.`);
      refresh();
    },
    onError: (e) => toast.error(e),
  });
  const remove = useMutation({
    mutationFn: () => api(`/v1/domains/${d.id}`, { method: "DELETE" }),
    onSuccess: () => {
      toast.info(`${d.name} removed.`);
      refresh();
    },
    onError: (e) => toast.error(e),
  });
  const tone = d.status === "active" ? "ok" : d.status === "error" ? "danger" : "warn";
  const done = d.setup.filter((x) => x.status === "done").length;
  // Without an API token flaremail cannot check any step, so there is no progress to show.
  const allByHand = d.setup.length > 0 && d.setup.every((x) => x.status === "manual");
  return (
    <Card className="overflow-hidden">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-3 px-4 py-3.5">
        <PlainButton
          aria-expanded={open}
          aria-controls={bodyId}
          onClick={() => setOpen(!open)}
          className="-m-2 flex min-w-0 flex-1 basis-40 items-center gap-4 rounded-lg p-2 text-left transition-colors duration-150 ease-smooth hover:bg-hover"
        >
          <IconTile tone={tone}>
            <Globe />
          </IconTile>
          <span className="min-w-0 flex-1">
            <span className="flex flex-wrap items-center gap-2">
              <span className="text-base font-medium break-all">{d.name}</span>
              <Badge tone={tone}>{DOMAIN_STATUS[d.status]}</Badge>
            </span>
            <span className="block text-[13px] text-muted">
              {d.address_count} address{d.address_count === 1 ? "" : "es"}
              {d.is_subdomain && ` · Subdomain of ${d.zone_name}`}
            </span>
          </span>
          <ChevronDown className={cx("size-5 shrink-0 text-muted transition-transform duration-200 ease-smooth", !open && "-rotate-90")} aria-hidden />
        </PlainButton>
        {owner && (
          <div className="flex gap-2">
            <Button size="sm" busy={rerun.isPending} onClick={() => rerun.mutate()}>
              {!rerun.isPending && <RefreshCw className="size-3.5" aria-hidden />}
              Run setup again
            </Button>
            <Button
              size="sm"
              variant="danger"
              busy={remove.isPending}
              onClick={async () => {
                const ok = await confirm({
                  title: `Remove ${d.name}?`,
                  description: "Its addresses stop receiving mail. Mailboxes and their mail stay, and so does the domain's DNS.",
                  confirmLabel: "Remove domain",
                  danger: true,
                });
                if (ok) remove.mutate();
              }}
            >
              Remove
            </Button>
          </div>
        )}
      </div>
      <Collapse open={open} id={bodyId} className="grid gap-x-8 gap-y-6 border-t border-line p-4 md:grid-cols-2">
        <div>
          <div className="mb-3 flex items-center justify-between gap-3">
            <h3 className="text-sm font-medium">Setup</h3>
            <span className="text-[13px] text-muted">{allByHand ? "Done in the Cloudflare dashboard" : `${done} of ${d.setup.length} done`}</span>
          </div>
          <div
            hidden={allByHand}
            className="mb-4 flex h-1.5 gap-0.5 overflow-hidden rounded-full"
            role="img"
            aria-label={`${done} of ${d.setup.length} setup steps done`}
          >
            {d.setup.map((x) => (
              <span
                key={x.step}
                className={cx(
                  "flex-1",
                  x.status === "done" ? "bg-ok" : x.status === "failed" ? "bg-danger" : x.status === "manual" ? "bg-warn/60" : "bg-line",
                )}
              />
            ))}
          </div>
          <ul className="flex flex-col gap-3">
            {d.setup.map((x) => {
              const status = STEP_STATUS[x.status];
              return (
                <li key={x.step} className="flex gap-3 text-sm">
                  <span className="mt-px">{status.icon}</span>
                  <span className="min-w-0 flex-1">
                    <span className="flex flex-wrap items-center gap-2">
                      <span className="font-medium">{STEP_LABELS[x.step]}</span>
                      {x.status !== "done" && <Badge tone={status.tone}>{status.label}</Badge>}
                    </span>
                    {x.detail && <span className="mt-0.5 block text-[13px] break-words text-muted">{x.detail}</span>}
                  </span>
                </li>
              );
            })}
          </ul>
        </div>
        <div className="flex flex-col gap-4">
          <Select
            label="Catch-all mailbox"
            hint="Receives mail sent to addresses on this domain that do not exist. Without one, such mail is refused."
            value={d.catch_all_mailbox_id ?? ""}
            disabled={update.isPending}
            onValueChange={(v) => update.mutate(v || null)}
            items={[
              { value: "", label: "None: refuse unknown addresses" },
              ...(mailboxes.data ?? []).map((m) => ({ value: m.id, label: `${m.display_name} (${m.addresses[0]})` })),
            ]}
          />
          {d.warnings.length > 0 && (
            <div className="flex flex-col gap-2">
              {d.warnings.map((w, i) => (
                <div key={i} className="flex gap-2 rounded-md border border-warn/30 bg-warn-soft px-3 py-2 text-[13px] text-warn">
                  <AlertTriangle className="mt-0.5 size-4 shrink-0" />
                  <span>{w}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      </Collapse>
    </Card>
  );
}

function AddDomainDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const setup = useQuery({ ...setupQuery, enabled: open });
  const hasToken = setup.data?.cloudflare_api.token_set ?? false;
  const zones = useQuery({ ...zonesQuery, enabled: open && hasToken });
  const [name, setName] = useState("");
  const qc = useQueryClient();
  const toast = useToast();
  const create = useMutation({
    mutationFn: () => {
      const body: CreateDomainRequest = { name: name.trim().toLowerCase(), mode: hasToken ? "api" : "manual" };
      return api<Domain>("/v1/domains", { method: "POST", body });
    },
    onSuccess: (d) => {
      void qc.invalidateQueries({ queryKey: keys.admin });
      toast.info(d.status === "active" ? `${d.name} is ready.` : `${d.name} was added. Check its setup steps.`);
      setName("");
      onClose();
    },
  });
  const available = (zones.data ?? []).filter((z) => !z.added);
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="Add domain"
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" busy={create.isPending} disabled={!name.trim()} onClick={() => create.mutate()}>
            Add
          </Button>
        </>
      }
    >
      {setup.isPending ? (
        <Loading />
      ) : hasToken ? (
        <>
          <p className="text-sm text-muted">
            flaremail turns on Email Routing and Email Sending for the domain and points its incoming mail at this Worker. Any mail the
            domain receives elsewhere today stops arriving there.
          </p>
          {zones.isError && <ErrorBox error={zones.error} title="Could not list your zones." />}
          {available.length > 0 && (
            <Select
              label="Zone"
              placeholder="Choose a zone…"
              value={available.some((z) => z.name === name) ? name : null}
              onValueChange={setName}
              items={available.map((z) => ({ value: z.name, label: z.status !== "active" ? `${z.name} (${z.status})` : z.name }))}
            />
          )}
          <Field label="Domain" hint="A zone above, or a subdomain of one, such as mail.example.com.">
            <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="example.com" />
          </Field>
        </>
      ) : (
        <>
          <Notice tone="warn">
            No Cloudflare API token is set, so flaremail only records the domain. You then turn on Email Routing and Email Sending in the
            Cloudflare dashboard yourself; the domain's setup list says what to do.
          </Notice>
          <Field label="Domain">
            <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="example.com" />
          </Field>
        </>
      )}
      {create.error && <ErrorBox error={create.error} />}
    </Dialog>
  );
}
