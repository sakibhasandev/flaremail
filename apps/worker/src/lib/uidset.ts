// IMAP sequence sets of UIDs, such as `1:5,7,9:*`.

export type UidRange = [number, number];

/**
 * Parses a UID set. `*` stands for `maxUid`, the largest UID in the folder.
 * Returns null when the text is not a valid set.
 */
export function parseUidSet(text: string, maxUid: number): UidRange[] | null {
  if (!text.trim()) return [];
  const ranges: UidRange[] = [];
  for (const piece of text.split(",")) {
    const m = /^\s*(\d+|\*)(?::(\d+|\*))?\s*$/.exec(piece);
    if (!m) return null;
    const a = m[1] === "*" ? maxUid : Number(m[1]);
    const b = m[2] === undefined ? a : m[2] === "*" ? maxUid : Number(m[2]);
    if (!Number.isSafeInteger(a) || !Number.isSafeInteger(b)) return null;
    ranges.push(a <= b ? [a, b] : [b, a]);
  }
  return normalizeRanges(ranges);
}

export function normalizeRanges(ranges: UidRange[]): UidRange[] {
  const sorted = [...ranges].sort((x, y) => x[0] - y[0]);
  const out: UidRange[] = [];
  for (const r of sorted) {
    const last = out[out.length - 1];
    if (last && r[0] <= last[1] + 1) last[1] = Math.max(last[1], r[1]);
    else out.push([r[0], r[1]]);
  }
  return out;
}

export function inRanges(uid: number, ranges: UidRange[]): boolean {
  for (const [a, b] of ranges) if (uid >= a && uid <= b) return true;
  return false;
}

/** Formats ascending UIDs as a compact set. */
export function formatUidSet(uids: number[]): string {
  const parts: string[] = [];
  let start = -1;
  let prev = -1;
  for (const uid of uids) {
    if (start < 0) {
      start = prev = uid;
    } else if (uid === prev + 1) {
      prev = uid;
    } else {
      parts.push(start === prev ? `${start}` : `${start}:${prev}`);
      start = prev = uid;
    }
  }
  if (start >= 0) parts.push(start === prev ? `${start}` : `${start}:${prev}`);
  return parts.join(",");
}
