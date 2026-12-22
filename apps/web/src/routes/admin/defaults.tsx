import { useEffect, useState } from "react";
import { createFileRoute, redirect } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { DeploymentDefaults } from "@flaremail/api";
import { api } from "../../lib/api";
import { defaultsQuery, keys, meQuery } from "../../lib/queries";
import { defaultsOfLook, lookOfDefaults } from "../../lib/display";
import { DefaultsFields } from "../../components/onboarding/DefaultsStep";
import { ThemeOptions } from "../../components/DisplaySettings";
import { AiSwitches } from "../../components/AiFeatures";
import { Button, Card, ErrorBox, Loading, PageHeader, Section, useToast } from "../../components/ui";

export const Route = createFileRoute("/admin/defaults")({
  beforeLoad: async ({ context }) => {
    const me = await context.queryClient.ensureQueryData(meQuery);
    if (!me.is_owner) throw redirect({ to: "/admin/domains" });
  },
  component: Defaults,
});

function Defaults() {
  const saved = useQuery(defaultsQuery);
  const [draft, setDraft] = useState<DeploymentDefaults | null>(null);
  useEffect(() => {
    if (saved.data && !draft) setDraft(saved.data);
  }, [saved.data, draft]);
  const qc = useQueryClient();
  const toast = useToast();
  const save = useMutation({
    mutationFn: (d: DeploymentDefaults) => api<DeploymentDefaults>("/v1/defaults", { method: "PUT", body: d }),
    onSuccess: (d) => {
      qc.setQueryData(defaultsQuery.queryKey, d);
      setDraft(d);
      void qc.invalidateQueries({ queryKey: keys.me });
      toast.info("Defaults saved.");
    },
  });
  if (saved.isError) return <ErrorBox error={saved.error} />;
  if (!draft) return <Loading />;
  const changed = JSON.stringify(draft) !== JSON.stringify(saved.data);
  const patch = (p: Partial<DeploymentDefaults>) => setDraft({ ...draft, ...p });
  return (
    <>
      <PageHeader
        title="Defaults"
        description="How the web inbox starts out for everyone, and what new mailboxes get. People who change a setting for themselves in Settings keep their choice."
        actions={
          <Button variant="primary" busy={save.isPending} disabled={!changed} onClick={() => save.mutate(draft)}>
            Save
          </Button>
        }
      />
      {save.error && (
        <div className="mb-4">
          <ErrorBox error={save.error} />
        </div>
      )}
      <Section title="Theme">
        <Card className="p-5">
          <ThemeOptions
            grouped
            className="grid-cols-3 sm:grid-cols-5 lg:grid-cols-6"
            value={lookOfDefaults(draft)}
            onChange={(v) => patch(defaultsOfLook(v.look, v.pane))}
          />
        </Card>
      </Section>
      <Section title="Settings">
        <Card className="p-5">
          <DefaultsFields value={draft} onChange={patch} />
        </Card>
      </Section>
      <Section
        title="AI for new mailboxes"
        description="What mailboxes created from now on start with. Mailboxes you already have keep theirs: change those under Mailboxes. Runs on Workers AI, billed to this deployment's Cloudflare account."
      >
        <Card>
          <AiSwitches value={draft.mailbox_ai} onChange={(mailbox_ai) => patch({ mailbox_ai })} className="py-1" />
        </Card>
      </Section>
    </>
  );
}
