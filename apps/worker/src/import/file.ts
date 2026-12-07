// Messages uploaded one at a time from export files: .mbox files from
// Google Takeout, Thunderbird or Apple Mail, and .eml files. The browser
// splits the file; this decides where each message goes and how it is
// flagged.

import { getHeader, type HeaderField } from "../mail/mime";
import type { ImportFolder } from "../mailbox/types";
import { takeoutPlacement } from "./mapping";

const CR = 0x0d;
const LF = 0x0a;

/** Gives every bare LF a CR, as RFC 5322 and mail apps expect. Most exports use bare LFs. */
export function toCrlf(raw: Uint8Array): Uint8Array {
  let bare = 0;
  for (let i = 0; i < raw.length; i++) if (raw[i] === LF && (i === 0 || raw[i - 1] !== CR)) bare++;
  if (bare === 0) return raw;
  const out = new Uint8Array(raw.length + bare);
  let j = 0;
  for (let i = 0; i < raw.length; i++) {
    const b = raw[i]!;
    if (b === LF && (i === 0 || raw[i - 1] !== CR)) out[j++] = CR;
    out[j++] = b;
  }
  return out;
}

/** Read and starred state from the headers mail programs write into mbox files. */
function statusFlags(fields: HeaderField[]): string[] | null {
  const mozilla = getHeader(fields, "x-mozilla-status");
  if (mozilla && /^[0-9a-f]{1,4}$/i.test(mozilla.trim())) {
    // Thunderbird: 0x1 read, 0x2 replied, 0x4 starred.
    const bits = parseInt(mozilla.trim(), 16);
    const flags: string[] = [];
    if (bits & 0x1) flags.push("\\Seen");
    if (bits & 0x2) flags.push("\\Answered");
    if (bits & 0x4) flags.push("\\Flagged");
    return flags;
  }
  const status = getHeader(fields, "status");
  const xStatus = getHeader(fields, "x-status");
  if (status === null && xStatus === null) return null;
  // The traditional mbox headers: Status R (read), X-Status A (answered), F (flagged), T (draft).
  const flags: string[] = [];
  if (status?.includes("R")) flags.push("\\Seen");
  if (xStatus?.includes("A")) flags.push("\\Answered");
  if (xStatus?.includes("F")) flags.push("\\Flagged");
  if (xStatus?.includes("T")) flags.push("\\Draft");
  return flags;
}

/**
 * Where a message from a file goes. Google Takeout's `X-Gmail-Labels` picks
 * the folder and flags; otherwise the folder the person chose, with read
 * state from the file's status headers, or read when it has none (old mail
 * arriving unread helps nobody).
 */
export function filePlacement(fields: HeaderField[], chosen: ImportFolder): { folder: ImportFolder; flags: string[] } {
  const labels = getHeader(fields, "x-gmail-labels");
  if (labels !== null) return takeoutPlacement(labels);
  const flags = statusFlags(fields) ?? ["\\Seen"];
  if ("role" in chosen && chosen.role === "drafts" && !flags.includes("\\Draft")) flags.push("\\Draft");
  return { folder: chosen, flags };
}
