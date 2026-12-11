import { createFileRoute } from "@tanstack/react-router";
import { useInfiniteQuery } from "@tanstack/react-query";
import { Truck } from "../../../components/icons";
import type { DeliveryStatus } from "@flaremail/api";
import { outboundQuery } from "../../../lib/queries";
import { listDate, fullDate } from "../../../lib/format";
import { Badge, Button, EmptyState, ErrorBox, Loading, PageHeader, Tip } from "../../../components/ui";

export const Route = createFileRoute("/$mailboxId/_mail/outbound")({
  component: Outbound,
});

const TONES: Record<DeliveryStatus, "neutral" | "ok" | "warn" | "danger"> = {
  sending: "neutral",
  sent: "neutral",
  delivered: "ok",
  deferred: "warn",
  bounced: "danger",
  failed: "danger",
  rejected: "danger",
  complained: "warn",
};

function Outbound() {
  const { mailboxId } = Route.useParams();
  const query = useInfiniteQuery(outboundQuery(mailboxId));
  const items = query.data?.pages.flatMap((p) => p.items) ?? [];
  return (
    <div className="scroll-pane flex-1 bg-surface">
      <div className="mx-auto max-w-4xl p-6">
        <PageHeader
          title="Delivery status"
          description="What happened to the mail this mailbox sent. Cloudflare reports deliveries, bounces and complaints as they come in."
        />
        {query.isPending ? (
          <Loading />
        ) : query.isError ? (
          <ErrorBox error={query.error} onRetry={() => void query.refetch()} />
        ) : items.length === 0 ? (
          <EmptyState icon={<Truck className="size-8" />} title="Nothing sent yet" />
        ) : (
          <div className="divide-y divide-line rounded-lg border border-line">
            {items.map((o) => (
              <div key={o.id} className="px-4 py-3">
                <div className="flex items-baseline gap-3">
                  <span className="flex-1 truncate font-medium">{o.subject || "(no subject)"}</span>
                  <Tip label={fullDate(o.created_at)}>
                    <time className="text-xs text-muted">{listDate(o.created_at)}</time>
                  </Tip>
                </div>
                <ul className="mt-1.5 flex flex-col gap-1">
                  {o.recipients.map((r) => (
                    <li key={r.address} className="flex flex-wrap items-center gap-2 text-[13px]">
                      <Badge tone={TONES[r.status]}>{r.status}</Badge>
                      <span>{r.address}</span>
                      {r.detail && <span className="text-xs text-muted">{r.detail}</span>}
                    </li>
                  ))}
                </ul>
              </div>
            ))}
          </div>
        )}
        {query.hasNextPage && (
          <div className="mt-4 flex justify-center">
            <Button busy={query.isFetchingNextPage} onClick={() => void query.fetchNextPage()}>
              Load more
            </Button>
          </div>
        )}
      </div>
    </div>
  );
}
