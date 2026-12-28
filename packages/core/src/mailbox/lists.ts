// Lists of messages: a folder's, an inbox tab's or all mail, one row per message or per conversation.

import { and, asc, desc, eq, gt, inArray, lt, notExists, notInArray, or, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import type { Category, ConversationSummary, EmailAddress, MessageSummary, Page } from "@flaremail/api";
import { CONVERSATION_FILTERS, inCategories, MESSAGE_FILTERS, type ListColumns } from "./filters";
import type { Folders } from "./folders";
import { decodeCursor, encodeCursor, MAX_PAGE, pageSize } from "./paging";
import { LIST, SUMMARY, toListSummary, toSummary, type MessageRow } from "./rows";
import { messages } from "./schema";
import type { MailboxStore } from "./store";
import type { FolderRef, ListOptions, MessageFilter } from "./types";

/** Which messages a list holds, for the `messages` table or an alias of it. */
type ListScope = (t: ListColumns) => SQL;

/** Counts a message in its conversation's summary; `listed` is whether it is in the list itself. */
function addToConversation(
  c: ConversationSummary,
  r: Pick<MessageRow, "id" | "seen" | "flagged" | "from_json"> & { listed: number },
): void {
  c.count++;
  if (r.listed) {
    c.ids.unshift(r.id);
    if (!r.seen) c.unread = true;
    if (r.flagged) c.flagged = true;
  }
  const from = r.from_json ? (JSON.parse(r.from_json) as EmailAddress) : null;
  if (!from) return;
  // Each sender once, where they first wrote.
  const address = from.address.toLowerCase();
  const known = c.senders.find((x) => x.address.toLowerCase() === address);
  if (known) known.unread ||= !r.seen;
  else c.senders.push({ name: from.name, address: from.address, unread: !r.seen });
}

/** Lists messages and conversations, newest first. */
export class MessageLists {
  private readonly db: MailboxStore["db"];

  constructor(
    store: MailboxStore,
    private readonly folders: Folders,
  ) {
    this.db = store.db;
  }

  list(opts: ListOptions): Page<MessageSummary> {
    const limit = pageSize(opts.limit);
    if (opts.thread !== undefined) return this.thread(opts.thread, opts.newest === true);
    const cursor = decodeCursor(opts.cursor);
    const scope = this.scope(opts.folder, opts.categories ?? []);

    // The list's own rows are `messages`; the subqueries below read it again under other names.
    const m = messages;
    const filter = opts.is;
    const where: (SQL | undefined)[] = [scope(m), filter && MESSAGE_FILTERS[filter](m)];
    if (opts.group === "thread") where.push(...this.conversationHeads(scope, filter));
    if (cursor) {
      const [time, seq] = [Number(cursor[0]), Number(cursor[1])];
      where.push(or(lt(m.received_at, time), and(eq(m.received_at, time), lt(m.seq, seq))));
    }
    const rows = this.db
      .select(LIST)
      .from(m)
      .where(and(...where))
      .orderBy(desc(m.received_at), desc(m.seq))
      .limit(limit + 1)
      .all();
    const more = rows.length > limit;
    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    const items = page.map(toListSummary);
    if (opts.group === "thread" && items.length) {
      const conversations = this.conversations(
        items.map((m) => m.thread_id),
        scope,
      );
      for (const m of items) m.conversation = conversations.get(m.thread_id);
    }
    return {
      items,
      next_cursor: more && last ? encodeCursor([last.received_at, last.seq]) : null,
    };
  }

  /**
   * A conversation's messages, oldest first, wherever they are. Of one with more than a page
   * holds, the oldest, or with `newest` the newest.
   */
  private thread(threadId: string, newest: boolean): Page<MessageSummary> {
    const rows = this.db
      .select(SUMMARY)
      .from(messages)
      .where(eq(messages.thread_id, threadId))
      .orderBy(...(newest ? [desc(messages.received_at), desc(messages.seq)] : [asc(messages.received_at), asc(messages.seq)]))
      .limit(MAX_PAGE)
      .all();
    if (newest) rows.reverse();
    return { items: rows.map(toSummary), next_cursor: null };
  }

  /** Which messages a list holds: a folder's, or with `all` every folder's but Junk and Trash, in some inbox tabs if given. */
  private scope(folder: FolderRef | "all" | undefined, categories: (Category | "primary")[]): ListScope {
    const folderId = folder === "all" ? null : this.folders.row(folder ?? "inbox").id;
    return (t) =>
      and(
        folderId === null ? notInArray(t.folder_id, this.folders.withRoles(["junk", "trash"])) : eq(t.folder_id, folderId),
        inCategories(t, categories),
      )!;
  }

  /**
   * The conditions that leave one row per conversation in a list grouped by thread: its newest
   * message there, of those that pass `filter`.
   */
  private conversationHeads(scope: ListScope, filter: MessageFilter | undefined): SQL[] {
    const m = messages;
    // A conversation's newest message in the list stands for it.
    const n = alias(messages, "n");
    const newer = this.db
      .select({ one: sql`1` })
      .from(n)
      .where(
        and(
          eq(n.thread_id, m.thread_id),
          scope(n),
          filter && MESSAGE_FILTERS[filter](n),
          or(gt(n.received_at, m.received_at), and(eq(n.received_at, m.received_at), gt(n.seq, m.seq))),
        ),
      );
    if (!filter || CONVERSATION_FILTERS[filter].any) return [notExists(newer)];
    // A read conversation has no unread message in the list, an unstarred one no starred message.
    const o = alias(messages, "o");
    const other = this.db
      .select({ one: sql`1` })
      .from(o)
      .where(and(eq(o.thread_id, m.thread_id), scope(o), CONVERSATION_FILTERS[filter].test(o)));
    return [notExists(newer), notExists(other)];
  }

  /** What a list grouped by thread shows of each conversation. */
  private conversations(threadIds: string[], scope: ListScope): Map<string, ConversationSummary> {
    // One parameter for the whole list, which can be longer than the limit on bound parameters.
    const ids = JSON.stringify([...new Set(threadIds)]);
    const rows = this.db
      .select({
        id: messages.id,
        thread_id: messages.thread_id,
        seen: messages.seen,
        flagged: messages.flagged,
        from_json: messages.from_json,
        listed: sql<number>`CASE WHEN ${scope(messages)} THEN 1 ELSE 0 END`,
        aside: sql<number>`${inArray(messages.folder_id, this.folders.withRoles(["drafts", "junk", "trash"]))}`,
      })
      .from(messages)
      .where(sql`${messages.thread_id} IN (SELECT value FROM json_each(${ids}))`)
      .orderBy(asc(messages.received_at), asc(messages.seq))
      .all();
    const out = new Map<string, ConversationSummary>();
    for (const r of rows) {
      // Drafts, Junk and Trash count only in their own lists.
      if (!r.listed && r.aside) continue;
      let c = out.get(r.thread_id);
      if (!c) {
        c = { count: 0, ids: [], unread: false, flagged: false, senders: [] };
        out.set(r.thread_id, c);
      }
      addToConversation(c, r);
    }
    return out;
  }
}
