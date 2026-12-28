// Search: newest first, or the best matches first, with what search by meaning found.
// search-query.ts reads the query.

import { and, desc, eq, gte, lt, notInArray, sql, type SQL } from "drizzle-orm";
import type { MessageSummary, Page } from "@flaremail/api";
import { inCategories, MESSAGE_FILTERS } from "./filters";
import type { Folders } from "./folders";
import { decodeCursor, encodeCursor, pageSize } from "./paging";
import { LIST, toListSummary } from "./rows";
import { folders, messages } from "./schema";
import { search } from "./search";
import { buildFtsQuery, findSearchFolder, hasWords, isNarrowed, parseSearchQuery, timeRange, type SearchQuery } from "./search-query";
import type { MailboxStore } from "./store";
import type { FolderRef, SearchOptions } from "./types";

/** Ranked search's candidates from the full-text index, the best by its own score. */
const RANKED_CANDIDATES = 200;
/** Reciprocal rank fusion's constant: a result's score from a list is 1 / (60 + its rank there). */
const RRF_K = 60;

/** Runs searches. */
export class Searches {
  private readonly db: MailboxStore["db"];

  constructor(
    store: MailboxStore,
    private readonly folders: Folders,
  ) {
    this.db = store.db;
  }

  run(opts: SearchOptions): Page<MessageSummary> {
    const none = { items: [], next_cursor: null };
    const parsed = parseSearchQuery(opts.q);
    const query = buildFtsQuery(parsed.text);
    // As in Gmail, `in:` and `label:` name one folder each; a message is in only one.
    const folderIds = this.folderIds(opts.folder, parsed.folders);
    if (!folderIds || folderIds.size > 1) return none;
    if (!query && folderIds.size === 0 && !isNarrowed(parsed)) return none;
    const meaning = opts.sort === "relevance" ? (opts.meaning ?? []).filter((id) => typeof id === "string") : [];
    // Words were asked for, but none that the index holds, such as `!!!`: nothing has them.
    // Without this the search would list its whole folder, as one with no words does.
    if (!query && hasWords(parsed.text) && meaning.length === 0) return none;
    const range = timeRange(parsed.times, Date.now(), opts.tz);
    if (range.since !== null && range.until !== null && range.since >= range.until) return none;

    const limit = pageSize(opts.limit);
    const offset = Number(decodeCursor(opts.cursor)?.[0] ?? 0);
    const [folderId] = folderIds;
    const where = this.conditions(parsed, folderId, range);
    if (opts.sort === "relevance" && (query || meaning.length)) return this.ranked(query, where, meaning, limit, offset);
    return this.newest(query, where, limit, offset);
  }

  /**
   * The folders a search is limited to: `folder`, and those its `in:` and `label:` terms
   * name. Null when a term names no folder, so that nothing matches.
   */
  private folderIds(folder: FolderRef | undefined, terms: SearchQuery["folders"]): Set<number> | null {
    const ids = new Set<number>();
    if (folder !== undefined) ids.add(this.folders.row(folder).id);
    if (terms.length === 0) return ids;
    const all = this.db.select({ id: folders.id, name: folders.name, role: folders.role }).from(folders).all();
    for (const term of terms) {
      const found = findSearchFolder(all, term);
      if (!found) return null;
      ids.add(found.id);
    }
    return ids;
  }

  /** The conditions that a search's operators make: its folder, or every folder but Junk and Trash; flags, tabs, attachments and dates. */
  private conditions(parsed: SearchQuery, folderId: number | undefined, range: ReturnType<typeof timeRange>): (SQL | undefined)[] {
    const where: (SQL | undefined)[] = [];
    if (folderId !== undefined) {
      where.push(eq(messages.folder_id, folderId));
    } else if (!parsed.anywhere) {
      // Like Gmail, search leaves out Junk and Trash unless asked.
      where.push(notInArray(messages.folder_id, this.folders.withRoles(["junk", "trash"])));
    }
    for (const filter of parsed.is) where.push(MESSAGE_FILTERS[filter](messages));
    where.push(inCategories(messages, parsed.categories));
    if (parsed.attachment) where.push(eq(messages.has_attachments, 1));
    if (range.since !== null) where.push(gte(messages.received_at, range.since));
    if (range.until !== null) where.push(lt(messages.received_at, range.until));
    return where;
  }

  /** Search results newest first, with the words matched in the full-text index when there are any. */
  private newest(query: string | null, where: (SQL | undefined)[], limit: number, offset: number): Page<MessageSummary> {
    if (query) where.push(sql`${search} MATCH ${query}`);
    let select = this.db.select(LIST).from(messages).$dynamic();
    if (query) select = select.innerJoin(search, eq(search.rowid, messages.seq));
    const rows = select
      .where(and(...where))
      .orderBy(desc(messages.received_at), desc(messages.seq))
      .limit(limit + 1)
      .offset(offset)
      .all();
    const more = rows.length > limit;
    return {
      items: rows.slice(0, limit).map(toListSummary),
      next_cursor: more ? encodeCursor([offset + limit]) : null,
    };
  }

  /**
   * Search results best first: the full-text index's best matches by its own score (BM25,
   * with the subject counting most and the sender next), and the messages search by meaning
   * found, fused by reciprocal rank, so a message both found ranks first. `where` is the
   * query's operators. At most `RANKED_CANDIDATES` from the full-text index, so the last page
   * comes sooner than in newest-first order.
   */
  private ranked(query: string | null, where: (SQL | undefined)[], meaning: string[], limit: number, offset: number): Page<MessageSummary> {
    type Row = Parameters<typeof toListSummary>[0];
    const rows = new Map<string, Row>();
    const lists: string[][] = [];
    if (query) {
      const found = this.db
        .select(LIST)
        .from(messages)
        .innerJoin(search, eq(search.rowid, messages.seq))
        .where(and(sql`${search} MATCH ${query}`, ...where))
        .orderBy(sql`bm25(${search}, 2.0, 1.0, 4.0, 1.0)`, desc(messages.received_at), desc(messages.seq))
        .limit(RANKED_CANDIDATES)
        .all();
      for (const r of found) rows.set(r.id, r);
      lists.push(found.map((r) => r.id));
    }
    if (meaning.length) {
      // One parameter, however many there are.
      const found = this.db
        .select(LIST)
        .from(messages)
        .where(and(sql`${messages.id} IN (SELECT value FROM json_each(${JSON.stringify(meaning)}))`, ...where))
        .all();
      const at = new Map(meaning.map((id, i) => [id, i]));
      found.sort((a, b) => at.get(a.id)! - at.get(b.id)!);
      for (const r of found) rows.set(r.id, r);
      lists.push(found.map((r) => r.id));
    }
    const score = new Map<string, number>();
    for (const list of lists) list.forEach((id, rank) => score.set(id, (score.get(id) ?? 0) + 1 / (RRF_K + rank + 1)));
    const ranked = [...rows.values()].sort(
      (a, b) => score.get(b.id)! - score.get(a.id)! || b.received_at - a.received_at || b.seq - a.seq,
    );
    return {
      items: ranked.slice(offset, offset + limit).map(toListSummary),
      next_cursor: ranked.length > offset + limit ? encodeCursor([offset + limit]) : null,
    };
  }
}
