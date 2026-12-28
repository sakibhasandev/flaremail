// The inbox's cache, kept in this browser between visits as Gmail keeps mail: a reload shows the
// folders and lists at once from it, and the server's answers replace them as they arrive.
//
// Only what opening the inbox needs is kept: who is signed in, each mailbox's folders, the first
// page of each list, and the messages opened last. Never credentials, admin lists or searches.
//
// Each person's copy is kept under the tag the Worker names them by in the page it serves
// (personTag in packages/core/src/lib/person.ts). Opening the inbox as someone else deletes the
// other copies without showing them. Signing out deletes it, and so does turning it off in Settings.
//
// The page's tag says who it was served to, not who is signed in now: in a tab left open, the
// sign-in can become someone else's. `GET /v1/me` names the person it answers for with the same
// tag, and when the two differ the copy is deleted and the page loaded again (`leaveIfSomeoneElse`),
// so one person's mail is never saved under another's tag.

import type { DehydratedState, QueryClient, QueryKey } from "@tanstack/react-query";
import { persistQueryClientRestore, persistQueryClientSave, type PersistedClient, type Persister } from "@tanstack/query-persist-client-core";
import type { Me } from "@flaremail/api";
import { version } from "../../../../package.json";
import { ApiError } from "./api";
import { forgetPerson, keepFor, keepMailPreference } from "./prefs";

type DehydratedQuery = DehydratedState["queries"][number];

/** A copy saved by another release may not have the shape this one reads: it is dropped. */
const BUSTER = version;
/** A copy not saved for this long is dropped rather than shown. */
const MAX_AGE = 7 * 24 * 60 * 60_000;
/** Saving waits this long after a change, so a burst of changes is saved once. */
const SAVE_AFTER_MS = 1000;
/** How long the page waits for the copy before it starts without it. */
const RESTORE_WAIT_MS = 1500;
/** How many opened messages, and conversations, are kept: the last ones fetched. */
export const KEPT_MESSAGES = 25;

const DB_NAME = "flaremail";
const STORE = "cache";

/** What a query holds, by its key (lib/queries.ts), when the copy keeps it; null when it does not. */
type Kind = "me" | "folders" | "ai" | "list" | "tab-preview" | "thread" | "message";

export function kindOf(key: QueryKey): Kind | null {
  if (key.length === 1 && key[0] === "me") return "me";
  if (key[0] !== "mailbox" || typeof key[1] !== "string") return null;
  const part = key[2];
  const sub = key[3];
  if (key.length === 3 && part === "folders") return "folders";
  // Whether search by meaning is on, which a folder's page waits for.
  if (key.length === 3 && part === "ai") return "ai";
  if (key.length === 4 && part === "message") return "message";
  if (part !== "messages") return null;
  if (sub === "tab-preview") return "tab-preview";
  if (key.length === 5 && sub === "thread") return "thread";
  // A list, but not search results.
  if (key.length === 4 && typeof sub === "object" && sub !== null && !(sub as { q?: string }).q) return "list";
  return null;
}

/** The hashes of the `kind` queries fetched last. */
function newest(queries: DehydratedQuery[], kind: Kind): Set<string> {
  return new Set(
    queries
      .filter((q) => kindOf(q.queryKey) === kind)
      .sort((a, b) => b.state.dataUpdatedAt - a.state.dataUpdatedAt)
      .slice(0, KEPT_MESSAGES)
      .map((q) => q.queryHash),
  );
}

/** A list's first page only: more load again as the list is scrolled. */
function firstPage(data: unknown): unknown {
  const pages = data as { pages?: unknown[]; pageParams?: unknown[] };
  if (!Array.isArray(pages.pages) || !Array.isArray(pages.pageParams)) return data;
  return { pages: pages.pages.slice(0, 1), pageParams: pages.pageParams.slice(0, 1) };
}

/**
 * What of the cache is kept: the queries `kindOf` names, of mailboxes the person still has, with
 * each list cut to its first page and only the messages fetched last. A query keeps its data and
 * when it was fetched, not a failed fetch's error, which the browser could not store.
 */
