// One run of an IMAP import: walks the planned folders from where the last
// run stopped, until it is done or its time or byte budget is spent.
//
// For each window of UIDs it first fetches only metadata (flags, dates,
// sizes, Message-ID, Gmail labels), asks the mailbox which of those messages
// it already has, and downloads only the rest. That is what makes running an
// import again cheap. The position is saved after every group of messages,
// so a run that stops anywhere loses at most one group's work.

import { MAX_MESSAGE_BYTES, type ImportJob } from "@flaremail/api";
import { formatUidSet } from "../lib/uidset";
import { indexMessage } from "../mail/ingest";
import type { ImportCandidate, ImportItem, ImportItemResult } from "../mailbox/types";
import { ImapError, type FetchedMessage, type ImapClient, type ServerAddress } from "./imap";
import {
  decodeGmailLabels,
  describeTarget,
  gmailFolder,
  importFlags,
  planFolders,
  type ImportFolder,
  type PlannedFolder,
} from "./mapping";

export interface ImportConfig extends ServerAddress {
  username: string;
  password: string;
  include_trash_and_junk: boolean;
}

interface SourceFolder extends PlannedFolder {
  uid_validity: number | null;
  /** Every message up to this UID has been handled. */
  last_uid: number;
  total: number;
  done: number;
  finished: boolean;
  /** What the server said when it refused to open the folder, which is then left out. */
  error?: string;
}

export interface ImportState {
  job: ImportJob;
  config: ImportConfig;
  /** Null until the first run lists the account's folders. */
  folders: SourceFolder[] | null;
  /** Runs in a row that ended in a temporary failure. */
  failures: number;
  /** Runs in a row that never finished (the isolate was stopped, for example by a CPU limit). */
  crashes: number;
  /** Set while a run is in progress, so the next run can tell that one never finished. */
  running_since: number | null;
  /** Waits in a row for the provider's limit to pass, with nothing copied between them. Absent in a state saved before this was counted. */
  limit_waits?: number;
}

export interface RunDeps {
  client: ImapClient;
  mailbox: {
    importExisting(candidates: ImportCandidate[]): Promise<boolean[]>;
    importMessages(items: ImportItem[], quotaBytes: number | null): Promise<ImportItemResult[]>;
  };
  /** Writes a raw message to R2 and returns its key. */
  putRaw(raw: Uint8Array): Promise<string>;
  /**
   * Deletes those of these R2 objects that no message points at. A message
   * reported as a duplicate or not stored may still point at its object: when
   * a call stored a group but its answer was lost, the messages are reported
   * as duplicates when they are stored again one at a time.
   */
  deleteRaw(keys: string[]): Promise<void>;
  quotaBytes: number | null;
  /** Persists the state and publishes the job. Throws ImportStopped once the import is cancelled. */
  save(state: ImportState): Promise<void>;
  now(): number;
  /** The run stops after this time… */
  deadline: number;
  /** …or after downloading this many bytes. */
  maxBytes: number;
  /** Messages per download. 1 after a run that never finished, to find a message that breaks runs. */
  groupSize: number;
  /** Skip the next message without downloading it, after repeated runs that never finished. */
  skipNext: boolean;
}

export class ImportStopped extends Error {}
export class MailboxFull extends Error {}
/** Gmail lists no All Mail, which the account's settings can hide from mail apps. */
export class AllMailHidden extends Error {}

/** UIDs whose metadata is fetched at once. */
const WINDOW = 200;
/** A download stops growing at this many bytes. */
const GROUP_BYTES = 8 * 1024 * 1024;

type Outcome = "imported" | "duplicate" | "skipped" | "full";

interface Entry {
  meta: FetchedMessage;
  candidate: ImportCandidate;
  flags: string[];
  download: boolean;
  outcome: Outcome | null;
}

function sourceKey(state: ImportState, folder: SourceFolder, meta: FetchedMessage): string | null {
  const account = `${state.config.username.toLowerCase()}@${state.config.host.toLowerCase()}`;
  // Gmail's message ID is the same in every folder and never changes.
  if (meta.gmail_message_id) return `gm:${account}:${meta.gmail_message_id}`;
  if (folder.uid_validity === null) return null;
  return `imap:${account}:${folder.name}:${folder.uid_validity}:${meta.uid}`;
}

function destination(folder: SourceFolder, meta: FetchedMessage): ImportFolder {
  if ("gmail_labels" in folder.target) return gmailFolder(decodeGmailLabels(meta.gmail_labels ?? []));
  return folder.target;
}

