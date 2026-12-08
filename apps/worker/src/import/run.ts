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
import type { FetchedMessage, ImapClient, ServerAddress } from "./imap";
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

export interface SourceFolder extends PlannedFolder {
  uid_validity: number | null;
  /** Every message up to this UID has been handled. */
  last_uid: number;
  total: number;
  done: number;
  finished: boolean;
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
  }));
  state.job.total = folders.reduce((n, f) => n + f.total, 0);
}

export async function runImport(state: ImportState, deps: RunDeps): Promise<"done" | "more"> {
  const { client } = deps;
  if (!state.folders) {
    const planned = planFolders(await client.list(), {
      gmail: client.isGmail,
      includeTrashAndJunk: state.config.include_trash_and_junk,
    });
    state.folders = [];
    for (const p of planned) {
      state.folders.push({ ...p, uid_validity: null, last_uid: 0, total: await client.messageCount(p.name), done: 0, finished: false });
    }
    await deps.save(state);
  }

  let bytes = 0;
  let skipNext = deps.skipNext;
  const overBudget = () => deps.now() >= deps.deadline || bytes >= deps.maxBytes;

  const count = (folder: SourceFolder, e: Entry) => {
    if (e.outcome === "imported") state.job.imported++;
    else if (e.outcome === "duplicate") state.job.duplicates++;
    else state.job.skipped++;
    folder.done++;
    folder.last_uid = Math.max(folder.last_uid, e.meta.uid);
  };

  /**
   * Stores a group in one call. When that fails, stores each message alone,
   * and skips one that fails alone too while the mailbox answers (null), so
   * that one message the mailbox cannot store does not stop the import for
   * good. When the mailbox itself fails, the error goes up and the run is
   * tried again later.
   */
  const store = async (folder: SourceFolder, stored: { entry: Entry; item: ImportItem }[]): Promise<(ImportItemResult | null)[]> => {
    try {
      return await deps.mailbox.importMessages(stored.map((s) => s.item), deps.quotaBytes);
    } catch (groupErr) {
      console.warn("import: a group failed; storing its messages one at a time", folder.display, groupErr);
    }
    const results: (ImportItemResult | null)[] = [];
    for (const s of stored) {
      try {
        results.push((await deps.mailbox.importMessages([s.item], deps.quotaBytes))[0]!);
      } catch (err) {
        // A question about no messages fails only when the mailbox does; then this message is not to blame.
        await deps.mailbox.importExisting([]);
        console.warn("import: skipping a message the mailbox could not store", folder.display, s.entry.meta.uid, err);
        results.push(null);
      }
    }
    return results;
  };

  /** Downloads and stores a group of entries, in UID order. */
  const flush = async (folder: SourceFolder, group: Entry[]) => {
    const wanted = group.filter((e) => e.download);
    const bodies = new Map<number, Uint8Array>();
    if (wanted.length) {
      for (const f of await client.fetch(formatUidSet(wanted.map((e) => e.meta.uid)), { body: true })) {
        if (f.raw) bodies.set(f.uid, f.raw);
      }
    }
    const stored: { entry: Entry; item: ImportItem }[] = [];
    for (const e of wanted) {
      const raw = bodies.get(e.meta.uid);
      // Gone since the metadata was read, too large, or unreadable.
      if (!raw || raw.length === 0 || raw.length > MAX_MESSAGE_BYTES) {
        e.outcome = "skipped";
        continue;
      }
      bytes += raw.length;
      try {
        const { index, search } = await indexMessage(raw);
        const r2Key = await deps.putRaw(raw);
        stored.push({
          entry: e,
          item: {
            r2_key: r2Key,
            size: raw.length,
            received_at: e.meta.internal_date ?? index.date ?? deps.now(),
            index,
            search,
            key: e.candidate.key,
            folder: e.candidate.folder,
            flags: e.flags,
          },
        });
      } catch (err) {
        console.warn("import: could not read a message", folder.display, e.meta.uid, err);
        e.outcome = "skipped";
      }
    }
    const results = stored.length ? await store(folder, stored) : [];
    const unused: string[] = [];
    results.forEach((r, k) => {
      const s = stored[k]!;
      s.entry.outcome = r === null ? "skipped" : r.status === "stored" ? "imported" : r.status;
      if (r?.status !== "stored") unused.push(s.item.r2_key);
    });
    if (unused.length) await deps.deleteRaw(unused);
    // Count up to the first message that did not fit; the rest wait for more room.
    for (const e of group) {
      if (e.outcome === "full") {
        await deps.save(state);
        throw new MailboxFull();
      }
      count(folder, e);
    }
    await deps.save(state);
  };

  for (const folder of state.folders) {
    if (folder.finished) continue;
    if (overBudget()) return "more";
    const status = await client.examine(folder.name);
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
      if (overBudget()) return "more";
      const window = uids.slice(w, w + WINDOW);
      const metas = (await client.fetch(formatUidSet(window), { messageId: true })).sort((a, b) => a.uid - b.uid);
      const entries: Entry[] = metas.map((meta) => {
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
      });
      const existing = entries.length ? await deps.mailbox.importExisting(entries.map((e) => e.candidate)) : [];

      let group: Entry[] = [];
      let groupBytes = 0;
      let groupDownloads = 0;
      for (let k = 0; k < entries.length; k++) {
        const e = entries[k]!;
        if (existing[k]) {
          e.download = false;
          e.outcome = "duplicate";
        } else if ((e.meta.size ?? 0) > MAX_MESSAGE_BYTES || skipNext) {
          e.download = false;
          e.outcome = "skipped";
          if (skipNext) console.warn("import: skipping a message that stopped earlier runs", folder.display, e.meta.uid);
          skipNext = false;
        }
        if (!e.download && group.length === 0) {
          count(folder, e);
          continue;
        }
        group.push(e);
        if (e.download) {
          groupDownloads++;
          groupBytes += e.meta.size ?? 0;
        }
        if (groupDownloads >= deps.groupSize || groupBytes >= GROUP_BYTES) {
          if (overBudget()) return "more";
          await flush(folder, group);
          group = [];
          groupBytes = 0;
          groupDownloads = 0;
        }
      }
      if (group.length) {
        if (overBudget()) return "more";
        await flush(folder, group);
      }
      // UIDs in the window that no longer exist are passed over too.
      folder.last_uid = Math.max(folder.last_uid, window[window.length - 1]!);
      await deps.save(state);
    }
    folder.finished = true;
    folder.total = folder.done;
    await deps.save(state);
  }
  return "done";
}
