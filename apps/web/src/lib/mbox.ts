// Reads mail export files in the browser, one message at a time, so a file
// of many gigabytes (a Google Takeout export, say) is never held in memory.
//
// An mbox file is messages one after another, each starting with a
// "From " line (the From_ line) after a blank line. Lines in a message that
// would look like one are written with a ">" in front, which is removed here
// (the mboxrd convention that Google, Thunderbird and Apple Mail follow).

const LF = 0x0a;
const CR = 0x0d;
const FROM = [0x46, 0x72, 0x6f, 0x6d, 0x20]; // "From "

export type MboxItem =
  | { kind: "message"; raw: Uint8Array; receivedAt: number | null }
  | { kind: "too_large" };

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/**
 * The time on a From_ line, such as `From 17… Wed Mar 01 12:00:00 +0000 2023`
 * (Takeout) or `From - Mon Jan  1 00:00:00 2018` (Thunderbird, in UTC).
 */
export function fromLineDate(line: string): number | null {
  const m = /(\w{3})\s+(\d{1,2})\s+(\d{2}):(\d{2}):(\d{2})(?:\s+([+-]\d{4}))?\s+(\d{4})\s*$/.exec(line);
  if (!m) return null;
  const month = MONTHS.indexOf(m[1]!.toLowerCase());
  if (month < 0) return null;
  let time = Date.UTC(Number(m[7]), month, Number(m[2]), Number(m[3]), Number(m[4]), Number(m[5]));
  if (m[6]) {
    const sign = m[6].startsWith("-") ? -1 : 1;
    time -= sign * (Number(m[6].slice(1, 3)) * 60 + Number(m[6].slice(3, 5))) * 60_000;
  }
  return Number.isFinite(time) ? time : null;
}

function startsWithFrom(line: Uint8Array, offset = 0): boolean {
  if (line.length < offset + FROM.length) return false;
  for (let i = 0; i < FROM.length; i++) if (line[offset + i] !== FROM[i]) return false;
  return true;
}

function isBlank(line: Uint8Array): boolean {
  return line.length === 0 || (line.length === 1 && line[0] === LF) || (line.length === 2 && line[0] === CR && line[1] === LF);
}

function concat(chunks: Uint8Array[], size: number): Uint8Array {
  const out = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}

/** A From_ line: "From " after a blank line, with a time on it (so a stray "From " in a body is not one). */
function isSeparator(line: Uint8Array, afterBlank: boolean): string | null {
  if (!afterBlank || !startsWithFrom(line)) return null;
  const text = new TextDecoder().decode(line.subarray(0, Math.min(line.length, 200)));
  return /\d{1,2}:\d{2}:\d{2}/.test(text) ? text.trim() : null;
}

/** A chunk's complete lines, each with its line end, and what is left after the last one. */
function splitLines(chunk: Uint8Array): [Uint8Array[], Uint8Array | null] {
  const lines: Uint8Array[] = [];
  let start = 0;
  for (let end = chunk.indexOf(LF); end >= 0; end = chunk.indexOf(LF, start)) {
    lines.push(chunk.subarray(start, end + 1));
    start = end + 1;
  }
  return [lines, start < chunk.length ? chunk.slice(start) : null];
}

/**
 * Yields the messages in an mbox file. `onProgress` is told how many bytes
 * have been read. Messages over `maxBytes` are reported but not kept.
 */
export async function* readMbox(file: Blob, maxBytes: number, onProgress?: (bytesRead: number) => void): AsyncGenerator<MboxItem> {
  const reader = file.stream().getReader();
  let carry: Uint8Array | null = null;
  let bytesRead = 0;
  let current: Uint8Array[] | null = null;
  let currentSize = 0;
  let tooLarge = false;
  let receivedAt: number | null = null;
  let afterBlank = true;
  let pendingBlank: Uint8Array | null = null;

  const finish = (): MboxItem | null => {
    if (current === null) return null;
    const wasTooLarge = tooLarge;
    const raw = wasTooLarge ? null : concat(current, currentSize);
    current = null;
    currentSize = 0;
    tooLarge = false;
    if (raw === null) return { kind: "too_large" };
    // Nothing between two From_ lines.
    if (raw.length === 0) return null;
    return { kind: "message", raw, receivedAt };
  };

  const append = (bytes: Uint8Array) => {
    if (current === null) {
      // Text before the first From_ line: treat the file as one message.
      current = [];
      receivedAt = null;
    }
    if (tooLarge) return;
    currentSize += bytes.length;
    if (currentSize > maxBytes) {
      tooLarge = true;
      current = [];
      return;
    }
    current.push(bytes);
  };

  /** Handles one line, with its line end. Returns a finished message, if the line starts a new one. */
  const line = (bytes: Uint8Array): MboxItem | null => {
    const separator = isSeparator(bytes, afterBlank);
    if (separator !== null) {
      // The blank line before a From_ line belongs to the file, not the message.
      pendingBlank = null;
      const done = finish();
      current = [];
      currentSize = 0;
      receivedAt = fromLineDate(separator);
      afterBlank = false;
      return done;
    }
    if (pendingBlank) {
      append(pendingBlank);
      pendingBlank = null;
    }
    const blank = isBlank(bytes);
    if (blank) {
      pendingBlank = bytes;
    } else {
      // mboxrd: ">From ", ">>From " … lose one ">".
      let i = 0;
      while (i < bytes.length && bytes[i] === 0x3e) i++;
      append(i > 0 && startsWithFrom(bytes, i) ? bytes.subarray(1) : bytes);
    }
    afterBlank = blank;
    return null;
  };

  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      bytesRead += value.length;
      const [lines, rest] = splitLines(carry ? concat([carry, value], carry.length + value.length) : value);
      carry = rest;
      for (const bytes of lines) {
        const item = line(bytes);
        if (item) yield item;
      }
      onProgress?.(bytesRead);
    }
  } finally {
    // Also runs when the reader of this generator stops early.
    void reader.cancel().catch(() => {});
  }
  // The last line, without a line end.
  if (carry) {
    const item = line(carry);
    if (item) yield item;
  }
  // A blank line at the very end belongs to the file.
  pendingBlank = null;
  const last = finish();
  if (last) yield last;
}

/** Whether a file looks like an mbox file rather than a single message. */
export async function looksLikeMbox(file: Blob): Promise<boolean> {
  const head = new Uint8Array(await file.slice(0, 5).arrayBuffer());
  return startsWithFrom(head);
}
