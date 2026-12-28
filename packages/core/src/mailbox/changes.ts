// Changes to messages already stored: flags, moves, copies, inbox tabs and deletion.

import { and, asc, eq, inArray } from "drizzle-orm";
import { CATEGORIES } from "@flaremail/api";
import type { BatchItem, BatchRequest, BatchResult, Category, DetailsFeedback, FlagChange, MessageAi, MessageSummary } from "@flaremail/api";
import { randomId } from "../lib/crypto";
import { badRequest, conflict, notFound } from "../lib/errors";
import { parseUidSet } from "../lib/uidset";
import { applyFlagChange, flagsToColumns, rowFlags, sameFlags } from "./flags";
import type { Folders } from "./folders";
import type { MessageIndex } from "./message-index";
import type { Removals } from "./removals";
import { SUMMARY, TARGET, toSummary, uidsIn, type FolderRow, type TargetRow } from "./rows";
import { folders, messages } from "./schema";
import { search } from "./search";
import type { SearchIndexFeed } from "./search-index";
import { labelFromFlags, labelFromMove, type SpamExamples, type SpamLabel } from "./spam-examples";
import type { MailboxStore } from "./store";
import type { BatchOptions, FolderRef, MessageUpdate } from "./types";

/** How many messages emptying Trash or Junk deletes in each step. */
const EMPTY_PAGE = 500;

/** A batch's item for a message moved or copied: where it now is. */
type PlacedItem = BatchItem & { new_id: string; new_uid: number };

/** What a batch's transaction leaves to do once it commits, and whether it keeps spam examples. */
interface BatchWork {
  /** Whether mail marked as spam or as good mail is kept as examples, while the spam filter is on. */
  learn: boolean;
  /** R2 keys of the messages removed, deleted when no message points at them. */
  keys: string[];
  /** Folders whose WebSockets are told of the change. */
  touched: Set<number>;
  /** Mail marked as spam or as good mail. */
  examples: Map<string, SpamLabel>;
  /** Whether a message stopped being a draft after the index for search by meaning passed it. */
  embed?: boolean;
}

/** Checks that a batch request has what its action needs. */
function checkBatch(req: BatchRequest): void {
  if ((req.action === "move" || req.action === "copy") && req.to_folder_id === undefined) throw badRequest("to_folder_id is required.");
  if (req.action === "flags" && !req.flags) throw badRequest("flags is required.");
  if (req.action === "categorize" && !(req.category === "primary" || CATEGORIES.includes(req.category!))) {
    throw badRequest(`category must be one of primary, ${CATEGORIES.join(", ")}.`);
  }
}

/** Changes and deletes messages, one batch at a time. */
export class Changes {
  private readonly db: MailboxStore["db"];

  constructor(
    private readonly store: MailboxStore,
    private readonly folders: Folders,
    private readonly index: MessageIndex,
    private readonly removals: Removals,
    private readonly examples: SpamExamples,
    private readonly meaning: SearchIndexFeed,
  ) {
    this.db = store.db;
  }

  async deleteFolder(ref: FolderRef): Promise<void> {
    const row = this.folders.row(ref);
    if (row.role) throw badRequest(`The ${row.role} folder cannot be deleted.`);
    if (this.folders.inside(row.name).limit(1).get()) throw conflict("Delete or move the folders inside this one first.");
    const { keys, removed } = this.store.transaction(() => {
      const rows = this.db.select(TARGET).from(messages).where(eq(messages.folder_id, row.id)).all();
      const modseq = this.store.nextModseq();
      const removedKeys = this.removals.remove(rows, modseq);
      this.db.delete(folders).where(eq(folders.id, row.id)).run();
      this.store.setMeta("folders_modseq", modseq);
      return { keys: removedKeys, removed: rows.length };
    });
    await this.removals.deleteFiles(keys);
    if (removed) await this.meaning.queue();
    this.store.notify([row.id], true);
  }

