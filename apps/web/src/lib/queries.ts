// TanStack Query definitions for every API read the web inbox makes, and the
// keys that live updates and mutations invalidate.

import { infiniteQueryOptions, queryOptions, useQuery, useQueryClient } from "@tanstack/react-query";
import type {
  Address,
  ApiKey,
  AppPassword,
  AssistantConversation,
  AssistantConversationDetail,
  CloudflareZone,
  ConnectedAgent,
  Contact,
  DeploymentDefaults,
  Domain,
  FilterConditions,
  FilterMatches,
  FilterRule,
  Folder,
  ImportJob,
  InstallCountStatus,
  Mailbox,
  MailboxAiSettings,
  SearchIndexStatus,
  SearchSort,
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
  SuggestedReplies,
  ThreadSummary,
  UpdateStatus,
  User,
  Webhook,
} from "@flaremail/api";
import { CATEGORIES, MAX_CONTACTS, type Category } from "@flaremail/api";
import { api, ApiError } from "./api";
import { STARRED } from "./format";
import { setDeploymentDefaults, type InboxType } from "./display";
import { leaveIfSomeoneElse } from "./persist";

export const keys = {
  me: ["me"] as const,
  mailbox: (mb: string) => ["mailbox", mb] as const,
  folders: (mb: string) => ["mailbox", mb, "folders"] as const,
  messages: (mb: string) => ["mailbox", mb, "messages"] as const,
  message: (mb: string, id: string) => ["mailbox", mb, "message", id] as const,
  /** Apart from the mailbox's keys, which every change to its mail refetches. */
  contacts: (mb: string) => ["contacts", mb] as const,
  /** Ask your inbox's conversations, apart from the mailbox's keys, as mail changing does not change them. */
  assistant: (mb: string) => ["assistant", mb] as const,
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
    // Someone else signed in since this page was served: it loads again, and their answer is not shown in the meantime.
    if (leaveIfSomeoneElse(me)) throw new Error("Someone else signed in. Loading the inbox again.");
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
  /** With `q`: `relevance` lists the best matches first, by meaning too when search by meaning is on. */
  sort?: "relevance";
  /** Only unread, read, starred or unstarred messages. */
  is?: "unread" | "read" | "starred" | "unstarred";
  /** Comma-separated categories; `primary` is mail in none. */
  category?: string;
  /** One row per conversation. */
  group?: "thread";
}

/** The IANA time zone this browser is in, such as `Asia/Dhaka`. */
function browserTimeZone(): string | undefined {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || undefined;
  } catch {
    return undefined;
  }
}