/** Keeps the job's counters and folder list in step with the state. */
export function summarize(state: ImportState): void {
  const folders = state.folders ?? [];
  state.job.folders = folders.map((f) => ({
    source: f.display,
    target: describeTarget(f.target),
    total: f.total,
    done: f.done,
    ...(f.error !== undefined && { error: f.error }),
  }));
  state.job.total = folders.reduce((n, f) => n + f.total, 0);
}

/** Where a message goes, under which key, and with which flags, from its metadata. */
function newEntry(state: ImportState, folder: SourceFolder, meta: FetchedMessage): Entry {
  const folderDest = destination(folder, meta);
  const flags = importFlags(meta.flags);
  if ("role" in folderDest && folderDest.role === "drafts" && !flags.includes("\\Draft")) flags.push("\\Draft");
  return {
    meta,
    candidate: { key: sourceKey(state, folder, meta), folder: folderDest, message_id: meta.message_id },
    flags,
    download: true,
    outcome: null,
  };
}

/**
 * How much of the account an import has dealt with: messages handled and folders finished. It
 * only grows, so a run that ends higher than it began got somewhere, however it ended.
 */
export function progressOf(state: ImportState): number {
  const { imported, duplicates, skipped } = state.job;
  return imported + duplicates + skipped + (state.folders ?? []).filter((f) => f.finished).length;
}

/**
 * Whether the server answered a command about one folder with a plain refusal (`NO` or `BAD`):
 * a shared folder the account may not read, or one deleted since it was listed. A limit, a
 * refused sign-in and a lost connection are about the whole account, and are not this.
 */
function folderRefused(err: unknown): err is ImapError {
  return err instanceof ImapError && err.kind === "protocol";
}

/** Messages to download together, with how many of them to download and their size. */
interface Group {
  entries: Entry[];
  downloads: number;
  bytes: number;
}

const newGroup = (): Group => ({ entries: [], downloads: 0, bytes: 0 });

function addToGroup(group: Group, e: Entry): void {
  group.entries.push(e);
  if (e.download) {
    group.downloads++;
    group.bytes += e.meta.size ?? 0;
  }
}

/** A message downloaded and written to R2, and what the mailbox is to store for it. */
interface Stored {
  entry: Entry;
  item: ImportItem;
}

/**
 * The FETCH answers for the UIDs a window asked about, one per UID, in UID order. A server
 * may add answers for other messages, such as a flag change on mail that just arrived
 * (RFC 3501, 7.4.2); importing one of those would move the folder's position past the
 * messages between, which would then never be read. When a UID has two answers, the
 * fuller one is kept.
 */
export function windowAnswers(metas: FetchedMessage[], window: number[]): FetchedMessage[] {
  const asked = new Set(window);
  const known = (m: FetchedMessage) =>
    [m.size, m.internal_date, m.message_id, m.gmail_message_id, m.gmail_labels].filter((v) => v !== null && v !== undefined).length;
  const byUid = new Map<number, FetchedMessage>();
  for (const m of metas) {
    if (!asked.has(m.uid)) continue;
    const seen = byUid.get(m.uid);
    if (!seen || known(m) > known(seen)) byUid.set(m.uid, m);
  }
  return [...byUid.values()].sort((a, b) => a.uid - b.uid);
}

/** Records how storing each message went, and returns the R2 keys of those not stored. */
function settle(stored: Stored[], results: (ImportItemResult | null)[]): string[] {
  const unused: string[] = [];
  results.forEach((r, k) => {
    const s = stored[k]!;
    s.entry.outcome = r === null ? "skipped" : r.status === "stored" ? "imported" : r.status;
    if (r?.status !== "stored") unused.push(s.item.r2_key);
  });
  return unused;
}

/** One run's work through the folders, and what it has used of its budget. */
class ImportRun {
  private bytes = 0;
  private skipNext: boolean;

  constructor(
    private readonly state: ImportState,
    private readonly deps: RunDeps,
  ) {
    this.skipNext = deps.skipNext;
  }

  /** Whether the run has used up its time or its bytes. */
  overBudget(): boolean {
    return this.deps.now() >= this.deps.deadline || this.bytes >= this.deps.maxBytes;
  }

