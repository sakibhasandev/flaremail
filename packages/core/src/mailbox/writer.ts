// Puts a message in the mailbox: its row, its conversation, its search entry and its contacts.
// Mail that arrives, is appended or is imported all goes through here.

import { and, desc, eq, gt, inArray } from "drizzle-orm";
import type { MessageAi } from "@flaremail/api";
import { randomId } from "../lib/crypto";
import { categorize } from "../mail/categories";
import { flattenAddresses } from "../mail/mime";
import { contactSightings, type ContactBook } from "./contacts";
import { flagsToColumns } from "./flags";
import type { FolderRow } from "./rows";
import { folders, messages, outbound, outboundRefs } from "./schema";
import { search } from "./search";
import { DAY, type MailboxStore } from "./store";
import type { IndexFields, StoredObject } from "./types";

/** Subject with reply and forward prefixes removed, used to group replies that lack References. */
export function threadSubject(subject: string): string {
  return subject
    .replace(/^\s*((re|fwd?|aw|sv|antw|tr|rv)(\[\d+\])?\s*:\s*)+/i, "")
    .trim()
    .toLowerCase();
}

/** Inserts messages. */
export class MessageWriter {
  private readonly db: MailboxStore["db"];

  constructor(
    private readonly store: MailboxStore,
    private readonly people: ContactBook,
  ) {
    this.db = store.db;
  }

  private threadFor(index: IndexFields, subjectKey: string): string | null {
    const ids = [...new Set([...index.references.slice(-20), index.in_reply_to].filter((x): x is string => !!x))];
    if (ids.length) {
      const hit = this.db
        .select({ thread_id: messages.thread_id })
        .from(messages)
        .where(inArray(messages.message_id, ids))
        .orderBy(desc(messages.seq))
        .limit(1)
        .get();
      if (hit) return hit.thread_id;
      // Email Sending gives what it sends its own Message-ID, which Sent copies saved before it was kept do not carry.
      const sent = this.db
        .select({ thread_id: messages.thread_id })
        .from(outboundRefs)
        .innerJoin(outbound, eq(outbound.id, outboundRefs.outbound_id))
        .innerJoin(messages, eq(messages.id, outbound.sent_message_id))
        .where(inArray(outboundRefs.cloudflare_message_id, ids))
        .orderBy(desc(messages.seq))
        .limit(1)
        .get();
      if (sent) return sent.thread_id;
    }
    if (index.message_id) {
      // A reply that arrived before this message names it.
      const hit = this.db
        .select({ thread_id: messages.thread_id })
        .from(messages)
        .where(eq(messages.in_reply_to, index.message_id))
        .orderBy(desc(messages.seq))
        .limit(1)
        .get();
      if (hit) return hit.thread_id;
    }
    if (subjectKey && subjectKey !== index.subject.trim().toLowerCase()) {
      const hit = this.db
        .select({ thread_id: messages.thread_id })
        .from(messages)
        .where(and(eq(messages.thread_subject, subjectKey), gt(messages.received_at, Date.now() - 30 * DAY)))
        .orderBy(desc(messages.seq))
        .limit(1)
        .get();
      if (hit) return hit.thread_id;
    }
    return null;
  }

  /** Inserts a message row and its search entry, and returns its ID, UID and `seq`. Call inside a transaction. */
  insert(
    folder: FolderRow,
    obj: StoredObject,
    flags: string[],
    modseq: number,
    ai: MessageAi | null = null,
  ): { id: string; uid: number; seq: number } {
    const uid = folder.uid_next;
    const subjectKey = threadSubject(obj.index.subject);
    const id = randomId("msg");
    // A message that starts a conversation names the thread.
    const thread = this.threadFor(obj.index, subjectKey) ?? id;
    const { seq } = this.db
      .insert(messages)
      .values({
        id,
        folder_id: folder.id,
        uid,
        modseq,
        ...flagsToColumns(flags),
        received_at: obj.received_at,
        date: obj.index.date,
        size: obj.size,
        r2_key: obj.r2_key,
        header: obj.index.header,
        structure: JSON.stringify(obj.index.structure),
        envelope: JSON.stringify(obj.index.envelope),
        thread_id: thread,
        thread_subject: subjectKey,
        message_id: obj.index.message_id,
        in_reply_to: obj.index.in_reply_to,
        refs: JSON.stringify(obj.index.references),
        from_json: obj.index.from ? JSON.stringify(obj.index.from) : null,
        to_json: JSON.stringify(obj.index.to),
        cc_json: JSON.stringify(obj.index.cc),
        subject: obj.index.subject,
        snippet: obj.index.snippet,
        has_attachments: obj.index.has_attachments ? 1 : 0,
        category:
          categorize({ header: obj.index.header, from: obj.index.from?.address ?? null, subject: obj.index.subject }) ??
          (ai?.tab?.applied && ai.tab.verdict !== "primary" ? ai.tab.verdict : null),
        ai,
      })
      .returning({ seq: messages.seq })
      .get();
    this.db.insert(search).values({ rowid: seq, ...obj.search }).run();
    this.db
      .update(folders)
      .set({ uid_next: uid + 1, highest_modseq: modseq })
      .where(eq(folders.id, folder.id))
      .run();
    folder.uid_next = uid + 1;
    this.store.addStorage(obj.size);
    const { from, to, cc, envelope } = obj.index;
    this.people.note(contactSightings(folder.role, { from, to, cc, bcc: flattenAddresses(envelope.bcc) }), obj.received_at);
    return { id, uid, seq };
  }
}
