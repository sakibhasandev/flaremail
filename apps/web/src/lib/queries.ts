// TanStack Query definitions for every API read the web inbox makes, and the
// keys that live updates and mutations invalidate.

import { infiniteQueryOptions, queryOptions, useQueryClient } from "@tanstack/react-query";
import type {
  Address,
  ApiKey,
  AppPassword,
  CloudflareZone,
  DeploymentDefaults,
  Domain,
  Folder,
  ImportJob,
  Mailbox,
  MailboxDetail,
  Me,
  MessageDetail,
  MessageSummary,
  OnboardingStatus,
  OutboundMessage,
  Page,
  ProxySettings,
  ProxyUpdateStatus,
  SenderRule,
  SetupStatus,
  User,
  Webhook,
} from "@flaremail/api";
import { CATEGORIES, type Category } from "@flaremail/api";
import { api } from "./api";
import { STARRED } from "./format";
import { setDeploymentDefaults } from "./display";

export const keys = {
  me: ["me"] as const,
  mailbox: (mb: string) => ["mailbox", mb] as const,
  folders: (mb: string) => ["mailbox", mb, "folders"] as const,
  messages: (mb: string) => ["mailbox", mb, "messages"] as const,
  message: (mb: string, id: string) => ["mailbox", mb, "message", id] as const,
  admin: ["admin"] as const,
  credentials: ["credentials"] as const,
};

/** Refetches what a change to mailboxes, addresses or people touches: the admin lists, and the signed-in person's own mailboxes. */
export function useRefreshAdmin(): () => void {
  const qc = useQueryClient();
  return () => {
    void qc.invalidateQueries({ queryKey: keys.admin });
    void qc.invalidateQueries({ queryKey: keys.me });
  };
}

const mbPath = (mb: string) => `/v1/mailboxes/${encodeURIComponent(mb)}`;

export const meQuery = queryOptions({
  queryKey: keys.me,
  queryFn: async () => {
    const me = await api<Me>("/v1/me");
    setDeploymentDefaults(me.defaults);
    return me;
  },
  staleTime: 60_000,
});

export const foldersQuery = (mb: string) =>
  queryOptions({
    queryKey: keys.folders(mb),
    queryFn: async () => (await api<Page<Folder>>(`${mbPath(mb)}/folders`)).items,
  });

export interface ListParams {
  folder: string;
  q?: string;
  /** Only unread, read, starred or unstarred messages. */
  is?: "unread" | "read" | "starred" | "unstarred";
  /** Comma-separated categories; `primary` is mail in none. */
  category?: string;
  /** One row per conversation. */
  group?: "thread";
}