  /** Imports a folder from where it stopped. False when the budget ran out first. */
  async importFolder(folder: SourceFolder): Promise<boolean> {
    const { client } = this.deps;
    let status: Awaited<ReturnType<ImapClient["examine"]>>;
    try {
      status = await client.examine(folder.name);
    } catch (err) {
      if (!folderRefused(err)) throw err;
      // One folder the server will not open must not keep the rest of the account from being
      // imported. It is left out, and the job says so beside the folder.
      console.warn("import: leaving out a folder the server would not open", folder.display, err.message);
      folder.error = err.message;
      folder.finished = true;
      folder.total = folder.done;
      await this.deps.save(this.state);
      return true;
    }
    if (folder.uid_validity !== null && status.uid_validity !== folder.uid_validity) {
      // The server renumbered the folder. Start it again; mail already
      // imported is recognized by its Message-ID.
      folder.last_uid = 0;
      folder.done = 0;
    }
    folder.uid_validity = status.uid_validity;
    folder.total = Math.max(status.exists, folder.done);
    const uids = status.exists === 0 ? [] : await client.searchUids(folder.last_uid + 1);

    for (let w = 0; w < uids.length; w += WINDOW) {
      if (this.overBudget()) return false;
      if (!(await this.importWindow(folder, uids.slice(w, w + WINDOW)))) return false;
    }
    folder.finished = true;
    folder.total = folder.done;
    await this.deps.save(this.state);
    return true;
  }

  /**
   * Imports a window of UIDs: reads their metadata, asks the mailbox which
   * it has, and downloads the rest in groups. False when the budget ran out first.
   */
  private async importWindow(folder: SourceFolder, window: number[]): Promise<boolean> {
    const metas = windowAnswers(await this.deps.client.fetch(formatUidSet(window), { messageId: true }), window);
    const entries = metas.map((meta) => newEntry(this.state, folder, meta));
    const existing = entries.length ? await this.deps.mailbox.importExisting(entries.map((e) => e.candidate)) : [];

    let group = newGroup();
    for (let k = 0; k < entries.length; k++) {
      const e = entries[k]!;
      if (this.passOver(folder, e, existing[k])) {
        // Saved before anything else is downloaded. Were the next message to stop the run too,
        // the position would otherwise still be before this one, and every later run would
        // skip this one again and stop at the next, for ever.
        if (group.entries.length) await this.flush(folder, group.entries);
        group = newGroup();
        this.count(folder, e);
        // The next message gets its own tries before it is skipped.
        this.state.crashes = 0;
        await this.deps.save(this.state);
        continue;
      }
      if (!e.download && group.entries.length === 0) {
        this.count(folder, e);
        continue;
      }
      addToGroup(group, e);
      if (!this.isFull(group)) continue;
      if (this.overBudget()) return false;
      await this.flush(folder, group.entries);
      group = newGroup();
    }
    if (group.entries.length) {
      if (this.overBudget()) return false;
      await this.flush(folder, group.entries);
    }
    // UIDs in the window that no longer exist are passed over too.
    folder.last_uid = Math.max(folder.last_uid, window[window.length - 1]!);
    await this.deps.save(this.state);
    return true;
  }

  /** A group is downloaded once it holds `groupSize` messages to download, or GROUP_BYTES. */
  private isFull(group: Group): boolean {
    return group.downloads >= this.deps.groupSize || group.bytes >= GROUP_BYTES;
  }

  /**
   * Marks a message not to download: one the mailbox has, one too large, or the one to skip.
   * True for the one to skip: the first message that earlier runs would have downloaded.
   */
  private passOver(folder: SourceFolder, e: Entry, exists: boolean | undefined): boolean {
    if (exists) {
      e.download = false;
      e.outcome = "duplicate";
      return false;
    }
    const tooLarge = (e.meta.size ?? 0) > MAX_MESSAGE_BYTES;
    if (!tooLarge && !this.skipNext) return false;
    e.download = false;
    e.outcome = "skipped";
    // A message too large was never downloaded, so it is not the one that stopped the runs.
    if (tooLarge) return false;
    console.warn("import: skipping a message that stopped earlier runs", folder.display, e.meta.uid);
    this.skipNext = false;
    return true;
  }

  /** Counts a message as handled, and moves the folder's position past it. */
  private count(folder: SourceFolder, e: Entry): void {
    if (e.outcome === "imported") this.state.job.imported++;
    else if (e.outcome === "duplicate") this.state.job.duplicates++;
    else this.state.job.skipped++;
    folder.done++;
    folder.last_uid = Math.max(folder.last_uid, e.meta.uid);
  }

  /** Downloads and stores a group of entries, in UID order. */
  private async flush(folder: SourceFolder, group: Entry[]): Promise<void> {
    const wanted = group.filter((e) => e.download);
    const bodies = await this.download(wanted);
    const stored: Stored[] = [];
    try {
      for (const e of wanted) {
        const s = await this.prepare(folder, e, bodies.get(e.meta.uid));
        if (s) stored.push(s);
      }
    } catch (err) {
      // R2 refused a write: what this group already wrote is not kept, and the run is tried again later.
      if (stored.length) await this.deps.deleteRaw(stored.map((s) => s.item.r2_key)).catch(() => undefined);
      throw err;
    }
    const results = stored.length ? await this.store(folder, stored) : [];
    const unused = settle(stored, results);
    if (unused.length) await this.deps.deleteRaw(unused);
    // Count up to the first message that did not fit; the rest wait for more room.
    for (const e of group) {
      if (e.outcome === "full") {
        await this.deps.save(this.state);
        throw new MailboxFull();
      }
      this.count(folder, e);
    }
    await this.deps.save(this.state);
  }