export function prune(state: DehydratedState): DehydratedState {
  const me = state.queries.find((q) => kindOf(q.queryKey) === "me")?.state.data as Me | undefined;
  const mailboxes = me ? new Set(me.mailboxes.map((m) => m.id)) : null;
  const messages = newest(state.queries, "message");
  const threads = newest(state.queries, "thread");
  const queries = state.queries.flatMap((q): DehydratedQuery[] => {
    const kind = kindOf(q.queryKey);
    if (kind === null || q.state.status !== "success") return [];
    if (kind !== "me" && mailboxes && !mailboxes.has(q.queryKey[1] as string)) return [];
    if ((kind === "message" && !messages.has(q.queryHash)) || (kind === "thread" && !threads.has(q.queryHash))) return [];
    const data = kind === "list" ? firstPage(q.state.data) : q.state.data;
    return [
      {
        queryKey: q.queryKey,
        queryHash: q.queryHash,
        ...(q.queryType && { queryType: q.queryType }),
        dehydratedAt: q.dehydratedAt,
        state: { ...q.state, data, error: null, fetchFailureCount: 0, fetchFailureReason: null, fetchStatus: "idle" },
      },
    ];
  });
  return { mutations: [], queries };
}

// ---------------------------------------------------------------- IndexedDB

let database: Promise<IDBDatabase> | undefined;

function openDatabase(): Promise<IDBDatabase> {
  database ??= new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("Could not open the cache."));
  }).catch((err: unknown) => {
    database = undefined;
    throw err;
  });
  return database;
}

/** Runs one request on the store, resolving once its transaction has finished. */
async function inStore<T>(mode: IDBTransactionMode, request: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await openDatabase();
  return new Promise<T>((resolve, reject) => {
    const tx = db.transaction(STORE, mode);
    const req = request(tx.objectStore(STORE));
    tx.oncomplete = () => resolve(req.result);
    tx.onerror = tx.onabort = () => reject(tx.error ?? req.error ?? new Error("The cache could not be read or written."));
  });
}

/** The copy kept under `key`, with what is saved pruned first. */
function storePersister(key: string): Persister {
  return {
    persistClient: async (client) => {
      await inStore("readwrite", (s) => s.put({ ...client, clientState: prune(client.clientState) }, key));
    },
    restoreClient: () => inStore("readonly", (s) => s.get(key) as IDBRequest<PersistedClient | undefined>),
    removeClient: async () => {
      await inStore("readwrite", (s) => s.delete(key));
    },
  };
}

/** Deletes every copy but `key`'s: other people's, who signed in here before. */
async function deleteOthers(key: string): Promise<void> {
  const keys = await inStore("readonly", (s) => s.getAllKeys());
  await Promise.all(keys.filter((k) => k !== key).map((k) => inStore("readwrite", (s) => s.delete(k))));
}

/** Waits for `work`, but no longer than `ms`. */
const atMost = (work: Promise<unknown>, ms: number) => Promise.race([work, new Promise((resolve) => setTimeout(resolve, ms))]);

// ---------------------------------------------------------------- keeping the copy

/** The tag the Worker wrote in the page for the person it served it to, or null: the dev server's page has none. */
function pageTag(): string | null {
  if (typeof document === "undefined") return null;
  return document.querySelector<HTMLMetaElement>('meta[name="flaremail-person"]')?.content || null;
}

/** The tag the copy is kept under: the page's, or on the dev server one of its own. */
function personTag(): string | null {
  return pageTag() ?? (import.meta.env.DEV ? "dev" : null);
}

/** Stops saving, while saving goes on. */
let stopSaving: (() => void) | null = null;

/** Saves the cache, a moment after it changes and at once when the page is hidden or left. */
function startSaving(queryClient: QueryClient, persister: Persister) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const save = () => {
    timer = undefined;
    void persistQueryClientSave({
      queryClient,
      persister,
      buster: BUSTER,
      dehydrateOptions: {
        shouldDehydrateQuery: (q) => q.state.status === "success" && kindOf(q.queryKey) !== null,
        shouldDehydrateMutation: () => false,
      },
    }).catch(() => {
      // A full or unavailable store: the inbox works without the copy.
    });
  };
  const unsubscribe = queryClient.getQueryCache().subscribe((event) => {
    if ((event.type === "added" || event.type === "removed" || event.type === "updated") && timer === undefined) {
      timer = setTimeout(save, SAVE_AFTER_MS);
    }
  });
  const flush = () => {
    if (timer === undefined) return;
    clearTimeout(timer);
    save();
  };
  const onHidden = () => document.visibilityState === "hidden" && flush();
  document.addEventListener("visibilitychange", onHidden);
  window.addEventListener("pagehide", flush);
  stopSaving = () => {
    unsubscribe();
    clearTimeout(timer);
    document.removeEventListener("visibilitychange", onHidden);
    window.removeEventListener("pagehide", flush);
  };
}

/**
 * Fills the cache from this browser's copy, then keeps the copy as the cache changes. Run before
 * the first render, so the first page shows what was kept rather than waiting on the server.
 * Without IndexedDB, or with the copy turned off, the inbox starts as it would without one.
 */
