import { useEffect, useState } from "react";
import { createFileRoute, redirect } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { domainsQuery, meQuery, proxyQuery, setupQuery } from "../../lib/queries";
import { MailServerSetup, type MailServerDraft } from "../../components/MailServerSetup";
import { ProxyUpdate } from "../../components/ProxyUpdate";
import { Card, ErrorBox, Loading, Notice, PageHeader } from "../../components/ui";

export const Route = createFileRoute("/admin/mail-apps")({
  beforeLoad: async ({ context }) => {
    const me = await context.queryClient.ensureQueryData(meQuery);
    if (!me.is_owner) throw redirect({ to: "/admin/domains" });
  },
  component: MailApps,
});

function MailApps() {
  const saved = useQuery(proxyQuery);
  const setup = useQuery(setupQuery);
  const domains = useQuery(domainsQuery);
  const [draft, setDraft] = useState<MailServerDraft | null>(null);
  useEffect(() => {
    if (draft || !saved.data || !domains.data) return;
    const zone = domains.data[0]?.zone_name ?? domains.data[0]?.name ?? "example.com";
    setDraft({ hostname: saved.data.hostname ?? `mail.${zone}`, ipv4: saved.data.ipv4 ?? "", ipv6: saved.data.ipv6 ?? "" });
  }, [draft, saved.data, domains.data]);
  return (
    <>
      <PageHeader
        title="Mail apps"
        description="Apple Mail, Outlook, Thunderbird and phones reach flaremail through its proxy, which runs on a server of yours and stores no mail."
      />
      {saved.isError ? (
        <ErrorBox error={saved.error} />
      ) : setup.data && !setup.data.cloudflare_api.token_set ? (
        <Notice>
          flaremail adds the proxy's DNS record with its Cloudflare API token, and this deployment has none. Add a DNS-only A record for the
          server by hand, and start the proxy as the README's Mail apps section shows.
        </Notice>
      ) : !draft ? (
        <Loading />
      ) : (
        <>
          {saved.data?.hostname && <ProxyUpdate />}
          <Card className="p-5 sm:p-6">
            <MailServerSetup draft={draft} onChange={(p) => setDraft({ ...draft, ...p })} />
          </Card>
        </>
      )}
    </>
  );
}