  /** The bodies of these entries' messages, by UID. */
  private async download(wanted: Entry[]): Promise<Map<number, Uint8Array>> {
    const bodies = new Map<number, Uint8Array>();
    if (!wanted.length) return bodies;
    for (const f of await this.deps.client.fetch(formatUidSet(wanted.map((e) => e.meta.uid)), { body: true })) {
      if (f.raw) bodies.set(f.uid, f.raw);
    }
    return bodies;
  }

  /** Indexes a downloaded message and writes it to R2. Null, with the entry skipped, when that cannot be done. */
  private async prepare(folder: SourceFolder, e: Entry, raw: Uint8Array | undefined): Promise<Stored | null> {
    // Gone since the metadata was read, too large, or unreadable.
    if (!raw || raw.length === 0 || raw.length > MAX_MESSAGE_BYTES) {
      e.outcome = "skipped";
      return null;
    }
    this.bytes += raw.length;
    let parsed: Awaited<ReturnType<typeof indexMessage>>;
    try {
      parsed = await indexMessage(raw);
    } catch (err) {
      console.warn("import: could not read a message", folder.display, e.meta.uid, err);
      e.outcome = "skipped";
      return null;
    }
    // Not caught: when R2 fails, the message is not to blame and must not be passed over.
    const r2Key = await this.deps.putRaw(raw);
    const { index, search } = parsed;
    return {
      entry: e,
      item: {
        r2_key: r2Key,
        size: raw.length,
        received_at: e.meta.internal_date ?? index.date ?? this.deps.now(),
        index,
        search,
        key: e.candidate.key,
        folder: e.candidate.folder,
        flags: e.flags,
      },
    };
  }

  /**
   * Stores a group in one call. When that fails, stores each message alone,
   * and skips one that fails alone too while the mailbox answers (null), so
   * that one message the mailbox cannot store does not stop the import for
   * good. When the mailbox itself fails, the error goes up and the run is
   * tried again later.
   */
  private async store(folder: SourceFolder, stored: Stored[]): Promise<(ImportItemResult | null)[]> {
    const { mailbox, quotaBytes } = this.deps;
    try {
      return await mailbox.importMessages(stored.map((s) => s.item), quotaBytes);
    } catch (groupErr) {
      console.warn("import: a group failed; storing its messages one at a time", folder.display, groupErr);
    }
    const results: (ImportItemResult | null)[] = [];
    for (const s of stored) {
      try {
        results.push((await mailbox.importMessages([s.item], quotaBytes))[0]!);
      } catch (err) {
        // A question about no messages fails only when the mailbox does; then this message is not to blame.
        await mailbox.importExisting([]);
        console.warn("import: skipping a message the mailbox could not store", folder.display, s.entry.meta.uid, err);
        results.push(null);
      }
    }
    return results;
  }
}

/**
 * Lists the account's folders on the first run, with how many messages each holds, and saves
 * the plan. Throws AllMailHidden for a Gmail account without All Mail, where the import reads
 * the mail from: it would otherwise finish with nothing imported.
 */
async function listFolders(state: ImportState, deps: RunDeps): Promise<SourceFolder[]> {
  const { client } = deps;
  const planned = planFolders(await client.list(), {
    gmail: client.isGmail,
    includeTrashAndJunk: state.config.include_trash_and_junk,
  });
  if (client.isGmail && !planned.some((p) => "gmail_labels" in p.target)) throw new AllMailHidden();
  const folders: SourceFolder[] = [];
  state.folders = folders;
  for (const p of planned) {
    // A folder the server will not count is still tried: opening it is what decides (importFolder).
    const total = await client.messageCount(p.name).catch((err) => {
      if (!folderRefused(err)) throw err;
      return 0;
    });
    folders.push({ ...p, uid_validity: null, last_uid: 0, total, done: 0, finished: false });
  }
  await deps.save(state);
  return folders;
}

export async function runImport(state: ImportState, deps: RunDeps): Promise<"done" | "more"> {
  const folders = state.folders ?? (await listFolders(state, deps));
  const run = new ImportRun(state, deps);
  for (const folder of folders) {
    if (folder.finished) continue;
    if (run.overBudget()) return "more";
    if (!(await run.importFolder(folder))) return "more";
  }
  return "done";
}