  private selectTargets(req: { ids?: string[]; folder_id?: number; uids?: string }): TargetRow[] {
    if (req.ids?.length) {
      if (req.ids.length > 5000) throw badRequest("At most 5000 messages per request.");
      if (!req.ids.every((id) => typeof id === "string")) throw badRequest("ids must be message IDs, such as msg_….");
      // Once each: an ID repeated in another chunk would otherwise be read, and acted on, twice.
      const ids = [...new Set(req.ids)];
      const rows: TargetRow[] = [];
      for (let i = 0; i < ids.length; i += 100) {
        rows.push(...this.db.select(TARGET).from(messages).where(inArray(messages.id, ids.slice(i, i + 100))).all());
      }
      return rows.sort((a, b) => a.folder_id - b.folder_id || a.uid - b.uid);
    }
    if (req.folder_id !== undefined && req.uids !== undefined) {
      const folder = this.folders.row(req.folder_id);
      const ranges = parseUidSet(req.uids, this.folders.maxUid(folder.id));
      if (!ranges) throw badRequest("Invalid UID set.");
      if (ranges.length === 0) return [];
      return this.db
        .select(TARGET)
        .from(messages)
        .where(and(eq(messages.folder_id, folder.id), uidsIn(folder.id, ranges)))
        .orderBy(asc(messages.uid))
        .all();
    }
    return [];
  }

  async batch(req: BatchRequest, opts: BatchOptions = {}): Promise<BatchResult> {
    checkBatch(req);
    const work: BatchWork = { learn: opts.spam_examples_for !== undefined, keys: [], touched: new Set(), examples: new Map() };
    let toEmbed = false;
    const result = this.store.transaction((): BatchResult => {
      const done = this.runBatch(req, work);
      if (work.examples.size) toEmbed = this.examples.label(work.examples);
      return done;
    });
    if (work.keys.length) await this.removals.deleteFiles(work.keys);
    if (work.touched.size) this.store.notify(work.touched);
    if (toEmbed && opts.spam_examples_for) await this.examples.queue(opts.spam_examples_for);
    // A copy needs a vector of its own, as does a draft that is one no longer, and a deleted message's vector goes.
    const changesIndex = req.action === "copy" || req.action === "delete" || req.action === "expunge";
    if (work.embed || (result.items.length && changesIndex)) await this.meaning.queue();
    return result;
  }

  /** Does what a batch asks, inside its transaction, and notes in `work` what is left for after it commits. */
  private runBatch(req: BatchRequest, work: BatchWork): BatchResult {
    const { rows, modified } = this.batchTargets(req);
    let modseq = this.store.metaNumber("modseq");
    if (rows.length === 0) return { items: [], modified, modseq };
    modseq = this.store.nextModseq();

    switch (req.action) {
      case "flags":
        return { items: this.changeFlags(rows, req.flags!, modseq, work), modified, modseq };
      case "move":
      case "copy": {
        const dest = this.folders.row(req.to_folder_id!);
        const items = this.moveOrCopy(req.action, rows, dest, modseq, work);
        return { items, modified, modseq, dest_uid_validity: dest.uid_validity };
      }
      case "categorize":
        // Inbox tabs are flaremail's own: nothing an IMAP client sees changes, so messages keep their modseq.
        return { items: this.setCategory(rows, req.category === "primary" ? null : req.category!, work), modified, modseq };
      case "delete":
      case "expunge":
        work.keys = this.removals.remove(rows, modseq);
        for (const r of rows) work.touched.add(r.folder_id);
        return { items: rows.map((r) => ({ id: r.id, folder_id: r.folder_id, uid: r.uid, modseq, flags: rowFlags(r) })), modified, modseq };
      default:
        throw badRequest("Unknown action.");
    }
  }

  /**
   * The messages a batch acts on: an expunge only those marked \Deleted. With `unchanged_since`
   * (CONDSTORE), those changed since are left out and listed as modified.
   */
  private batchTargets(req: BatchRequest): { rows: TargetRow[]; modified: string[] } {
    let rows = this.selectTargets(req);
    if (req.action === "expunge") rows = this.expungeTargets(req, rows);
    const modified: string[] = [];
    const since = req.unchanged_since;
    if (since !== undefined) {
      rows = rows.filter((r) => {
        if (r.modseq > since) {
          modified.push(r.id);
          return false;
        }
        return true;
      });
    }
    return { rows, modified };
  }