export const messagesQuery = (mb: string, params: ListParams) =>
  infiniteQueryOptions({
    queryKey: [...keys.messages(mb), params] as const,
    queryFn: ({ pageParam, signal }) =>
      api<Page<MessageSummary>>(`${mbPath(mb)}/messages`, {
        query: params.q
          ? { q: params.q, folder: params.folder === "all" ? undefined : params.folder, cursor: pageParam, limit: 50 }
          : { folder: params.folder, group: params.group, is: params.is, category: params.category, cursor: pageParam, limit: 50 },
        signal,
      }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.next_cursor ?? undefined,
  });

/**
 * What a folder page lists: search results, Starred, one inbox tab, or a folder.
 * `tabs` are the inbox tabs shown; Primary holds the categories without one.
 */
export function listParams(folder: Folder, opts: { q?: string; category?: Category; tabs: Category[] }): ListParams {
  if (opts.q) return { folder: "all", q: opts.q };
  if (folder.id === STARRED.id) return { folder: "all", group: "thread", is: "starred" };
  // Each draft opens on its own.
  if (folder.role === "drafts") return { folder: String(folder.id) };
  if (folder.role !== "inbox") return { folder: String(folder.id), group: "thread" };
  const category =
    opts.category ?? (opts.tabs.length > 0 ? ["primary", ...CATEGORIES.filter((c) => !opts.tabs.includes(c))].join(",") : undefined);
  return { folder: String(folder.id), group: "thread", category };
}

/** The newest few unread messages of an inbox tab, for the line under its name. Kept as a bare list. */
export const tabPreviewQuery = (mb: string, folder: string, category: string) =>
  queryOptions({
    queryKey: [...keys.messages(mb), "tab-preview", folder, category] as const,
    queryFn: async () =>
      (await api<Page<MessageSummary>>(`${mbPath(mb)}/messages`, { query: { folder, category, is: "unread", limit: 3 } })).items,
  });

export const messageQuery = (mb: string, id: string) =>
  queryOptions({
    queryKey: keys.message(mb, id),
    queryFn: () => api<MessageDetail>(`${mbPath(mb)}/messages/${encodeURIComponent(id)}`),
    staleTime: 30_000,
  });

export const threadQuery = (mb: string, threadId: string) =>
  queryOptions({
    queryKey: [...keys.messages(mb), "thread", threadId] as const,
    queryFn: async () => (await api<Page<MessageSummary>>(`${mbPath(mb)}/messages`, { query: { thread: threadId } })).items,
  });

export const mailboxDetailQuery = (mb: string) =>
  queryOptions({
    queryKey: [...keys.mailbox(mb), "detail"] as const,
    queryFn: () => api<MailboxDetail>(mbPath(mb)),
  });

export const sendersQuery = (mb: string) =>
  queryOptions({
    queryKey: [...keys.mailbox(mb), "senders"] as const,
    queryFn: async () => (await api<Page<SenderRule>>(`${mbPath(mb)}/senders`)).items,
  });

export const outboundQuery = (mb: string) =>
  infiniteQueryOptions({
    queryKey: [...keys.mailbox(mb), "outbound"] as const,
    queryFn: ({ pageParam }) =>
      api<Page<OutboundMessage>>(`${mbPath(mb)}/outbound`, { query: { cursor: pageParam, limit: 50 } }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.next_cursor ?? undefined,
  });

/** Imports into a mailbox; polled while one is running or waiting. */
export const importsQuery = (mb: string) =>
  queryOptions({
    queryKey: [...keys.mailbox(mb), "imports"] as const,
    queryFn: async () => (await api<Page<ImportJob>>(`${mbPath(mb)}/imports`)).items,
    refetchInterval: (q) =>
      q.state.data?.some((j) => j.status === "running" || j.status === "waiting") ? 3000 : false,
  });

export const appPasswordsQuery = queryOptions({
  queryKey: [...keys.credentials, "app-passwords"] as const,
  queryFn: async () => (await api<Page<AppPassword>>("/v1/app-passwords")).items,
});

export const apiKeysQuery = queryOptions({
  queryKey: [...keys.credentials, "api-keys"] as const,
  queryFn: async () => (await api<Page<ApiKey>>("/v1/api-keys")).items,
});

export const webhooksQuery = queryOptions({
  queryKey: [...keys.credentials, "webhooks"] as const,
  queryFn: async () => (await api<Page<Webhook>>("/v1/webhooks")).items,
});

export const domainsQuery = queryOptions({
  queryKey: [...keys.admin, "domains"] as const,
  queryFn: async () => (await api<Page<Domain>>("/v1/domains")).items,
});

export const adminMailboxesQuery = queryOptions({
  queryKey: [...keys.admin, "mailboxes"] as const,
  queryFn: async () => (await api<Page<Mailbox>>("/v1/mailboxes", { query: { scope: "admin" } })).items,
});

export const addressesQuery = (filter: { mailbox?: string; domain?: string } = {}) =>
  queryOptions({
    queryKey: [...keys.admin, "addresses", filter] as const,
    queryFn: async () => (await api<Page<Address>>("/v1/addresses", { query: { ...filter } })).items,
  });

export const usersQuery = queryOptions({
  queryKey: [...keys.admin, "users"] as const,
  queryFn: async () => (await api<Page<User>>("/v1/users")).items,
});

export const setupQuery = queryOptions({
  queryKey: [...keys.admin, "setup"] as const,
  queryFn: () => api<SetupStatus>("/v1/setup"),
});

export const defaultsQuery = queryOptions({
  queryKey: [...keys.admin, "defaults"] as const,
  queryFn: () => api<DeploymentDefaults>("/v1/defaults"),
});

export const proxyQuery = queryOptions({
  queryKey: [...keys.admin, "proxy"] as const,
  queryFn: () => api<ProxySettings>("/v1/proxy"),
});

/** Which version of the proxy runs. Asking reads it from the proxy's server, on port 80. */
export const proxyUpdateQuery = queryOptions({
  queryKey: [...keys.admin, "proxy", "update"] as const,
  queryFn: () => api<ProxyUpdateStatus>("/v1/proxy/update"),
});

export const onboardingQuery = queryOptions({
  queryKey: ["onboarding"] as const,
  queryFn: () => api<OnboardingStatus>("/v1/onboarding"),
  staleTime: Infinity,
});

export const zonesQuery = queryOptions({
  queryKey: [...keys.admin, "zones"] as const,
  queryFn: async () => (await api<Page<CloudflareZone>>("/v1/cloudflare/zones")).items,
  retry: false,
});

export { mbPath };
