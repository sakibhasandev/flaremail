// Imports export files from the browser: reads each file message by message
// and uploads the messages a few at a time to
// POST /v1/mailboxes/{mailbox}/imports/messages.
//
// The server recognizes a message it already has, so starting again is
// always safe. To save uploading a large file again, the browser also
// remembers how far it got in each file and starts from there.

import { MAX_MESSAGE_BYTES, type ImportMessageResult } from "@flaremail/api";
import { ApiError, api } from "./api";
import { mbPath } from "./queries";
import { looksLikeMbox, readMbox, type MboxItem } from "./mbox";

export interface FileImportProgress {
  /** The file being read, and its place in the list. */
  file: string;
  fileIndex: number;
  fileCount: number;
  /** Bytes read across all files, out of their total. */
  bytesRead: number;
  bytesTotal: number;
  imported: number;
  /** Already in the mailbox, so not stored again. */
  duplicates: number;
  /** Over 25 MiB, or refused as not a message. */
  skipped: number;
  /** Messages passed over because an earlier import of the same file got that far. */
  resumed: number;
}

/** Where messages without Google Takeout labels go: a folder ID or role, or a folder by name. */
export type FileImportTarget = { folder: string } | { folder_name: string };

const PARALLEL = 4;
const RETRIES = 3;

function resumeKey(mailboxId: string, file: File): string {
  return `flaremail.import.${mailboxId}.${file.name}.${file.size}.${file.lastModified}`;
}

async function* messagesOf(file: File, onBytes: (n: number) => void): AsyncGenerator<MboxItem> {
  if (await looksLikeMbox(file)) {
    yield* readMbox(file, MAX_MESSAGE_BYTES, onBytes);
    return;
  }
  // A single message, such as an .eml file.
  onBytes(file.size);
  if (file.size > MAX_MESSAGE_BYTES) yield { kind: "too_large" };
  else yield { kind: "message", raw: new Uint8Array(await file.arrayBuffer()), receivedAt: null };
}

async function upload(
  mailboxId: string,
  raw: Uint8Array,
  receivedAt: number | null,
  target: FileImportTarget,
  signal: AbortSignal,
): Promise<ImportMessageResult["status"] | "skipped"> {
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await api<ImportMessageResult>(`${mbPath(mailboxId)}/imports/messages`, {
        method: "POST",
        query: { ...target, received_at: receivedAt ?? undefined },
        body: new Blob([raw as Uint8Array<ArrayBuffer>], { type: "message/rfc822" }),
        headers: { "Content-Type": "message/rfc822" },
        signal,
      });
      return res.status;
    } catch (err) {
      if (signal.aborted) throw err;
      if (err instanceof ApiError) {
        // Not a message flaremail can read, or too large: skip it, keep going.
        if (err.status === 400 || err.status === 413) return "skipped";
        // The mailbox is full, or the person may not import here: stop.
        if (err.status !== 0 && err.status < 500 && err.status !== 429) throw err;
      }
      if (attempt >= RETRIES) throw err;
      await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt));
    }
  }
}

/**
 * Imports the files into a mailbox. Resolves when every file is done or
 * the signal aborts; rejects when the server refuses to go on, such as
 * when the mailbox is full.
 */
export async function importFiles(opts: {
  mailboxId: string;
  files: File[];
  target: FileImportTarget;
  signal: AbortSignal;
  onProgress: (p: FileImportProgress) => void;
}): Promise<FileImportProgress> {
  const { mailboxId, files, target, signal } = opts;
  const progress: FileImportProgress = {
    file: files[0]?.name ?? "",
    fileIndex: 0,
    fileCount: files.length,
    bytesRead: 0,
    bytesTotal: files.reduce((n, f) => n + f.size, 0),
    imported: 0,
    duplicates: 0,
    skipped: 0,
    resumed: 0,
  };
  let last = 0;
  const report = (force = false) => {
    const now = Date.now();
    if (force || now - last > 200) {
      last = now;
      opts.onProgress({ ...progress });
    }
  };

  let bytesBefore = 0;
  for (const [fileIndex, file] of files.entries()) {
    if (signal.aborted) break;
    progress.file = file.name;
    progress.fileIndex = fileIndex;
    const key = resumeKey(mailboxId, file);
    const resumeFrom = Number(localStorage.getItem(key) ?? 0) || 0;
    // Messages up to `contiguous` are all done; finished ones above it wait in `finished`.
    let contiguous = resumeFrom;
    const finished = new Set<number>();
    const markDone = (index: number) => {
      finished.add(index);
      while (finished.delete(contiguous)) contiguous++;
      localStorage.setItem(key, String(contiguous));
    };

    const inFlight = new Set<Promise<void>>();
    let failure: unknown = null;
    let index = 0;
    for await (const item of messagesOf(file, (n) => {
      progress.bytesRead = bytesBefore + n;
      report();
    })) {
      if (signal.aborted || failure) break;
      const i = index++;
      if (i < resumeFrom) {
        progress.resumed++;
        continue;
      }
      if (item.kind === "too_large") {
        progress.skipped++;
        markDone(i);
        continue;
      }
      while (inFlight.size >= PARALLEL) await Promise.race(inFlight);
      if (failure) break;
      const task: Promise<void> = upload(mailboxId, item.raw, item.receivedAt, target, signal)
        .then((status) => {
          if (status === "stored") progress.imported++;
          else if (status === "duplicate") progress.duplicates++;
          else progress.skipped++;
          markDone(i);
          report();
        })
        .catch((err: unknown) => {
          failure ??= err;
        })
        .finally(() => inFlight.delete(task));
      inFlight.add(task);
    }
    await Promise.all(inFlight);
    if (failure && !signal.aborted) {
      report(true);
      throw failure;
    }
    if (signal.aborted) break;
    localStorage.removeItem(key);
    bytesBefore += file.size;
    progress.bytesRead = bytesBefore;
  }
  report(true);
  return progress;
}