  /** What an expunge removes: of the messages it names, those marked \Deleted; naming none, all of them in its folder. */
  private expungeTargets(req: BatchRequest, rows: TargetRow[]): TargetRow[] {
    if (req.ids?.length || req.uids !== undefined) return rows.filter((r) => r.deleted === 1);
    if (req.folder_id === undefined) throw badRequest("folder_id is required.");
    return this.db
      .select(TARGET)
      .from(messages)
      .where(and(eq(messages.folder_id, this.folders.row(req.folder_id).id), eq(messages.deleted, 1)))
      .orderBy(asc(messages.uid))
      .all();
  }

  /** Changes messages' flags. Marking mail `$Junk` or `$NotJunk` keeps it as an example when `work.learn` says to. */
  private changeFlags(rows: TargetRow[], change: FlagChange, modseq: number, work: BatchWork): BatchItem[] {
    const items: BatchItem[] = [];
    for (const r of rows) {
      const before = rowFlags(r);
      const after = applyFlagChange(before, change);
      const label = work.learn ? labelFromFlags(before, after) : null;
      if (label) work.examples.set(r.id, label);
      if (!sameFlags(before, after)) {
        this.db
          .update(messages)
          .set({ ...flagsToColumns(after), modseq })
          .where(eq(messages.id, r.id))
          .run();
        this.store.touchFolder(r.folder_id, modseq);
        work.touched.add(r.folder_id);
        items.push({ id: r.id, folder_id: r.folder_id, uid: r.uid, modseq, flags: after });
      } else {
        items.push({ id: r.id, folder_id: r.folder_id, uid: r.uid, modseq: r.modseq, flags: before });
      }
    }
    if (this.meaning.leftDrafts(rows)) work.embed = true;
    return items;
  }

  /**
   * Moves or copies messages to `dest`, each with a new UID there; a message moved to its own
   * folder stays as it is. Mail moved or copied into or out of Junk is kept as an example when
   * `work.learn` says to.
   */
  private moveOrCopy(action: "move" | "copy", rows: TargetRow[], dest: FolderRow, modseq: number, work: BatchWork): BatchItem[] {
    const now = Date.now();
    const spamFolders = work.learn ? this.examples.junkAndTrash() : null;
    const items: BatchItem[] = [];
    for (const r of rows) {
      if (action === "move" && r.folder_id === dest.id) {
        items.push({ id: r.id, folder_id: r.folder_id, uid: r.uid, modseq: r.modseq, flags: rowFlags(r), new_id: r.id, new_uid: r.uid });
        continue;
      }
      const newUid = dest.uid_next++;
      work.touched.add(r.folder_id);
      work.touched.add(dest.id);
      const item = action === "move" ? this.moveRow(r, dest.id, newUid, modseq, now) : this.copyRow(r, dest.id, newUid, modseq);
      // A mail app without MOVE copies a message to Junk and deletes the original.
      const label = spamFolders ? labelFromMove(spamFolders, r.folder_id, dest.id) : null;
      if (label) work.examples.set(item.new_id, label);
      items.push(item);
    }
    this.db
      .update(folders)
      .set({ uid_next: dest.uid_next, highest_modseq: modseq })
      .where(eq(folders.id, dest.id))
      .run();
    if (action === "move" && this.meaning.leftDrafts(rows)) work.embed = true;
    return items;
  }

  /** Moves a message to another folder under a new UID, recording that it left its own. */
  private moveRow(r: TargetRow, folderId: number, uid: number, modseq: number, now: number): PlacedItem {
    this.db
      .update(messages)
      .set({ folder_id: folderId, uid, modseq })
      .where(eq(messages.id, r.id))
      .run();
    this.removals.record(r, modseq, now);
    this.store.touchFolder(r.folder_id, modseq);
    return { id: r.id, folder_id: r.folder_id, uid: r.uid, modseq, flags: rowFlags(r), new_id: r.id, new_uid: uid };
  }

