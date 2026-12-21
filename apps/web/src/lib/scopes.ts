// The scopes a person may give an API key or webhook: their mailboxes, the
// domains they administer, and the whole deployment for owners.

import { useQuery, useSuspenseQuery } from "@tanstack/react-query";
import type { Domain, Me, ScopeType } from "@flaremail/api";
import { domainsQuery, meQuery } from "./queries";

interface ScopeOption {
  value: string;
  label: string;
  scope_type: ScopeType;
  scope_id: string | null;
}

/** The scopes `me` may give: each of their mailboxes, each of `domains` they administer, and the whole deployment for an owner. */
export function scopeOptions(me: Pick<Me, "mailboxes" | "admin_domain_ids" | "is_owner">, domains: Pick<Domain, "id" | "name">[] | undefined): ScopeOption[] {
  const options: ScopeOption[] = [];
  for (const m of me.mailboxes) {
    options.push({ value: `mailbox:${m.id}`, label: `Mailbox: ${m.display_name} (${m.addresses[0] ?? m.id})`, scope_type: "mailbox", scope_id: m.id });
  }
  for (const d of domains ?? []) {
    if (me.admin_domain_ids.includes(d.id)) {
      options.push({ value: `domain:${d.id}`, label: `Domain: ${d.name}`, scope_type: "domain", scope_id: d.id });
    }
  }
  if (me.is_owner) options.push({ value: "deployment", label: "Everything (whole deployment)", scope_type: "deployment", scope_id: null });
  return options;
}

export function useScopeOptions(): ScopeOption[] {
  const { data: me } = useSuspenseQuery(meQuery);
  const domains = useQuery({ ...domainsQuery, enabled: me.admin_domain_ids.length > 0 });
  return scopeOptions(me, domains.data);
}

export function scopeLabel(options: ScopeOption[], scopeType: ScopeType, scopeId: string | null): string {
  if (scopeType === "deployment") return "Whole deployment";
  return options.find((o) => o.scope_type === scopeType && o.scope_id === scopeId)?.label ?? `${scopeType} ${scopeId}`;
}
