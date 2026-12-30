// The tables in each Mailbox object's own SQLite database. The full-text
// index, `search`, is an FTS5 virtual table, which Drizzle cannot declare: a
// hand-written migration creates it, and `search.ts` describes it for queries.
// `pnpm --filter @flaremail/core db:generate` writes a migration to
// migrations/mailbox after a change here; each mailbox applies it when it
// next runs.

import { sql } from "drizzle-orm";
import { customType, index, integer, primaryKey, sqliteTable, text, unique } from "drizzle-orm/sqlite-core";
import type { AssistantStep, Category, DeliveryStatus, FilterActions, FilterConditions, FolderRole, MessageAi, SenderAction } from "@flaremail/api";
import type { AiAnswerContent } from "./types";

/** Counters and markers: modseq, storage_bytes, tombstone_floor and the like. */
export const meta = sqliteTable("meta", {
  key: text().primaryKey(),
  value: text().notNull(),
});

export const folders = sqliteTable("folders", {
  id: integer().primaryKey({ autoIncrement: true }),
  name: text().notNull().unique(),
  role: text().$type<FolderRole>().unique(),
  uid_validity: integer().notNull(),
  uid_next: integer().notNull().default(1),
  highest_modseq: integer().notNull().default(0),
  subscribed: integer().notNull().default(1),
  created_at: integer().notNull(),
});

/**
 * `id` is the message's public ID. `seq` numbers rows in the order they were
 * stored: it is the search index's rowid and breaks ties in time order.
 */
export const messages = sqliteTable(
  "messages",
  {
    seq: integer().primaryKey({ autoIncrement: true }),
    id: text().notNull().unique(),
    folder_id: integer().notNull(),
    uid: integer().notNull(),
    modseq: integer().notNull(),
    seen: integer().notNull().default(0),
    answered: integer().notNull().default(0),
    flagged: integer().notNull().default(0),
    deleted: integer().notNull().default(0),
    draft: integer().notNull().default(0),
    keywords: text().notNull().default("[]"),
    received_at: integer().notNull(),
    date: integer(),
    size: integer().notNull(),
    r2_key: text().notNull(),
    header: text().notNull(),
    structure: text().notNull(),
    envelope: text().notNull(),
    thread_id: text().notNull(),
    thread_subject: text().notNull().default(""),
    message_id: text(),
    in_reply_to: text(),
    refs: text().notNull().default("[]"),
    from_json: text(),
    to_json: text().notNull().default("[]"),
    cc_json: text().notNull().default("[]"),
    subject: text().notNull().default(""),
    snippet: text().notNull().default(""),
    has_attachments: integer().notNull().default(0),
    category: text().$type<Category>(),
    /** What the mailbox's AI features worked out when the message arrived; null when none ran. */
    ai: text({ mode: "json" }).$type<MessageAi>(),
  },
  (t) => [
    unique("messages_folder_uid").on(t.folder_id, t.uid),
    index("messages_folder_time").on(t.folder_id, sql`${t.received_at} DESC`, sql`${t.seq} DESC`),
    // Inbox tabs list one folder's mail in some categories, newest first.
    index("messages_folder_category").on(t.folder_id, t.category, sql`${t.received_at} DESC`, sql`${t.seq} DESC`),
    index("messages_modseq").on(t.modseq),
    // With the folder, so "this Message-ID in this folder" (an import's duplicate check) does
    // not fall back to scanning the folder.
    index("messages_message_folder").on(t.message_id, t.folder_id),
    // Threading a new message under a reply that arrived before it.
    index("messages_in_reply_to").on(t.in_reply_to),
    index("messages_thread").on(t.thread_id),
    index("messages_thread_subject").on(t.thread_subject),
    index("messages_r2_key").on(t.r2_key),
  ],
);

/** Removal records, so a client that synced before can learn what went away. */
export const removed = sqliteTable(
  "removed",
  {
    id: text().notNull(),
    folder_id: integer().notNull(),
    uid: integer().notNull(),
    modseq: integer().notNull(),
    removed_at: integer().notNull(),
  },
  (t) => [index("removed_modseq").on(t.modseq)],
);

/** Deliveries already stored, by dedupe key, so a retried delivery is not stored twice. */
export const deliveries = sqliteTable("deliveries", {
  key: text().primaryKey(),
  message_id: text(),
  created_at: integer().notNull(),
});

/**
 * Messages already imported, by where they came from (such as a Gmail message
 * ID, or a hash of a file's message). Unlike `deliveries` these are kept for
 * good, so an import run again, even much later, skips them, including ones
 * deleted since.
 */
export const imported = sqliteTable("imported", {
  key: text().primaryKey(),
  message_id: text(),
  created_at: integer().notNull(),
});

/**
 * A vector of 32-bit floats, stored as a BLOB of 4 bytes a number. Drizzle's own
 * blob column needs Node's Buffer, which the Worker runs without.
 */
const float32Blob = customType<{ data: Float32Array; driverData: ArrayBuffer }>({
  dataType: () => "blob",
  toDriver: (v) => v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength) as ArrayBuffer,
  fromDriver: (v) => new Float32Array(v),
});