  /** Copies a message, with its search entry, to a folder under a new ID and UID. */
  private copyRow(r: TargetRow, folderId: number, uid: number, modseq: number): PlacedItem {
    // The full row, header and structure included, is read only here, one message at a time.
    const { seq, ...copy } = this.db.select().from(messages).where(eq(messages.id, r.id)).get()!;
    const newId = randomId("msg");
    const newSeq = this.db
      .insert(messages)
      .values({ ...copy, id: newId, folder_id: folderId, uid, modseq })
      .returning({ seq: messages.seq })
      .get().seq;
    const entry = this.db
      .select({ sender: search.sender, recipients: search.recipients, subject: search.subject, body: search.body })
      .from(search)
      .where(eq(search.rowid, seq))
      .get();
    if (entry) this.db.insert(search).values({ rowid: newSeq, ...entry }).run();
    this.store.addStorage(r.size);
    return { id: r.id, folder_id: r.folder_id, uid: r.uid, modseq: r.modseq, flags: rowFlags(r), new_id: newId, new_uid: uid };
  }

  /** Puts messages in an inbox tab, or with null in Primary. */
  private setCategory(rows: TargetRow[], category: Category | null, work: BatchWork): BatchItem[] {
    const items: BatchItem[] = [];
    for (const r of rows) {
      if (r.category !== category) {
        this.db.update(messages).set({ category }).where(eq(messages.id, r.id)).run();
        work.touched.add(r.folder_id);
      }
      items.push({ id: r.id, folder_id: r.folder_id, uid: r.uid, modseq: r.modseq, flags: rowFlags(r), previous_category: r.category });
    }
    return items;
  }

  async update(id: string, update: MessageUpdate, opts: BatchOptions = {}): Promise<MessageSummary> {
    const found = this.index.get(id);
    if (!found) throw notFound("Message");
    if (update.details_feedback) this.setDetailsFeedback(id, found.folder_id, found.ai, update.details_feedback);
    if (update.flags) await this.batch({ action: "flags", ids: [id], flags: update.flags }, opts);
    if (update.folder_id !== undefined) await this.batch({ action: "move", ids: [id], to_folder_id: update.folder_id }, opts);
    const row = this.db.select(SUMMARY).from(messages).where(eq(messages.id, id)).get();
    if (!row) throw notFound("Message");
    return toSummary(row);
  }

  /**
   * Keeps what the reader said of a message's key details. Wrong ones are removed, so
   * neither the list nor the message shows them again.
   */
  private setDetailsFeedback(id: string, folderId: number, ai: MessageAi | null, feedback: DetailsFeedback): void {
    const { details, ...rest } = ai ?? {};
    const kept = feedback === "right" && details ? { details } : {};
    this.db
      .update(messages)
      .set({ ai: { ...rest, ...kept, details_feedback: feedback } })
      .where(eq(messages.id, id))
      .run();
    this.store.notify([folderId]);
  }

  async delete(id: string): Promise<void> {
    const result = await this.batch({ action: "delete", ids: [id] });
    if (result.items.length === 0) throw notFound("Message");
  }

  /**
   * Deletes every message in Trash or Junk for good, as Gmail's Empty Trash now does. A
   * page at a time, each its own change, so a large folder is not one long transaction.
   * Returns how many were deleted.
   */
  async emptyFolder(ref: FolderRef): Promise<number> {
    const folder = this.folders.row(ref);
    if (folder.role !== "trash" && folder.role !== "junk") throw badRequest("Only Trash and Junk can be emptied.");
    let deleted = 0;
    for (;;) {
      const ids = this.db
        .select({ id: messages.id })
        .from(messages)
        .where(eq(messages.folder_id, folder.id))
        .limit(EMPTY_PAGE)
        .all()
        .map((r) => r.id);
      if (ids.length === 0) return deleted;
      const { items } = await this.batch({ action: "delete", ids });
      if (items.length === 0) return deleted;
      deleted += items.length;
    }
  }
}