export async function openMailCache(queryClient: QueryClient): Promise<void> {
  if (stopSaving || someoneElse) return;
  const tag = personTag();
  if (!tag) return;
  // What the browser keeps about a person outside the copy goes when the person changes too.
  keepFor(tag);
  if (typeof indexedDB === "undefined") return;
  if (!keepMailPreference.on()) {
    await atMost(forgetMail(), RESTORE_WAIT_MS);
    return;
  }
  const key = `person:${tag}`;
  const persister = storePersister(key);
  const restore = Promise.all([
    deleteOthers(key),
    persistQueryClientRestore({ queryClient, persister, maxAge: MAX_AGE, buster: BUSTER }),
  ]).catch(() => {
    // An unreadable copy is deleted by the restore; the inbox loads from the server.
  });
  await atMost(restore, RESTORE_WAIT_MS);
  // A copy that names someone else, however it came to be under this tag, is not shown.
  if (isSomeoneElse(queryClient.getQueryData<Me>(["me"]), pageTag())) {
    queryClient.clear();
    await atMost(forgetMail(), RESTORE_WAIT_MS);
  }
  startSaving(queryClient, persister);
}

/** Whether the server's answer names a person other than `tag`'s. One without a name, as from an API key, says nothing. */
export function isSomeoneElse(me: Pick<Me, "person"> | undefined, tag: string | null): boolean {
  return Boolean(tag && me?.person && me.person !== tag);
}

const RELOADED_AT = "flaremail:reloaded-for-person";
/** A second mismatch this soon after loading the page again is not a new sign-in; loading it again would loop. */
const RELOAD_GAP_MS = 30_000;
/** Set once the person signed in was found not to be the page's: nothing is saved on this page again. */
let someoneElse: "reloading" | "staying" | null = null;

/**
 * Called with each answer to `GET /v1/me`. When it is for someone other than the person the page
 * was served to (they signed in as someone else in another tab, or on a shared computer), this
 * stops saving, deletes what the browser kept, and loads the page again, which the Worker then
 * serves to the person signed in now. Returns whether the page is being loaded again, in which
 * case the answer is not for showing.
 *
 * The page is loaded again only once: should the new page still not match, saving stays off
 * and the inbox goes on without its copy rather than load again and again.
 */
export function leaveIfSomeoneElse(me: Pick<Me, "person">): boolean {
  if (!isSomeoneElse(me, pageTag())) return false;
  if (someoneElse) return someoneElse === "reloading";
  someoneElse = "staying";
  try {
    if (Date.now() - Number(sessionStorage.getItem(RELOADED_AT) ?? 0) >= RELOAD_GAP_MS) {
      sessionStorage.setItem(RELOADED_AT, String(Date.now()));
      someoneElse = "reloading";
    }
  } catch {
    // Without session storage there is no telling a loop from a new sign-in: the page stays.
  }
  forgetPerson();
  const forgotten = atMost(forgetMail(), RESTORE_WAIT_MS);
  if (someoneElse === "reloading") void forgotten.finally(() => window.location.reload());
  return someoneElse === "reloading";
}

/** Stops keeping a copy, and deletes every copy in this browser. */
export async function forgetMail(): Promise<void> {
  stopSaving?.();
  stopSaving = null;
  if (typeof indexedDB === "undefined") return;
  try {
    await inStore("readwrite", (s) => s.clear());
  } catch {
    // Nothing was kept, or the store cannot be opened.
  }
}

/**
 * A Sign out link's click: deletes this browser's copy and what else it keeps about the person
 * (lib/prefs.ts), then signs out through Access, so nothing of theirs is left behind.
 */
export function signOut(event: { preventDefault: () => void; currentTarget: { href: string } }) {
  event.preventDefault();
  const href = event.currentTarget.href;
  forgetPerson();
  void atMost(forgetMail(), RESTORE_WAIT_MS).finally(() => window.location.assign(href));
}

/**
 * The server no longer knows the person the copy showed (their sign-in ended, or they were removed):
 * deletes the copy and loads the page again, which then shows why. A failure with nothing shown
 * from the copy is left to the page.
 */
export function onQueryError(error: unknown, query: { queryKey: QueryKey; state: { data: unknown } }) {
  const refused = error instanceof ApiError && (error.status === 401 || error.status === 403);
  if (!refused || kindOf(query.queryKey) !== "me" || query.state.data === undefined) return;
  void atMost(forgetMail(), RESTORE_WAIT_MS).finally(() => window.location.reload());
}