/**
 * Mail that people moved into or out of Junk while the spam filter was on, kept
 * as examples for it to learn from (docs/ai-features.md, 4.2): the newest 500
 * labelled `spam` and the newest 500 labelled `ham`. The queue fills in `vector`,
 * the message's embedding, by `model`, which tells vectors from a model since
 * replaced apart. An example outlives its message, so the filter still knows a
 * campaign after Junk is emptied; turning the filter off deletes them all.
 */
export const spamExamples = sqliteTable("spam_examples", {
  message_id: text().primaryKey(),
  label: text().$type<"spam" | "ham">().notNull(),
  labeled_at: integer().notNull(),
  model: text(),
  vector: float32Blob(),
});

/**
 * What the writing model made for someone who asked (docs/ai-features.md, 4.5 and 4.6):
 * a conversation's `summary`, keyed by thread ID, and a message's suggested `replies`,
 * keyed by message ID. `covers` names the messages it was made from (their `seq`s), so
 * a summary is made again once the conversation changes. Deleting a message deletes
 * what was made from it; the daily alarm deletes what is older than 30 days, and
 * turning the feature off deletes it all.
 */
export const aiAnswers = sqliteTable(
  "ai_answers",
  {
    kind: text().$type<"summary" | "replies">().notNull(),
    key: text().notNull(),
    covers: text().notNull(),
    content: text({ mode: "json" }).$type<AiAnswerContent>().notNull(),
    created_at: integer().notNull(),
  },
  (t) => [primaryKey({ columns: [t.kind, t.key] }), index("ai_answers_created").on(t.created_at)],
);

/**
 * Conversations with Ask your inbox (docs/ai-features.md, 4.10), each belonging to the person who
 * started it, by their user ID: the ID is the client's, so two people's can be the same. The
 * daily alarm deletes those not added to for 30 days; turning the feature off, or the person
 * losing access to the mailbox, deletes them too.
 */
export const assistantConversations = sqliteTable(
  "assistant_conversations",
  {
    user_id: text().notNull(),
    id: text().notNull(),
    title: text().notNull(),
    created_at: integer().notNull(),
    updated_at: integer().notNull(),
  },
  (t) => [primaryKey({ columns: [t.user_id, t.id] }), index("assistant_conversations_updated").on(t.updated_at)],
);

/** Questions and answers in Ask your inbox's conversations, in the order they were asked. */
export const assistantMessages = sqliteTable(
  "assistant_messages",
  {
    seq: integer().primaryKey({ autoIncrement: true }),
    user_id: text().notNull(),
    conversation_id: text().notNull(),
    id: text().notNull(),
    role: text().$type<"user" | "assistant">().notNull(),
    text: text().notNull(),
    steps: text({ mode: "json" }).$type<AssistantStep[]>().notNull(),
    created_at: integer().notNull(),
  },
  (t) => [index("assistant_messages_conversation").on(t.user_id, t.conversation_id, t.seq)],
);

/**
 * Messages deleted since their vector went into the mailbox's search index (docs/ai-features.md,
 * 4.9), for the queue to delete from Vectorize. Turning search by meaning off empties it, as the
 * whole index goes then.
 */
export const searchIndexDeletes = sqliteTable("search_index_deletes", {
  message_id: text().primaryKey(),
});

/**
 * People the mailbox wrote to or heard from, kept from its mail as it is stored, to
 * suggest as recipients (`Contact` in the API). A mailbox made before this table builds
 * it from its mail the first time it is read; meta `contacts_version` records that.
 * Deleting mail leaves its contacts.
 */
export const contacts = sqliteTable("contacts", {
  /** In lower case. */
  address: text().primaryKey(),
  name: text(),
  sent_count: integer().notNull().default(0),
  received_count: integer().notNull().default(0),
  last_at: integer().notNull(),
});

export const senderRules = sqliteTable("sender_rules", {
  pattern: text().primaryKey(),
  action: text().$type<SenderAction>().notNull(),
  created_at: integer().notNull(),
});

/** Filters, which file mail as it arrives (`FilterRule` in the API). They apply in the order of `position`. */
export const filterRules = sqliteTable("filter_rules", {
  id: text().primaryKey(),
  position: integer().notNull(),
  conditions: text({ mode: "json" }).$type<FilterConditions>().notNull(),
  actions: text({ mode: "json" }).$type<FilterActions>().notNull(),
  created_at: integer().notNull(),
  updated_at: integer().notNull(),
});

export const outbound = sqliteTable("outbound", {
  id: integer().primaryKey({ autoIncrement: true }),
  idempotency_key: text().unique(),
  subject: text().notNull(),
  state: text().$type<"sending" | "sent">().notNull(),
  result: text(),
  sent_message_id: text(),
  original_message_id: text(),
  created_at: integer().notNull(),
  updated_at: integer().notNull(),
});

export const outboundRecipients = sqliteTable(
  "outbound_recipients",
  {
    outbound_id: integer().notNull(),
    address: text().notNull(),
    status: text().$type<DeliveryStatus>().notNull(),
    detail: text(),
  },
  (t) => [
    primaryKey({ columns: [t.outbound_id, t.address] }),
    // The spam filter skips mail from addresses the mailbox has written to.
    index("outbound_recipients_address").on(t.address),
  ],
);

export const outboundRefs = sqliteTable("outbound_refs", {
  cloudflare_message_id: text().primaryKey(),
  outbound_id: integer().notNull(),
});
