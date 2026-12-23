// The message index as clients that keep a copy read it: UIDs, index entries, and what changed
// since they last looked. IMAP, through the proxy, is built on these.

import { and, asc, eq, gt, lte, sql } from "drizzle-orm";
import type { AnySQLiteColumn } from "drizzle-orm/sqlite-core";
import type { FolderUids, MessageChanges, MessageIndexEntry, Page } from "@flaremail/api";
import { badRequest } from "../lib/errors";
import { formatUidSet, parseUidSet } from "../lib/uidset";
import { readAuthResults } from "../mail/auth-results";
import { parseHeaderFields } from "../mail/mime";
import type { Folders } from "./folders";
import { decodeCursor, encodeCursor } from "./paging";
import type { Removals } from "./removals";
import { SUMMARY, toSummary, uidsIn, type MessageRow, type SummaryRow } from "./rows";
import { folders, messages, removed } from "./schema";
import type { MailboxStore } from "./store";
import type { FetchOptions, FolderRef, SenderChecks, StoredMessage } from "./types";

/** The most messages of one change that `changesSince` sends past its page; a larger change asks for a reload. */
const MAX_CHANGE_GROUP = 10_000;

/** Reads the message index by UID, by ID and by change. */
export class MessageIndex {
  private readonly db: MailboxStore["db"];

  constructor(
    private readonly store: MailboxStore,
    private readonly folders: Folders,
    private readonly removals: Removals,
  ) {
    this.db = store.db;
  }

  /** With `removedSince`, also the UIDs that left the folder after that modseq (IMAP QRESYNC). */
  folderUids(ref: FolderRef, removedSince?: number): FolderUids {
    const row = this.folders.row(ref);
    const uids: number[] = [];
    let unseen = 0;
    let firstUnseen: number | null = null;
    const rows = this.db
      .select({ uid: messages.uid, seen: messages.seen })
      .from(messages)
      .where(eq(messages.folder_id, row.id))
      .orderBy(asc(messages.uid))
      .all();
    for (const r of rows) {
      uids.push(r.uid);
      if (!r.seen) {
        unseen++;
        firstUnseen ??= r.uid;
      }
    }
    const result: FolderUids = {
      folder_id: row.id,
      uid_validity: row.uid_validity,
      uid_next: row.uid_next,
      highest_modseq: Math.max(row.highest_modseq, 1),
      total: uids.length,
      unseen,
      first_unseen_uid: firstUnseen,
      uids: formatUidSet(uids),
    };
    if (removedSince !== undefined) result.removed = this.removals.uids(row.id, removedSince);
    return result;
  }

  /** Index entries for a UID set, in ascending UID order. Pages by UID. */
  fetchByUids(opts: FetchOptions): Page<MessageIndexEntry> {
    const folder = this.folders.row(opts.folder);
    const ranges = parseUidSet(opts.uids, this.folders.maxUid(folder.id));
    if (!ranges) throw badRequest("Invalid UID set.");
    const after = Number(decodeCursor(opts.cursor)?.[0] ?? 0);
    const limit = Math.min(Math.max(opts.limit ?? 1000, 1), 5000);
    const fields = new Set(opts.fields);
    // The header, structure and envelope are large: read them only when asked.
    const ifAsked = (field: string, column: AnySQLiteColumn) => (fields.has(field) ? sql<string>`${column}` : sql<string>`NULL`);
    if (ranges.length === 0) return { items: [], next_cursor: null };
    const rows = this.db
      .select({
        ...SUMMARY,
        header: ifAsked("header", messages.header),
        structure: ifAsked("structure", messages.structure),
        envelope: ifAsked("envelope", messages.envelope),
      })
      .from(messages)
      .where(
        and(
          eq(messages.folder_id, folder.id),
          uidsIn(folder.id, ranges),
          gt(messages.uid, after),
          opts.changed_since === undefined ? undefined : gt(messages.modseq, opts.changed_since),
        ),
      )
      .orderBy(asc(messages.uid))
      .limit(limit + 1)
      .all();
    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    return {
      items: page.map((row) => this.toEntry(row, fields)),
      next_cursor: rows.length > limit && last ? encodeCursor([last.uid]) : null,
    };
  }

