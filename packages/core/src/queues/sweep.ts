// Daily maintenance: deletes R2 objects that no index row points at. They
// are left behind when a delivery fails after the object was written.

import type { FileList, Platform } from "../platform";
import { allMailboxIds, getSetting, pruneThrottle, setSetting } from "../directory/directory";

const MIN_AGE = 24 * 60 * 60 * 1000;
const PAGES_PER_RUN = 10;

/** The keys of objects old enough that no delivery is still writing them, by the mailbox in their key. */
function oldKeysByMailbox(files: FileList["files"]): Map<string, string[]> {
  const byMailbox = new Map<string, string[]>();
  for (const obj of files) {
    if (Date.now() - obj.uploaded.getTime() < MIN_AGE) continue;
    const mailboxId = obj.key.split("/")[1];
    if (!mailboxId) continue;
    byMailbox.set(mailboxId, [...(byMailbox.get(mailboxId) ?? []), obj.key]);
  }
  return byMailbox;
}

/**
 * Deletes a mailbox's objects that none of its index rows point at, all of them for a mailbox
 * that is gone. Returns how many. A mailbox that cannot say which it uses keeps them all: the
 * rest of the page, and the mailboxes after it, are still swept.
 */
async function deleteOrphans(env: Platform, known: Set<string>, mailboxId: string, keys: string[]): Promise<number> {
  let orphans = keys;
  if (known.has(mailboxId)) {
    let referenced: Set<string>;
    try {
      referenced = new Set(await env.mailboxes.get(mailboxId).referencedKeys(keys));
    } catch (err) {
      console.warn("sweep: could not ask a mailbox which objects it uses; they are kept", mailboxId, err);
      return 0;
    }
    orphans = keys.filter((k) => !referenced.has(k));
  }
  if (orphans.length) await env.files.delete(orphans);
  return orphans.length;
}

export async function sweep(env: Platform): Promise<{ checked: number; deleted: number }> {
  await pruneThrottle(env.db, 24 * 60 * 60 * 1000);
  let cursor = (await getSetting(env.db, "sweep_cursor")) || undefined;
  let checked = 0;
  let deleted = 0;
  const known = new Set(await allMailboxIds(env.db));
  for (let page = 0; page < PAGES_PER_RUN; page++) {
    const list = await env.files.list({ prefix: "mailboxes/", cursor, limit: 1000 });
    for (const [mailboxId, keys] of oldKeysByMailbox(list.files)) {
      checked += keys.length;
      deleted += await deleteOrphans(env, known, mailboxId, keys);
    }
    cursor = list.cursor;
    // After each page, so a run that fails further on does not start the next one at the same page.
    await setSetting(env.db, "sweep_cursor", cursor ?? "");
    if (!cursor) break;
  }
  return { checked, deleted };
}
