// The mailbox's filters: what happens to mail that matches, as it arrives, and to mail already
// here when the person asks. Both read the same condition in SQL, over the message's row and its
// full-text entry, so a filter means the same for new mail as for old.

import { and, asc, count, eq, inArray, max, or, sql, type SQL } from "drizzle-orm";
import { MAX_FILTERS, type FilterActions, type FilterConditions, type FilterRule } from "@flaremail/api";
import { normalizeAddress } from "../lib/address";
import { randomId } from "../lib/crypto";
import { badRequest, conflict, notFound } from "../lib/errors";
import type { Changes } from "./changes";
import type { Folders } from "./folders";
import type { FolderRow } from "./rows";
import { filterRules, folders, messages } from "./schema";
import { search } from "./search";
import { buildFtsQuery, ftsPhrase } from "./search-query";
import type { MailboxStore } from "./store";

/** How many messages applying a filter to mail already here changes in each step. */
const APPLY_PAGE = 500;

const RULE = {
  id: filterRules.id,
  conditions: filterRules.conditions,
  actions: filterRules.actions,
  created_at: filterRules.created_at,
  updated_at: filterRules.updated_at,
};

/** Whether a `from` or `to` value is an address or an `@example.com`, compared exactly, rather than words. */
function isExact(value: string): boolean {
  return value.startsWith("@") || normalizeAddress(value) === value;
}

/** Whether an address is `value`, or at the domain it names. */
function addressIs(address: SQL, value: string): SQL {
  return value.startsWith("@") ? sql`substr(lower(${address}), -length(${value})) = ${value}` : sql`lower(${address}) = ${value}`;
}

/** The condition that a message matches a filter; with `seq`, for that one message, which then is all that is looked up. */
function matching(c: FilterConditions, seq?: number): SQL | undefined {
  // A query with no words, which the API refuses, matches nothing rather than everything.
  const indexed = (query: string | null): SQL =>
    query === null
      ? sql`0`
      : sql`${messages.seq} IN (SELECT ${search.rowid} FROM ${search} WHERE ${search} MATCH ${query}${seq === undefined ? sql`` : sql` AND ${search.rowid} = ${seq}`})`;
  const from = c.from?.map((v) => (isExact(v) ? addressIs(sql`${messages.from_json} ->> 'address'`, v) : indexed(ftsPhrase(v, "sender"))));
  const listed = (column: typeof messages.to_json | typeof messages.cc_json, v: string) =>
    sql`EXISTS (SELECT 1 FROM json_each(${column}) AS r WHERE ${addressIs(sql`r.value ->> 'address'`, v)})`;
  const to = c.to?.map((v) =>
    isExact(v) ? or(listed(messages.to_json, v), listed(messages.cc_json, v))! : indexed(ftsPhrase(v, "recipients")),
  );
  return and(
    seq === undefined ? undefined : eq(messages.seq, seq),
    from && or(...from),
    to && or(...to),
    c.subject === undefined ? undefined : indexed(buildFtsQuery(c.subject, { whole: true, column: "subject" })),
    c.words === undefined ? undefined : indexed(buildFtsQuery(c.words, { whole: true })),
    c.has_attachment ? eq(messages.has_attachments, 1) : undefined,
  );
}

/** The filters, and applying them. */
export class FilterRules {
  private readonly db: MailboxStore["db"];

  constructor(
    private readonly store: MailboxStore,
    private readonly folders: Folders,
    private readonly changes: Changes,
  ) {
    this.db = store.db;
  }

  /** Every filter, in the order they apply. */
  list(): FilterRule[] {
    return this.db.select(RULE).from(filterRules).orderBy(asc(filterRules.position)).all();
  }

  private get(id: string): FilterRule {
    const rule = this.db.select(RULE).from(filterRules).where(eq(filterRules.id, id)).get();
    if (!rule) throw notFound("Filter");
    return rule;
  }

  /** Refuses actions whose folder is not one filters move mail to. */
  private checkActions({ folder_id }: FilterActions): void {
    if (folder_id === undefined) return;
    const folder = this.folders.byId(folder_id);
    if (!folder) throw badRequest("folder_id is not a folder of this mailbox.");
    if (folder.role && folder.role !== "archive" && folder.role !== "trash") {
      throw badRequest("A filter can move mail to Archive, Trash or a folder you made.");
    }
  }

  create(conditions: FilterConditions, actions: FilterActions): FilterRule {
    return this.store.transaction(() => {
      this.checkActions(actions);
      const { n, last } = this.db.select({ n: count(), last: max(filterRules.position) }).from(filterRules).get()!;
      if (n >= MAX_FILTERS) throw conflict(`A mailbox can have at most ${MAX_FILTERS} filters.`);
      const now = Date.now();
      const rule: FilterRule = { id: randomId("flt"), conditions, actions, created_at: now, updated_at: now };
      this.db.insert(filterRules).values({ ...rule, position: (last ?? -1) + 1 }).run();
      return rule;
    });
  }

