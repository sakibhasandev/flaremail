// Daily maintenance: deletes R2 objects that no index row points at. They
// are left behind when a delivery fails after the object was written.

import { mailboxStub, type AppEnv } from "../env";
import { db } from "../directory/db";
import { allMailboxIds, getSetting, pruneThrottle, setSetting } from "../directory/directory";

const MIN_AGE = 24 * 60 * 60 * 1000;
const PAGES_PER_RUN = 10;

/** The keys of objects old enough that no delivery is still writing them, by the mailbox in their key. */
function oldKeysByMailbox(objects: R2Object[]): Map<string, string[]> {
  const byMailbox = new Map<string, string[]>();
  for (const obj of objects) {
    if (Date.now() - obj.uploaded.getTime() < MIN_AGE) continue;
    const mailboxId = obj.key.split("/")[1];
    if (!mailboxId) continue;
    byMailbox.set(mailboxId, [...(byMailbox.get(mailboxId) ?? []), obj.key]);
  }
  return byMailbox;
}

/** Deletes a mailbox's objects that none of its index rows point at, all of them for a mailbox that is gone. Returns how many. */
async function deleteOrphans(env: AppEnv, known: Set<string>, mailboxId: string, keys: string[]): Promise<number> {
  let orphans = keys;
  if (known.has(mailboxId)) {
    const referenced = new Set(await mailboxStub(env, mailboxId).referencedKeys(keys));
    orphans = keys.filter((k) => !referenced.has(k));
  }
  if (orphans.length) await env.MESSAGES.delete(orphans);
  return orphans.length;
}

export async function sweep(env: AppEnv): Promise<{ checked: number; deleted: number }> {
  await pruneThrottle(db(env), 24 * 60 * 60 * 1000);
  let cursor = (await getSetting(db(env), "sweep_cursor")) || undefined;
  let checked = 0;
  let deleted = 0;
  const known = new Set(await allMailboxIds(db(env)));
  for (let page = 0; page < PAGES_PER_RUN; page++) {
    const list = await env.MESSAGES.list({ prefix: "mailboxes/", cursor, limit: 1000 });
    for (const [mailboxId, keys] of oldKeysByMailbox(list.objects)) {
      checked += keys.length;
      deleted += await deleteOrphans(env, known, mailboxId, keys);
    }
    cursor = list.truncated ? list.cursor : undefined;
    if (!cursor) break;
  }
  await setSetting(db(env), "sweep_cursor", cursor ?? "");
  return { checked, deleted };
}
