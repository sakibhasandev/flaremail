// What every part of a mailbox stands on: its database, its counters (`meta` in schema.ts), and
// the notices that tell open web inboxes something changed.

import { eq } from "drizzle-orm";
import type { LiveEvent } from "@flaremail/api";
import type { MailboxHost } from "../platform";
import { folders, meta } from "./schema";

export const DAY = 24 * 60 * 60 * 1000;

/** A mailbox's database, counters and live updates, shared by all its parts. */
export class MailboxStore {
  readonly db: MailboxHost["db"];

  constructor(private readonly host: MailboxHost) {
    this.db = host.db;
  }

  /** Runs a change to the database as one transaction: all of it, or none when it throws. */
  transaction<T>(change: () => T): T {
    return this.host.transaction(change);
  }

  /** A query's rows, read one at a time rather than all held at once. */
  rows<T extends Record<string, string | number | null>>(query: string): Iterable<T> {
    return this.host.rows<T>(query);
  }

  /** A counter or setting of the mailbox's own, by name. */
  meta(key: string): string | undefined {
    return this.db.select({ value: meta.value }).from(meta).where(eq(meta.key, key)).get()?.value;
  }

  setMeta(key: string, value: string | number): void {
    this.db
      .insert(meta)
      .values({ key, value: String(value) })
      .onConflictDoUpdate({ target: meta.key, set: { value: String(value) } })
      .run();
  }

  metaNumber(key: string): number {
    return Number(this.meta(key) ?? 0);
  }

  /** Counts one more change, and returns its modseq. Call inside the change's transaction. */
  nextModseq(): number {
    const next = this.metaNumber("modseq") + 1;
    this.setMeta("modseq", next);
    return next;
  }

  addStorage(delta: number): void {
    this.setMeta("storage_bytes", Math.max(0, this.metaNumber("storage_bytes") + delta));
  }

  nextUidValidity(): number {
    const next = Math.max(Math.floor(Date.now() / 1000), this.metaNumber("last_uid_validity") + 1);
    this.setMeta("last_uid_validity", next);
    return next;
  }

  /** The first `LiveEvent` a newly opened socket is sent. */
  greeting(): string {
    const hello: LiveEvent = { type: "hello", modseq: this.metaNumber("modseq") };
    return JSON.stringify(hello);
  }

  /** Tells the open web inboxes which folders changed. Call after the transaction commits. */
  notify(folderIds: Iterable<number>, foldersChanged = false): void {
    if (this.host.live.count() === 0) return;
    const event: LiveEvent = {
      type: "changed",
      modseq: this.metaNumber("modseq"),
      folder_ids: [...new Set(folderIds)],
      folders_changed: foldersChanged,
    };
    this.host.live.send(JSON.stringify(event));
  }

  /** Records that a folder's mail changed at `modseq`. */
  touchFolder(folderId: number, modseq: number): void {
    this.db.update(folders).set({ highest_modseq: modseq }).where(eq(folders.id, folderId)).run();
  }
}