export const messagesQuery = (mb: string, params: ListParams) =>
  infiniteQueryOptions({
    queryKey: [...keys.messages(mb), params] as const,
    queryFn: ({ pageParam, signal }) =>
      api<Page<MessageSummary>>(`${mbPath(mb)}/messages`, {
        query: params.q
          ? // `after:` and `before:` name days on this browser's calendar.
            {
              q: params.q,
              folder: params.folder === "all" ? undefined : params.folder,
              tz: browserTimeZone(),
              sort: params.sort,
              cursor: pageParam,
              limit: 50,
            }
          : { folder: params.folder, group: params.group, is: params.is, category: params.category, cursor: pageParam, limit: 50 },
        signal,
      }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.next_cursor ?? undefined,
    // Lists are kept a day, as the router's QueryClient keeps every query; searches go sooner.
    ...(params.q && { gcTime: 5 * 60_000 }),
  });

/**
 * What a folder page lists: search results, Starred, one inbox tab, or a folder.
 * `tabs` are the inbox tabs shown; Primary holds the categories without one.
 */
function listParams(folder: Folder, opts: { q?: string; sort?: SearchSort; category?: Category; tabs: Category[] }): ListParams {
  if (opts.q) return opts.sort === "relevance" ? { folder: "all", q: opts.q, sort: "relevance" } : { folder: "all", q: opts.q };
  if (folder.id === STARRED.id) return { folder: "all", group: "thread", is: "starred" };
  // Each draft opens on its own.
  if (folder.role === "drafts") return { folder: String(folder.id) };
  if (folder.role !== "inbox") return { folder: String(folder.id), group: "thread" };
  const category =
    opts.category ?? (opts.tabs.length > 0 ? ["primary", ...CATEGORIES.filter((c) => !opts.tabs.includes(c))].join(",") : undefined);
  return { folder: String(folder.id), group: "thread", category };
}

/**
 * The lists a folder page shows, in order: `listParams`'s one, or for an Unread first or
 * Starred first inbox, its two sections. The reader's Next and Previous follow the same.
 * `tabs` are the inbox tabs chosen, which show only with the default inbox type.
 */
export function viewLists(folder: Folder, opts: { q?: string; sort?: SearchSort; category?: Category; type: InboxType; tabs: Category[] }): ListParams[] {
  const list = listParams(folder, { q: opts.q, sort: opts.sort, category: opts.category, tabs: opts.type === "default" ? opts.tabs : [] });
  if (folder.role !== "inbox" || opts.q || opts.category || opts.type === "default") return [list];
  const [first, rest] = opts.type === "starred" ? (["starred", "unstarred"] as const) : (["unread", "read"] as const);
  return [
    { ...list, is: first },
    { ...list, is: rest },
  ];
}

/** Where the open message was in the reader's lists when it was opened: which list, and before which message. */
export interface PagerPin {
  item: MessageSummary;
  list: 0 | 1;
  index: number;
  /** The message after it then, if any. */
  before?: string;
}

/** Where a message is in `lists`, for keeping it there with `keepInPlace`. */
export function pinAt(lists: [MessageSummary[], MessageSummary[]], id: string): PagerPin | undefined {
  for (const list of [0, 1] as const) {
    const index = lists[list].findIndex((m) => m.id === id);
    if (index >= 0) return { item: lists[list][index]!, list, index, before: lists[list][index + 1]?.id };
  }
  return undefined;
}

/**
 * The reader's lists with the open message kept where it was when it was opened. Opening
 * an unread message in an Unread first inbox marks it read, which moves it to the other
 * section; Next and Previous still go on from where it was, to the rest of the unread mail.
 */
export function keepInPlace(lists: [MessageSummary[], MessageSummary[]], pin: PagerPin | undefined): [MessageSummary[], MessageSummary[]] {
  if (!pin) return lists;
  const id = pin.item.id;
  const own = lists[pin.list];
  if (own.some((m) => m.id === id)) return lists;
  const other = lists[1 - pin.list]!;
  const item = other.find((m) => m.id === id) ?? pin.item;
  const after = pin.before === undefined ? -1 : own.findIndex((m) => m.id === pin.before);
  const at = after >= 0 ? after : Math.min(pin.index, own.length);
  const placed = [...own.slice(0, at), item, ...own.slice(at)];
  const rest = other.filter((m) => m.id !== id);
  return pin.list === 0 ? [placed, rest] : [rest, placed];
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
    // A message holds its whole body: one not opened for a while is let go.
    gcTime: 30 * 60_000,
  });

/** A conversation's messages, wherever they are. */
export const fetchThread = async (mb: string, threadId: string) =>
  (await api<Page<MessageSummary>>(`${mbPath(mb)}/messages`, { query: { thread: threadId } })).items;

export const threadQuery = (mb: string, threadId: string) =>
  queryOptions({
    queryKey: [...keys.messages(mb), "thread", threadId] as const,
    queryFn: () => fetchThread(mb, threadId),
  });

/** The browser's time zone, which dates are shown to the writing model in. */
const timeZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;

/**
 * A conversation's summary, if one was made since it last changed; null otherwise. Reading it
 * never calls the model. It sits under the mailbox's key, so a change to the mailbox reads it again.
 */
export const threadSummaryQuery = (mb: string, threadId: string) =>
  queryOptions({
    queryKey: [...keys.mailbox(mb), "summary", threadId] as const,
    queryFn: async () => {
      try {
        return await api<ThreadSummary>(`${mbPath(mb)}/threads/${encodeURIComponent(threadId)}/summary`);
      } catch (err) {
        if (err instanceof ApiError && err.status === 404) return null;
        throw err;
      }
    },
    retry: false,
  });

/** Summarizes a conversation, or returns the summary made since it last changed. */
export const summarizeThread = (mb: string, threadId: string) =>
  api<ThreadSummary>(`${mbPath(mb)}/threads/${encodeURIComponent(threadId)}/summary`, { method: "POST", query: { tz: timeZone() } });

/**
 * Short replies to a message. The server makes them once and keeps them with the message,
 * so they never go stale; the key is outside the mailbox's, which live updates read again.
 */