  private toEntry(row: SummaryRow & Pick<MessageRow, "header" | "structure" | "envelope">, fields: Set<string>): MessageIndexEntry {
    const entry: MessageIndexEntry = toSummary(row);
    if (fields.has("header")) entry.header = row.header;
    if (fields.has("structure")) entry.structure = JSON.parse(row.structure);
    if (fields.has("envelope")) entry.envelope = JSON.parse(row.envelope);
    return entry;
  }

  /** One message with its index fields, the R2 key of its raw bytes, and what AI features worked out about it. */
  get(id: string): StoredMessage | null {
    const row = this.db.select().from(messages).where(eq(messages.id, id)).get();
    if (!row) return null;
    return {
      ...this.toEntry(row, new Set(["header", "structure", "envelope"])),
      r2_key: row.r2_key,
      references: JSON.parse(row.refs) as string[],
      ai: row.ai,
    };
  }

  /** What tells whether messages are from who they say: the role of each one's folder, and the results that `authServId` wrote on it. */
  senderChecks(ids: string[], authServId: string): SenderChecks[] {
    return this.db
      .select({ id: messages.id, role: folders.role, header: messages.header })
      .from(messages)
      .innerJoin(folders, eq(folders.id, messages.folder_id))
      .where(sql`${messages.id} IN (SELECT value FROM json_each(${JSON.stringify(ids)}))`)
      .all()
      .map(({ id, role, header }) => ({ id, role, results: readAuthResults(parseHeaderFields(header), authServId) }));
  }

  changesSince(since: number, limit = 500): MessageChanges {
    const current = this.store.metaNumber("modseq");
    if (since < this.store.metaNumber("tombstone_floor")) {
      return { modseq: current, resync: true, messages: [], removed: [], folders_changed: true, more: false };
    }
    const cap = Math.min(Math.max(limit, 1), 2000);
    let rows = this.db
      .select(SUMMARY)
      .from(messages)
      .where(gt(messages.modseq, since))
      .orderBy(asc(messages.modseq), asc(messages.seq))
      .limit(cap + 1)
      .all();
    // When truncated, stop at a modseq whose changes are all included.
    let upto = current;
    if (rows.length > cap) {
      const last = rows[cap - 1]!;
      if (rows[cap]!.modseq === last.modseq) {
        // One change, such as marking a whole folder read, touched more messages than a page holds. They
        // share its modseq, so a page that stopped inside it could never move past it: send all of it.
        const rest = this.db
          .select(SUMMARY)
          .from(messages)
          .where(and(eq(messages.modseq, last.modseq), gt(messages.seq, last.seq)))
          .orderBy(asc(messages.seq))
          .limit(MAX_CHANGE_GROUP + 1)
          .all();
        // Too many for one answer: the client reloads, as when it synced too long ago.
        if (rest.length > MAX_CHANGE_GROUP) {
          return { modseq: current, resync: true, messages: [], removed: [], folders_changed: true, more: false };
        }
        rows = [...rows.slice(0, cap), ...rest];
      } else {
        rows = rows.slice(0, cap);
      }
      upto = last.modseq;
    }
    const changed = rows.map(toSummary);
    const gone = this.db
      .select({ id: removed.id, folder_id: removed.folder_id, uid: removed.uid, modseq: removed.modseq })
      .from(removed)
      .where(and(gt(removed.modseq, since), lte(removed.modseq, upto)))
      .orderBy(asc(removed.modseq))
      .all();
    const foldersModseq = this.store.metaNumber("folders_modseq");
    return {
      modseq: Math.max(upto, since),
      resync: false,
      messages: changed,
      removed: gone,
      folders_changed: foldersModseq > since && foldersModseq <= upto,
      more: upto < current,
    };
  }
}