  update(id: string, change: { conditions?: FilterConditions; actions?: FilterActions; position?: number }): FilterRule {
    return this.store.transaction(() => {
      this.get(id);
      if (change.actions) this.checkActions(change.actions);
      const { position, ...set } = change;
      this.db.update(filterRules).set({ ...set, updated_at: Date.now() }).where(eq(filterRules.id, id)).run();
      if (position !== undefined) this.move(id, position);
      return this.get(id);
    });
  }

  /** Puts a filter at a place in the list, from 0, and numbers the others around it. */
  private move(id: string, position: number): void {
    const order = this.list().map((r) => r.id).filter((other) => other !== id);
    order.splice(position, 0, id);
    order.forEach((each, i) => this.db.update(filterRules).set({ position: i }).where(eq(filterRules.id, each)).run());
  }

  delete(id: string): boolean {
    return this.db.delete(filterRules).where(eq(filterRules.id, id)).returning({ id: filterRules.id }).all().length > 0;
  }

  /** What the filters that match a message do together: all of it, and the first one's folder and tab. */
  private outcome(seq: number): FilterActions {
    const all: FilterActions = {};
    for (const { id, conditions, actions } of this.list()) {
      try {
        if (!this.db.select({ one: sql`1` }).from(messages).where(matching(conditions, seq)).get()) continue;
      } catch (err) {
        // Mail is delivered whatever is wrong with a filter.
        console.error("Could not check a filter", id, err);
        continue;
      }
      // A folder deleted since is passed over, so that a later filter's can hold.
      if (all.folder_id === undefined && actions.folder_id !== undefined && this.folders.byId(actions.folder_id)) {
        all.folder_id = actions.folder_id;
      }
      all.category ??= actions.category;
      all.mark_read ||= actions.mark_read;
      all.star ||= actions.star;
    }
    return all;
  }

  /**
   * Does what the filters say with a message just stored in the Inbox. Call inside the
   * transaction that stored it: one that goes elsewhere was then never seen in the Inbox, so
   * it leaves no removal record there, only a UID that is not used. Returns where it is.
   */
  place(stored: { seq: number; uid: number }, inbox: FolderRow, modseq: number): { folder_id: number; uid: number } {
    const { folder_id, category, mark_read, star } = this.outcome(stored.seq);
    if (folder_id === undefined && !category && !mark_read && !star) return { folder_id: inbox.id, uid: stored.uid };
    const dest = folder_id === undefined ? undefined : this.folders.row(folder_id);
    const placed = dest ? { folder_id: dest.id, uid: dest.uid_next } : { folder_id: inbox.id, uid: stored.uid };
    if (dest) {
      this.db
        .update(folders)
        .set({ uid_next: dest.uid_next + 1, highest_modseq: modseq })
        .where(eq(folders.id, dest.id))
        .run();
    }
    this.db
      .update(messages)
      .set({
        ...placed,
        ...(mark_read && { seen: 1 }),
        ...(star && { flagged: 1 }),
        ...(category && { category: category === "primary" ? null : category }),
      })
      .where(eq(messages.seq, stored.seq))
      .run();
    return placed;
  }

  /** Mail already here that a filter is applied to: what matches in Inbox and Archive. Mail in other folders was put there. */
  private existing(conditions: FilterConditions): SQL | undefined {
    return and(inArray(messages.folder_id, this.folders.withRoles(["inbox", "archive"])), matching(conditions));
  }

  /** How many messages already here conditions match. */
  matches(conditions: FilterConditions): number {
    return this.db.select({ n: count() }).from(messages).where(this.existing(conditions)).get()!.n;
  }

  /** Applies a filter to the mail already here that matches, a page at a time, each its own change. Returns how many matched. */
  async apply(id: string): Promise<number> {
    const { conditions, actions } = this.get(id);
    const { folder_id, category, mark_read, star } = actions;
    if (folder_id !== undefined && !this.folders.byId(folder_id)) {
      throw conflict("The folder this filter moves mail to no longer exists. Choose another for it first.");
    }
    const add = [...(mark_read ? ["\\Seen"] : []), ...(star ? ["\\Flagged"] : [])];
    const ids = this.db
      .select({ id: messages.id })
      .from(messages)
      .where(this.existing(conditions))
      .orderBy(asc(messages.seq))
      .all()
      .map((m) => m.id);
    for (let i = 0; i < ids.length; i += APPLY_PAGE) {
      const page = ids.slice(i, i + APPLY_PAGE);
      if (add.length) await this.changes.batch({ action: "flags", ids: page, flags: { add } });
      if (category) await this.changes.batch({ action: "categorize", ids: page, category });
      if (folder_id !== undefined) await this.changes.batch({ action: "move", ids: page, to_folder_id: folder_id });
    }
    return ids.length;
  }
}