export const suggestedRepliesQuery = (mb: string, id: string) =>
  queryOptions({
    queryKey: ["ai", mb, "replies", id] as const,
    queryFn: () => api<SuggestedReplies>(`${mbPath(mb)}/messages/${encodeURIComponent(id)}/replies`, { method: "POST", query: { tz: timeZone() } }),
    staleTime: Infinity,
    gcTime: 30 * 60_000,
    retry: false,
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

export const filtersQuery = (mb: string) =>
  queryOptions({
    queryKey: [...keys.mailbox(mb), "filters"] as const,
    queryFn: async () => (await api<Page<FilterRule>>(`${mbPath(mb)}/filters`)).items,
  });

/** How many messages in the Inbox and Archive a filter's conditions match, while it is being written. */
export const filterMatchesQuery = (mb: string, conditions: FilterConditions | null) =>
  queryOptions({
    queryKey: [...keys.mailbox(mb), "filter-matches", conditions] as const,
    queryFn: async ({ signal }) =>
      (await api<FilterMatches>(`${mbPath(mb)}/filters/matches`, { method: "POST", body: { conditions }, signal })).count,
    gcTime: 60_000,
    retry: false,
  });

/** The best recipients to suggest, read once when compose opens and filtered as one types. */
export const contactsQuery = (mb: string) =>
  queryOptions({
    queryKey: keys.contacts(mb),
    queryFn: async () => (await api<Page<Contact>>(`${mbPath(mb)}/contacts`, { query: { limit: MAX_CONTACTS } })).items,
    staleTime: 5 * 60_000,
  });

/** Recipients matching what was typed, for a mailbox with more contacts than `contactsQuery` reads. */
export const contactSearchQuery = (mb: string, q: string, limit: number) =>
  queryOptions({
    queryKey: [...keys.contacts(mb), q, limit] as const,
    queryFn: async ({ signal }) => (await api<Page<Contact>>(`${mbPath(mb)}/contacts`, { query: { q, limit }, signal })).items,
    staleTime: 5 * 60_000,
  });

export const aiSettingsQuery = (mb: string) =>
  queryOptions({
    queryKey: [...keys.mailbox(mb), "ai"] as const,
    queryFn: () => api<MailboxAiSettings>(`${mbPath(mb)}/ai`),
  });

/**
 * How a search's results are ordered: with search by meaning on, the best matches first, as in
 * Gmail, unless the person chose newest first (`chosen`). Without it, newest first as always.
 */
export function useSearchSort(mb: string, chosen: SearchSort | undefined): SearchSort {
  const ai = useQuery(aiSettingsQuery(mb));
  return ai.data?.semantic_search && chosen !== "newest" ? "relevance" : "newest";
}

/** The person's conversations with Ask your inbox, the most recent first. */
export const assistantConversationsQuery = (mb: string) =>
  queryOptions({
    queryKey: [...keys.assistant(mb), "list"],
    queryFn: async () => (await api<Page<AssistantConversation>>(`${mbPath(mb)}/assistant/conversations`)).items,
  });

/** One of the person's conversations with Ask your inbox, with its questions and answers. */
export const assistantConversationQuery = (mb: string, id: string) =>
  queryOptions({
    queryKey: [...keys.assistant(mb), "conversation", id],
    queryFn: () => api<AssistantConversationDetail>(`${mbPath(mb)}/assistant/conversations/${encodeURIComponent(id)}`),
    staleTime: 0,
  });

/** How far search by meaning has got through a mailbox's mail. */
export const searchIndexQuery = (mb: string) =>
  queryOptions({
    queryKey: [...keys.mailbox(mb), "ai", "search-index"] as const,
    queryFn: () => api<SearchIndexStatus>(`${mbPath(mb)}/ai/search-index`),
    // While mail is being added, the count moves.
    refetchInterval: (query) => (query.state.data?.state === "indexing" ? 5000 : false),
  });

/** The AI agents connected to a mailbox. Under the credentials, which every change to an agent key refetches. */
export const connectedAgentsQuery = (mb: string) =>
  queryOptions({
    queryKey: [...keys.credentials, "agents", mb] as const,
    queryFn: async () => (await api<Page<ConnectedAgent>>(`${mbPath(mb)}/agents`)).items,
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

export const updatesQuery = queryOptions({
  queryKey: [...keys.admin, "updates"] as const,
  queryFn: () => api<UpdateStatus>("/v1/updates"),
  // The deployment checks once a day; an open tab need not ask more often than hourly.
  staleTime: 60 * 60_000,
});

/** Whether this deployment is counted in flaremail's install count, and what it sends. */
export const installCountQuery = queryOptions({
  queryKey: [...keys.admin, "install-count"] as const,
  queryFn: () => api<InstallCountStatus>("/v1/install-count"),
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
