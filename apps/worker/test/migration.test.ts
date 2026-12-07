// Upgrading a Mailbox object's storage from an older schema version.

import { describe, expect, it } from "vitest";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { Mailbox } from "../src/mailbox/mailbox";

const ID = /^msg_[0-9a-z]{20}$/;

/** The tables that changed in version 2, as version 1 created them. */
const V1_TABLES = `
  DROP TABLE messages;
  DROP TABLE removed;
  DROP TABLE deliveries;
  DROP TABLE outbound;
  CREATE TABLE messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    folder_id INTEGER NOT NULL,
    uid INTEGER NOT NULL,
    modseq INTEGER NOT NULL,
    seen INTEGER NOT NULL DEFAULT 0,
    answered INTEGER NOT NULL DEFAULT 0,
    flagged INTEGER NOT NULL DEFAULT 0,
    deleted INTEGER NOT NULL DEFAULT 0,
    draft INTEGER NOT NULL DEFAULT 0,
    keywords TEXT NOT NULL DEFAULT '[]',
    received_at INTEGER NOT NULL,
    date INTEGER,
    size INTEGER NOT NULL,
    r2_key TEXT NOT NULL,
    header TEXT NOT NULL,
    structure TEXT NOT NULL,
    envelope TEXT NOT NULL,
    thread_id INTEGER NOT NULL DEFAULT 0,
    thread_subject TEXT NOT NULL DEFAULT '',
    message_id TEXT,
    in_reply_to TEXT,
    refs TEXT NOT NULL DEFAULT '[]',
    from_json TEXT,
    to_json TEXT NOT NULL DEFAULT '[]',
    cc_json TEXT NOT NULL DEFAULT '[]',
    subject TEXT NOT NULL DEFAULT '',
    snippet TEXT NOT NULL DEFAULT '',
    has_attachments INTEGER NOT NULL DEFAULT 0,
    UNIQUE (folder_id, uid)
  );
  CREATE INDEX messages_folder_time ON messages (folder_id, received_at DESC, id DESC);
  CREATE INDEX messages_modseq ON messages (modseq);
  CREATE INDEX messages_message_id ON messages (message_id);
  CREATE INDEX messages_thread ON messages (thread_id);
  CREATE INDEX messages_thread_subject ON messages (thread_subject);
  CREATE INDEX messages_r2_key ON messages (r2_key);
  CREATE TABLE removed (
    id INTEGER NOT NULL,
    folder_id INTEGER NOT NULL,
    uid INTEGER NOT NULL,
    modseq INTEGER NOT NULL,
    removed_at INTEGER NOT NULL
  );
  CREATE INDEX removed_modseq ON removed (modseq);
  CREATE TABLE deliveries (
    key TEXT PRIMARY KEY,
    message_id INTEGER,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE outbound (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    idempotency_key TEXT UNIQUE,
    subject TEXT NOT NULL,
    state TEXT NOT NULL,
    result TEXT,
    sent_message_id INTEGER,
    original_message_id TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
`;

describe("schema version 2", () => {
  it("gives the messages of a version 1 mailbox msg_ IDs, keeping threads, search and sent records", async () => {
    const stub = env.MAILBOX.getByName("mbx_migration");
    await runInDurableObject(stub, async (instance: Mailbox, state) => {
      const sql = state.storage.sql;
      const inbox = instance.getFolder("inbox").id;
      const archive = instance.getFolder("archive").id;
      sql.exec(V1_TABLES);
      // Message 4 started the thread of message 5, and was deleted since; so was message 3.
      for (const [id, uid, thread, subject, body] of [
        [1, 1, 1, "Plans", "see you there"],
        [2, 2, 1, "Re: Plans", "bring apples"],
        [5, 3, 4, "Re: Gone", "orphan"],
      ] as const) {
        sql.exec(
          `INSERT INTO messages (id, folder_id, uid, modseq, received_at, size, r2_key, header, structure, envelope, thread_id, subject)
           VALUES (?, ?, ?, 2, ?, 10, 'obj', '', '{}', '{}', ?, ?)`,
          id,
          inbox,
          uid,
          1000 + id,
          thread,
          subject,
        );
        sql.exec("INSERT INTO search (rowid, sender, recipients, subject, body) VALUES (?, '', '', ?, ?)", id, subject, body);
      }
      sql.exec("INSERT INTO removed (id, folder_id, uid, modseq, removed_at) VALUES (3, ?, 9, 3, 0)", inbox);
      sql.exec("INSERT INTO deliveries (key, message_id, created_at) VALUES ('k', 1, 0)");
      sql.exec(
        "INSERT INTO outbound (subject, state, sent_message_id, created_at, updated_at) VALUES ('Re: Plans', 'sent', 2, 0, 0)",
      );
      sql.exec("UPDATE meta SET value = 10 WHERE key = 'modseq'");
      sql.exec("UPDATE meta SET value = 1 WHERE key = 'schema_version'");

      (instance as unknown as { migrate(): void }).migrate();

      const list = instance.listMessages({ folder: "inbox" }).items;
      const bySubject = Object.fromEntries(list.map((m) => [m.subject, m]));
      const plans = bySubject["Plans"]!;
      const reply = bySubject["Re: Plans"]!;
      const orphan = bySubject["Re: Gone"]!;
      expect(list.map((m) => m.id)).toEqual([orphan.id, reply.id, plans.id]);
      for (const m of list) expect(m.id).toMatch(ID);
      expect(new Set(list.map((m) => m.id)).size).toBe(3);
      // UIDs do not change, so mail apps keep their caches.
      expect(list.map((m) => m.uid)).toEqual([3, 2, 1]);

      expect(plans.thread_id).toBe(plans.id);
      expect(reply.thread_id).toBe(plans.id);
      expect(orphan.thread_id).toMatch(ID);
      expect(instance.listMessages({ thread: orphan.thread_id }).items.map((m) => m.id)).toEqual([orphan.id]);

      expect(instance.search({ q: "apples" }).items.map((m) => m.id)).toEqual([reply.id]);
      expect(instance.listOutbound({}).items[0]!.sent_message_id).toBe(reply.id);
      expect(sql.exec("SELECT message_id FROM deliveries").one().message_id).toBe(plans.id);

      // Clients that synced before the upgrade hold old IDs: they must reload.
      expect(instance.changesSince(10).resync).toBe(true);
      expect(instance.changesSince(instance.usage().modseq).resync).toBe(false);

      // New rows after the upgrade get their own IDs and search entries.
      const copied = await instance.batch({ action: "copy", ids: [reply.id], to_folder_id: archive });
      expect(copied.items[0]!.new_id).toMatch(ID);
      expect(copied.items[0]!.new_id).not.toBe(reply.id);
      expect(instance.search({ q: "apples" }).items.map((m) => m.id).sort()).toEqual([reply.id, copied.items[0]!.new_id].sort());
    });
  });
});
