// The Mailbox Durable Object: one per mailbox, reached by mailbox ID.
//
// It holds the mailbox's folders, the message index (UIDs, flags, headers,
// MIME structure), the full-text search index, records of sent messages, and
// the open WebSockets that receive change notifications. Message bodies are
// in R2; rows here point at them by key.
//
// An object runs one request at a time, and every change happens inside one
// synchronous transaction, so UIDs and the change counter (modseq) only ever
// increase.

import { DurableObject } from "cloudflare:workers";
import { CATEGORIES, labelSearchName } from "@flaremail/api";
import type {
  Category,
  AppendResult,
  ConversationCounts,
  ConversationSummary,
  BatchItem,
  BatchRequest,
  BatchResult,
  DeliveryStatus,
  EmailAddress,
  Folder,
  FolderRole,
  FolderUids,
  LiveEvent,
  MailboxUsage,
  MessageChanges,
  MessageIndexEntry,
  MessageSummary,
  MimePart,
  OutboundMessage,
  Page,
  SendResult,
  SenderAction,
  SenderRule,
  FlagChange,
} from "@flaremail/api";
import type { AppEnv } from "../env";
import { ApiError, badRequest, conflict, notFound } from "../lib/errors";
import { formatUidSet, inRanges, parseUidSet, type UidRange } from "../lib/uidset";
import { applyFlagChange, flagsToColumns, rowFlags, sameFlags, type FlagColumns } from "./flags";
import { attachmentPreview } from "../mail/mime";
import { categorize } from "../mail/categories";
import { unsubscribeFromHeader } from "../mail/unsubscribe";
import { randomId } from "../lib/crypto";
import type {
  AppendInput,
  BeginSendResult,
  DeliverInput,
  DeliverResult,
  DeliveryEventInput,
  DeliveryEventResult,
  FolderRef,
  ImportCandidate,
  ImportFolder,
  ImportItem,
  ImportItemResult,
  IndexFields,
  SearchFields,
  StoredObject,
} from "./types";

const SCHEMA_VERSION = 4;
const DAY = 24 * 60 * 60 * 1000;
/** Removal records are kept this long; a client that synced longer ago must reload. */
const TOMBSTONE_TTL = 30 * DAY;
const DELIVERY_KEY_TTL = 14 * DAY;
const DEFAULT_PAGE = 50;
const MAX_PAGE = 500;

const DEFAULT_FOLDERS: [string, FolderRole][] = [
  ["INBOX", "inbox"],
  ["Drafts", "drafts"],
  ["Sent", "sent"],
  ["Archive", "archive"],
  ["Junk", "junk"],
  ["Trash", "trash"],
];

const FOLDER_ROLES = new Set<string>(DEFAULT_FOLDERS.map(([, role]) => role));

interface FolderRow extends Record<string, SqlStorageValue> {
  id: number;
  name: string;
  role: string | null;
  uid_validity: number;
  uid_next: number;
  highest_modseq: number;
  subscribed: number;
}

interface MessageRow extends FlagColumns, Record<string, SqlStorageValue> {
  seq: number;
  id: string;
  folder_id: number;
  uid: number;
  modseq: number;
  received_at: number;
  date: number | null;
  size: number;
  r2_key: string;
  header: string;
  structure: string;
  envelope: string;
  thread_id: string;
  thread_subject: string;
  message_id: string | null;
  in_reply_to: string | null;
  refs: string;
  from_json: string | null;
  to_json: string;
  cc_json: string;
  subject: string;
  snippet: string;
  has_attachments: number;
  category: string | null;
}

/**
 * `id` is the message's public ID. `seq` numbers rows in the order they were
 * stored: it is the search index's rowid and breaks ties in time order.
 */
function messagesTable(name: string): string {
  return `
    CREATE TABLE ${name} (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT NOT NULL UNIQUE,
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
      thread_id TEXT NOT NULL,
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
      category TEXT,
      UNIQUE (folder_id, uid)
    );`;
}

export type MessageFilter = "unread" | "read" | "starred" | "unstarred";

const MESSAGE_FILTERS: Record<MessageFilter, string> = {
  unread: "seen = 0",
  read: "seen = 1",
  starred: "flagged = 1",
  unstarred: "flagged = 0",
};

/**
 * In a list grouped by thread, each filter asks whether any message of a
 * conversation in the list passes a test, or whether none does.
 */
const CONVERSATION_FILTERS: Record<MessageFilter, { any: boolean; test: string }> = {
  unread: { any: true, test: "seen = 0" },
  read: { any: false, test: "seen = 0" },
  starred: { any: true, test: "flagged = 1" },
  unstarred: { any: false, test: "flagged = 1" },
};

/** Conversations among the rows grouped, and those with unread mail. */
const THREAD_COUNTS = "COUNT(DISTINCT thread_id) AS threads, COUNT(DISTINCT CASE WHEN seen = 0 THEN thread_id END) AS unseen_threads";

interface FolderStats {
  total: number;
  unseen: number;
  size: number;
  threads: ConversationCounts;
}

/** Which messages a list holds, written for the `messages` table under an alias. */
type ListScope = (alias: string) => { where: string; args: SqlStorageValue[] };

/** Inbox tabs list one folder's mail in some categories, newest first. */
const CATEGORY_INDEX =
  "CREATE INDEX IF NOT EXISTS messages_folder_category ON messages (folder_id, category, received_at DESC, seq DESC)";

const MESSAGE_INDEXES = `
  CREATE INDEX messages_folder_time ON messages (folder_id, received_at DESC, seq DESC);
  CREATE INDEX messages_modseq ON messages (modseq);
  CREATE INDEX messages_message_id ON messages (message_id);
  CREATE INDEX messages_thread ON messages (thread_id);
  CREATE INDEX messages_thread_subject ON messages (thread_subject);
  CREATE INDEX messages_r2_key ON messages (r2_key);`;

/** The columns of `messages` other than `seq`, `id` and `thread_id`. */
const MESSAGE_DATA_COLUMNS = [
  "folder_id", "uid", "modseq", "seen", "answered", "flagged", "deleted", "draft", "keywords", "received_at",
  "date", "size", "r2_key", "header", "structure", "envelope", "thread_subject", "message_id", "in_reply_to",
  "refs", "from_json", "to_json", "cc_json", "subject", "snippet", "has_attachments",
];

const REMOVED_TABLE = `
  CREATE TABLE removed (
    id TEXT NOT NULL,
    folder_id INTEGER NOT NULL,
    uid INTEGER NOT NULL,
    modseq INTEGER NOT NULL,
    removed_at INTEGER NOT NULL
  );
  CREATE INDEX removed_modseq ON removed (modseq);`;

/**
 * Messages already imported, by where they came from (such as a Gmail message
 * ID, or a hash of a file's message). Unlike `deliveries` these are kept for
 * good, so an import run again, even much later, skips them, including ones
 * deleted since.
 */
const IMPORTED_TABLE = `
  CREATE TABLE IF NOT EXISTS imported (
    key TEXT PRIMARY KEY,
    message_id TEXT,
    created_at INTEGER NOT NULL
  );`;

const SUMMARY_COLUMNS =
  "seq, id, folder_id, uid, modseq, seen, answered, flagged, deleted, draft, keywords, received_at, date, size, " +
  "thread_id, message_id, in_reply_to, from_json, to_json, cc_json, subject, snippet, has_attachments, category, r2_key";

function toSummary(row: MessageRow): MessageSummary {
  return {
    id: row.id,
    folder_id: row.folder_id,
    uid: row.uid,
    modseq: row.modseq,
    flags: rowFlags(row),
    received_at: row.received_at,
    date: row.date,
    size: row.size,
    thread_id: row.thread_id,
    message_id: row.message_id,
    in_reply_to: row.in_reply_to,
    from: row.from_json ? (JSON.parse(row.from_json) as EmailAddress) : null,
    to: JSON.parse(row.to_json) as EmailAddress[],
    cc: JSON.parse(row.cc_json) as EmailAddress[],
    subject: row.subject,
    snippet: row.snippet,
    has_attachments: row.has_attachments === 1,
    category: (row.category as Category | null) ?? null,
  };
}

/** Folder and search pages also read the structure of messages with attachments, to name them. */
const ATTACHMENT_STRUCTURE = (table = "") =>
  `CASE WHEN ${table}has_attachments = 1 THEN ${table}structure END AS attachment_structure`;
/** The header, only for mail from a list: the rest never need it read. */
const UNSUBSCRIBE_HEADER = (table = "") =>
  `CASE WHEN instr(lower(${table}header), 'list-unsubscribe:') > 0 THEN ${table}header END AS unsubscribe_header`;
const LIST_COLUMNS = `${SUMMARY_COLUMNS}, ${ATTACHMENT_STRUCTURE()}, ${UNSUBSCRIBE_HEADER()}`;

function toListSummary(row: MessageRow & { attachment_structure?: string | null; unsubscribe_header?: string | null }): MessageSummary {
  const summary = toSummary(row);
  if (row.attachment_structure) {
    summary.attachment_preview = attachmentPreview(JSON.parse(row.attachment_structure) as MimePart);
  }
  const unsubscribe = row.unsubscribe_header ? unsubscribeFromHeader(row.unsubscribe_header) : undefined;
  if (unsubscribe) summary.list_unsubscribe = unsubscribe;
  return summary;
}

/** Subject with reply and forward prefixes removed, used to group replies that lack References. */
export function threadSubject(subject: string): string {
  return subject
    .replace(/^\s*((re|fwd?|aw|sv|antw|tr|rv)(\[\d+\])?\s*:\s*)+/i, "")
    .trim()
    .toLowerCase();
}

function encodeCursor(values: (string | number)[]): string {
  return btoa(JSON.stringify(values)).replace(/=+$/, "");
}

function decodeCursor(cursor: string | undefined | null): (string | number)[] | null {
  if (!cursor) return null;
  try {
    const parsed = JSON.parse(atob(cursor)) as unknown;
    return Array.isArray(parsed) ? (parsed as (string | number)[]) : null;
  } catch {
    throw badRequest("Invalid cursor.");
  }
}

/** `in:` names for system folders, with Gmail's words for the same folders. */
const IN_ROLES: Record<string, FolderRole> = {
  inbox: "inbox",
  sent: "sent",
  drafts: "drafts",
  draft: "drafts",
  archive: "archive",
  junk: "junk",
  spam: "junk",
  trash: "trash",
};

export interface SearchQuery {
  /** `in:` and `label:` terms, lower case. */
  folders: { op: "in" | "label"; name: string }[];
  /** `in:anywhere`: Junk and Trash too. */
  anywhere: boolean;
  is: MessageFilter[];
  categories: (Category | "primary")[];
  /** The rest, for the full-text index. */
  text: string;
}

/** Splits Gmail's narrowing operators (`in:`, `label:`, `is:`, `category:`) from the words of a search. */
export function parseSearchQuery(q: string): SearchQuery {
  const out: SearchQuery = { folders: [], anywhere: false, is: [], categories: [], text: "" };
  const rest: string[] = [];
  for (const m of q.matchAll(/(?:(\w+):)?(?:"([^"]*)"|(\S+))/g)) {
    const op = m[1]?.toLowerCase();
    const value = (m[2] ?? m[3] ?? "").toLowerCase();
    if (op === "in" && value === "anywhere") out.anywhere = true;
    else if ((op === "in" || op === "label") && value) out.folders.push({ op, name: labelSearchName(value) });
    else if (op === "is" && value in MESSAGE_FILTERS) out.is.push(value as MessageFilter);
    else if (op === "category" && (value === "primary" || CATEGORIES.includes(value as Category))) {
      out.categories.push(value as Category | "primary");
    } else rest.push(m[0]);
  }
  out.text = rest.join(" ");
  return out;
}

/** Turns free text into an FTS5 query. Supports `from:`, `to:`, `subject:`, `body:` and quoted phrases. */
export function buildFtsQuery(q: string): string | null {
  const columns: Record<string, string> = {
    from: "sender",
    to: "recipients",
    cc: "recipients",
    subject: "subject",
    body: "body",
  };
  const terms: string[] = [];
  const re = /(?:(\w+):)?(?:"([^"]*)"|(\S+))/g;
  for (const m of q.matchAll(re)) {
    const field = m[1]?.toLowerCase();
    const phrase = m[2];
    const word = m[3];
    const column = field && columns[field];
    let text = phrase ?? word ?? "";
    if (field && !column) text = `${field}:${text}`;
    // Keep only characters the tokenizer indexes; the rest separate words.
    const tokens = text
      .split(/[^\p{L}\p{N}_]+/u)
      .filter(Boolean)
      .map((t) => `"${t.replace(/"/g, '""')}"`);
    if (tokens.length === 0) continue;
    const expr = phrase !== undefined ? tokens.join(" + ") : tokens.map((t) => `${t}*`).join(" ");
    terms.push(column ? `${column} : (${expr})` : `(${expr})`);
  }
  return terms.length ? terms.join(" AND ") : null;
}

export class Mailbox extends DurableObject<AppEnv> {
  private sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: AppEnv) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
    ctx.blockConcurrencyWhile(async () => {
      this.migrate();
      if ((await ctx.storage.getAlarm()) === null) await ctx.storage.setAlarm(Date.now() + DAY);
    });
  }

  // ---------------------------------------------------------------- schema

  private migrate(): void {
    this.sql.exec("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value)");
    const version = Number(this.meta("schema_version") ?? 0);
    if (version >= SCHEMA_VERSION) return;
    this.ctx.storage.transactionSync(() => {
      if (version < 1) {
        this.createSchema();
      } else {
        if (version < 2) this.migrateToTextIds();
        if (version < 3) this.addCategories();
        if (version < 4) this.sql.exec(IMPORTED_TABLE);
      }
      this.setMeta("schema_version", SCHEMA_VERSION);
    });
  }

  private createSchema(): void {
    this.sql.exec(`
      CREATE TABLE folders (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL UNIQUE,
        role TEXT UNIQUE,
        uid_validity INTEGER NOT NULL,
        uid_next INTEGER NOT NULL DEFAULT 1,
        highest_modseq INTEGER NOT NULL DEFAULT 0,
        subscribed INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL
      );
      ${messagesTable("messages")}
      ${MESSAGE_INDEXES}
      ${CATEGORY_INDEX};
      ${REMOVED_TABLE}
      CREATE VIRTUAL TABLE search USING fts5 (
        sender, recipients, subject, body,
        tokenize = 'unicode61 remove_diacritics 2'
      );
      CREATE TABLE deliveries (
        key TEXT PRIMARY KEY,
        message_id TEXT,
        created_at INTEGER NOT NULL
      );
      ${IMPORTED_TABLE}
      CREATE TABLE sender_rules (
        pattern TEXT PRIMARY KEY,
        action TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE outbound (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        idempotency_key TEXT UNIQUE,
        subject TEXT NOT NULL,
        state TEXT NOT NULL,
        result TEXT,
        sent_message_id TEXT,
        original_message_id TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE outbound_recipients (
        outbound_id INTEGER NOT NULL,
        address TEXT NOT NULL,
        status TEXT NOT NULL,
        detail TEXT,
        PRIMARY KEY (outbound_id, address)
      );
      CREATE TABLE outbound_refs (
        cloudflare_message_id TEXT PRIMARY KEY,
        outbound_id INTEGER NOT NULL
      );
    `);
    const now = Date.now();
    let validity = Math.floor(now / 1000);
    for (const [name, role] of DEFAULT_FOLDERS) {
      this.sql.exec(
        "INSERT INTO folders (name, role, uid_validity, created_at) VALUES (?, ?, ?, ?)",
        name,
        role,
        validity++,
        now,
      );
    }
    this.setMeta("last_uid_validity", validity);
    this.setMeta("modseq", 1);
    this.setMeta("storage_bytes", 0);
    this.setMeta("tombstone_floor", 0);
    this.setMeta("folders_modseq", 1);
  }

  /** Version 3 sorts mail into categories, including the mail already stored. */
  private addCategories(): void {
    // A table rebuilt by an earlier step of this upgrade already has the column.
    const columns = this.sql.exec<{ name: string }>("SELECT name FROM pragma_table_info('messages')").toArray();
    if (!columns.some((c) => c.name === "category")) this.sql.exec("ALTER TABLE messages ADD COLUMN category TEXT");
    this.sql.exec(CATEGORY_INDEX);
    const rows = this.sql
      .exec<{ seq: number; header: string; from_json: string | null; subject: string }>(
        "SELECT seq, header, from_json, subject FROM messages",
      )
      .toArray();
    for (const r of rows) {
      const from = r.from_json ? (JSON.parse(r.from_json) as EmailAddress).address : null;
      const category = categorize({ header: r.header, from, subject: r.subject });
      if (category) this.sql.exec("UPDATE messages SET category = ? WHERE seq = ?", category, r.seq);
    }
  }

  /**
   * Version 1 numbered messages 1, 2, 3… Version 2 gives each a `msg_…` ID
   * instead, and keeps the old number as `seq`, so the search index and paging
   * cursors stay valid. UIDs do not change, so mail apps are not affected.
   */
  private migrateToTextIds(): void {
    this.sql.exec("CREATE TABLE id_map (old INTEGER PRIMARY KEY, id TEXT NOT NULL)");
    // Thread IDs were message IDs, possibly of a message since deleted.
    const old = this.sql
      .exec<{ n: number }>("SELECT id AS n FROM messages UNION SELECT thread_id FROM messages")
      .toArray();
    for (const { n } of old) this.sql.exec("INSERT INTO id_map (old, id) VALUES (?, ?)", n, randomId("msg"));
    this.sql.exec(messagesTable("messages_next"));
    this.sql.exec(`
      INSERT INTO messages_next (seq, id, thread_id, ${MESSAGE_DATA_COLUMNS.join(", ")})
      SELECT m.id, k.id, COALESCE(t.id, k.id), ${MESSAGE_DATA_COLUMNS.map((c) => `m.${c}`).join(", ")}
      FROM messages m JOIN id_map k ON k.old = m.id LEFT JOIN id_map t ON t.old = m.thread_id
    `);
    this.sql.exec("DROP TABLE messages");
    this.sql.exec("ALTER TABLE messages_next RENAME TO messages");
    this.sql.exec(MESSAGE_INDEXES);
    for (const [table, column] of [
      ["deliveries", "message_id"],
      ["outbound", "sent_message_id"],
    ] as const) {
      this.sql.exec(`
        ALTER TABLE ${table} RENAME COLUMN ${column} TO old_${column};
        ALTER TABLE ${table} ADD COLUMN ${column} TEXT;
        UPDATE ${table} SET ${column} = (SELECT id FROM id_map WHERE old = old_${column});
        ALTER TABLE ${table} DROP COLUMN old_${column};
      `);
    }
    this.sql.exec("DROP TABLE id_map");
    // Removal records name old IDs. Drop them, and make every client that
    // synced before now reload, since the IDs it holds are gone.
    this.sql.exec(`DROP TABLE removed; ${REMOVED_TABLE}`);
    this.setMeta("tombstone_floor", this.nextModseq());
  }

  private meta(key: string): SqlStorageValue | undefined {
    return this.sql.exec<{ value: SqlStorageValue }>("SELECT value FROM meta WHERE key = ?", key).toArray()[0]
      ?.value;
  }

  private setMeta(key: string, value: SqlStorageValue): void {
    this.sql.exec(
      "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
      key,
      value,
    );
  }

  private metaNumber(key: string): number {
    return Number(this.meta(key) ?? 0);
  }

  private nextModseq(): number {
    const next = this.metaNumber("modseq") + 1;
    this.setMeta("modseq", next);
    return next;
  }

  private addStorage(delta: number): void {
    this.setMeta("storage_bytes", Math.max(0, this.metaNumber("storage_bytes") + delta));
  }

  private nextUidValidity(): number {
    const next = Math.max(Math.floor(Date.now() / 1000), this.metaNumber("last_uid_validity") + 1);
    this.setMeta("last_uid_validity", next);
    return next;
  }

  // ---------------------------------------------------------------- live updates

  /** Accepts a WebSocket that receives `LiveEvent`s. The Worker forwards upgrade requests here. */
  override async fetch(request: Request): Promise<Response> {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response("Expected a WebSocket upgrade", { status: 426 });
    }
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair) as [WebSocket, WebSocket];
    this.ctx.acceptWebSocket(server);
    const hello: LiveEvent = { type: "hello", modseq: this.metaNumber("modseq") };
    server.send(JSON.stringify(hello));
    return new Response(null, { status: 101, webSocket: client });
  }

  override async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (message === "ping") ws.send("pong");
  }

  override async webSocketClose(ws: WebSocket, code: number): Promise<void> {
    try {
      ws.close(code === 1005 || code === 1006 ? 1000 : code, "closing");
    } catch {
      // Already closed.
    }
  }

  private notify(folderIds: Iterable<number>, foldersChanged = false): void {
    const sockets = this.ctx.getWebSockets();
    if (sockets.length === 0) return;
    const event: LiveEvent = {
      type: "changed",
      modseq: this.metaNumber("modseq"),
      folder_ids: [...new Set(folderIds)],
      folders_changed: foldersChanged,
    };
    const text = JSON.stringify(event);
    for (const ws of sockets) {
      try {
        ws.send(text);
      } catch {
        // The socket closed; the runtime removes it.
      }
    }
  }

  // ---------------------------------------------------------------- maintenance

  override async alarm(): Promise<void> {
    const now = Date.now();
    this.ctx.storage.transactionSync(() => {
      const cutoff = now - TOMBSTONE_TTL;
      const pruned = this.sql
        .exec<{ m: number | null }>("SELECT MAX(modseq) AS m FROM removed WHERE removed_at < ?", cutoff)
        .toArray()[0]?.m;
      if (pruned) {
        this.sql.exec("DELETE FROM removed WHERE modseq <= ?", pruned);
        this.setMeta("tombstone_floor", Math.max(this.metaNumber("tombstone_floor"), pruned));
      }
      this.sql.exec("DELETE FROM deliveries WHERE created_at < ?", now - DELIVERY_KEY_TTL);
    });
    await this.ctx.storage.setAlarm(now + DAY);
  }

  usage(): MailboxUsage {
    const count = this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM messages").one().n;
    return {
      storage_bytes: this.metaNumber("storage_bytes"),
      message_count: count,
      sends_today: this.sendsToday(),
      modseq: this.metaNumber("modseq"),
    };
  }

  /** Of the given R2 keys, returns those that some message still points at. */
  referencedKeys(keys: string[]): string[] {
    const found: string[] = [];
    for (const key of keys) {
      const row = this.sql.exec("SELECT 1 FROM messages WHERE r2_key = ? LIMIT 1", key).toArray();
      if (row.length) found.push(key);
    }
    return found;
  }

  /** Deletes everything this object stores. The Worker deletes the R2 objects. */
  async destroy(): Promise<void> {
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.close(1000, "mailbox deleted");
      } catch {
        // Ignore.
      }
    }
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
  }

  // ---------------------------------------------------------------- folders

  private folderRow(ref: FolderRef): FolderRow {
    const row =
      typeof ref === "number"
        ? this.sql.exec<FolderRow>("SELECT * FROM folders WHERE id = ?", ref).toArray()[0]
        : FOLDER_ROLES.has(ref)
          ? this.sql.exec<FolderRow>("SELECT * FROM folders WHERE role = ?", ref).toArray()[0]
          : undefined;
    if (!row) throw notFound("Folder");
    return row;
  }

  private folderStats(): Map<number, FolderStats> {
    const stats = new Map<number, FolderStats>();
    for (const r of this.sql.exec<{ folder_id: number; total: number; unseen: number; size: number; threads: number; unseen_threads: number }>(
      `SELECT folder_id, COUNT(*) AS total, SUM(seen = 0) AS unseen, SUM(size) AS size, ${THREAD_COUNTS}
       FROM messages GROUP BY folder_id`,
    )) {
      stats.set(r.folder_id, {
        total: r.total,
        unseen: r.unseen ?? 0,
        size: r.size ?? 0,
        threads: { total: r.threads, unseen: r.unseen_threads },
      });
    }
    return stats;
  }

  private toFolder(row: FolderRow, stats?: FolderStats): Folder {
    const categories = row.role === "inbox" ? this.categoryStats(row.id) : undefined;
    return {
      ...(categories && { categories }),
      id: row.id,
      name: row.name,
      role: (row.role as FolderRole | null) ?? null,
      uid_validity: row.uid_validity,
      uid_next: row.uid_next,
      total: stats?.total ?? 0,
      unseen: stats?.unseen ?? 0,
      size: stats?.size ?? 0,
      threads: stats?.threads ?? { total: 0, unseen: 0 },
      highest_modseq: Math.max(row.highest_modseq, 1),
      subscribed: row.subscribed === 1,
    };
  }

  private categoryStats(folderId: number): Folder["categories"] {
    const stats: NonNullable<Folder["categories"]> = {};
    for (const r of this.sql.exec<{ category: string; total: number; unseen: number; threads: number; unseen_threads: number }>(
      `SELECT category, COUNT(*) AS total, SUM(seen = 0) AS unseen, ${THREAD_COUNTS}
       FROM messages WHERE folder_id = ? AND category IS NOT NULL GROUP BY category`,
      folderId,
    )) {
      stats[r.category as Category] = {
        total: r.total,
        unseen: r.unseen ?? 0,
        threads: { total: r.threads, unseen: r.unseen_threads },
      };
    }
    return stats;
  }

  listFolders(): Folder[] {
    const stats = this.folderStats();
    return this.sql
      .exec<FolderRow>("SELECT * FROM folders ORDER BY CASE WHEN role = 'inbox' THEN 0 ELSE 1 END, name")
      .toArray()
      .map((row) => this.toFolder(row, stats.get(row.id)));
  }

  getFolder(ref: FolderRef): Folder {
    const row = this.folderRow(ref);
    return this.toFolder(row, this.folderStats().get(row.id));
  }

  private validateFolderName(name: string): string {
    const clean = name.trim();
    if (!clean || clean.length > 255) throw badRequest("Folder names must be 1 to 255 characters.");
    if (/[\x00-\x1f\x7f*%]/.test(clean)) throw badRequest("Folder names cannot contain control characters, * or %.");
    if (clean.startsWith("/") || clean.endsWith("/") || clean.includes("//")) {
      throw badRequest("Folder names cannot start or end with / or contain an empty level.");
    }
    if (clean.toUpperCase() === "INBOX" || clean.toUpperCase().startsWith("INBOX/")) {
      throw badRequest("INBOX is reserved.");
    }
    return clean;
  }

  createFolder(name: string): Folder {
    const clean = this.validateFolderName(name);
    const created = this.ctx.storage.transactionSync(() => {
      if (this.sql.exec("SELECT 1 FROM folders WHERE name = ?", clean).toArray().length) {
        throw conflict(`A folder named ${clean} already exists.`);
      }
      const levels = clean.split("/");
      const modseq = this.nextModseq();
      let id = 0;
      for (let i = 1; i <= levels.length; i++) {
        const path = levels.slice(0, i).join("/");
        const existing = this.sql.exec<{ id: number }>("SELECT id FROM folders WHERE name = ?", path).toArray()[0];
        if (existing) {
          id = existing.id;
          continue;
        }
        id = this.sql
          .exec<{ id: number }>(
            "INSERT INTO folders (name, uid_validity, highest_modseq, created_at) VALUES (?, ?, ?, ?) RETURNING id",
            path,
            this.nextUidValidity(),
            modseq,
            Date.now(),
          )
          .one().id;
      }
      this.setMeta("folders_modseq", modseq);
      return id;
    });
    this.notify([created], true);
    return this.getFolder(created);
  }

  updateFolder(ref: FolderRef, update: { name?: string; subscribed?: boolean }): Folder {
    const row = this.folderRow(ref);
    this.ctx.storage.transactionSync(() => {
      const modseq = this.nextModseq();
      if (update.name !== undefined && update.name.trim() !== row.name) {
        if (row.role === "inbox") throw badRequest("INBOX cannot be renamed.");
        const name = this.validateFolderName(update.name);
        if (name.startsWith(`${row.name}/`)) throw badRequest("A folder cannot be moved inside itself.");
        if (this.sql.exec("SELECT 1 FROM folders WHERE name = ?", name).toArray().length) {
          throw conflict(`A folder named ${name} already exists.`);
        }
        const children = this.sql
          .exec<{ id: number; name: string }>("SELECT id, name FROM folders WHERE name LIKE ? ESCAPE '\\'", `${row.name.replace(/[\\%_]/g, "\\$&")}/%`)
          .toArray();
        this.sql.exec("UPDATE folders SET name = ?, highest_modseq = ? WHERE id = ?", name, modseq, row.id);
        for (const child of children) {
          this.sql.exec(
            "UPDATE folders SET name = ?, highest_modseq = ? WHERE id = ?",
            name + child.name.slice(row.name.length),
            modseq,
            child.id,
          );
        }
      }
      if (update.subscribed !== undefined) {
        this.sql.exec("UPDATE folders SET subscribed = ? WHERE id = ?", update.subscribed ? 1 : 0, row.id);
      }
      this.setMeta("folders_modseq", modseq);
    });
    this.notify([row.id], true);
    return this.getFolder(row.id);
  }

  async deleteFolder(ref: FolderRef): Promise<void> {
    const row = this.folderRow(ref);
    if (row.role) throw badRequest(`The ${row.role} folder cannot be deleted.`);
    const children = this.sql
      .exec("SELECT 1 FROM folders WHERE name LIKE ? ESCAPE '\\' LIMIT 1", `${row.name.replace(/[\\%_]/g, "\\$&")}/%`)
      .toArray();
    if (children.length) throw conflict("Delete or move the folders inside this one first.");
    const keys = this.ctx.storage.transactionSync(() => {
      const rows = this.sql.exec<MessageRow>("SELECT * FROM messages WHERE folder_id = ?", row.id).toArray();
      const modseq = this.nextModseq();
      const removedKeys = this.removeRows(rows, modseq);
      this.sql.exec("DELETE FROM folders WHERE id = ?", row.id);
      this.setMeta("folders_modseq", modseq);
      return removedKeys;
    });
    await this.deleteUnreferenced(keys);
    this.notify([row.id], true);
  }

  folderUids(ref: FolderRef): FolderUids {
    const row = this.folderRow(ref);
    const uids: number[] = [];
    let unseen = 0;
    let firstUnseen: number | null = null;
    for (const r of this.sql.exec<{ uid: number; seen: number }>(
      "SELECT uid, seen FROM messages WHERE folder_id = ? ORDER BY uid",
      row.id,
    )) {
      uids.push(r.uid);
      if (!r.seen) {
        unseen++;
        firstUnseen ??= r.uid;
      }
    }
    return {
      folder_id: row.id,
      uid_validity: row.uid_validity,
      uid_next: row.uid_next,
      highest_modseq: Math.max(row.highest_modseq, 1),
      total: uids.length,
      unseen,
      first_unseen_uid: firstUnseen,
      uids: formatUidSet(uids),
    };
  }

  // ---------------------------------------------------------------- storing messages

  private threadFor(index: IndexFields, subjectKey: string): string | null {
    const ids = [...new Set([...index.references.slice(-20), index.in_reply_to].filter((x): x is string => !!x))];
    if (ids.length) {
      const placeholders = ids.map(() => "?").join(",");
      const hit = this.sql
        .exec<{ thread_id: string }>(
          `SELECT thread_id FROM messages WHERE message_id IN (${placeholders}) ORDER BY seq DESC LIMIT 1`,
          ...ids,
        )
        .toArray()[0];
      if (hit) return hit.thread_id;
      // Email Sending gives what it sends its own Message-ID, which Sent copies saved before it was kept do not carry.
      const sent = this.sql
        .exec<{ thread_id: string }>(
          `SELECT m.thread_id FROM outbound_refs r JOIN outbound o ON o.id = r.outbound_id JOIN messages m ON m.id = o.sent_message_id
           WHERE r.cloudflare_message_id IN (${placeholders}) ORDER BY m.seq DESC LIMIT 1`,
          ...ids,
        )
        .toArray()[0];
      if (sent) return sent.thread_id;
    }
    if (index.message_id) {
      // A reply that arrived before this message names it.
      const hit = this.sql
        .exec<{ thread_id: string }>(
          "SELECT thread_id FROM messages WHERE in_reply_to = ? ORDER BY seq DESC LIMIT 1",
          index.message_id,
        )
        .toArray()[0];
      if (hit) return hit.thread_id;
    }
    if (subjectKey && subjectKey !== index.subject.trim().toLowerCase()) {
      const hit = this.sql
        .exec<{ thread_id: string }>(
          "SELECT thread_id FROM messages WHERE thread_subject = ? AND received_at > ? ORDER BY seq DESC LIMIT 1",
          subjectKey,
          Date.now() - 30 * DAY,
        )
        .toArray()[0];
      if (hit) return hit.thread_id;
    }
    return null;
  }

  /** Inserts a message row and its search entry. Call inside a transaction. */
  private insertMessage(folder: FolderRow, obj: StoredObject, flags: string[], modseq: number): { id: string; uid: number } {
    const uid = folder.uid_next;
    const cols = flagsToColumns(flags);
    const subjectKey = threadSubject(obj.index.subject);
    const id = randomId("msg");
    // A message that starts a conversation names the thread.
    const thread = this.threadFor(obj.index, subjectKey) ?? id;
    const seq = this.sql
      .exec<{ seq: number }>(
        `INSERT INTO messages (id, folder_id, uid, modseq, seen, answered, flagged, deleted, draft, keywords,
          received_at, date, size, r2_key, header, structure, envelope, thread_id, thread_subject,
          message_id, in_reply_to, refs, from_json, to_json, cc_json, subject, snippet, has_attachments, category)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING seq`,
        id,
        folder.id,
        uid,
        modseq,
        cols.seen,
        cols.answered,
        cols.flagged,
        cols.deleted,
        cols.draft,
        cols.keywords,
        obj.received_at,
        obj.index.date,
        obj.size,
        obj.r2_key,
        obj.index.header,
        JSON.stringify(obj.index.structure),
        JSON.stringify(obj.index.envelope),
        thread,
        subjectKey,
        obj.index.message_id,
        obj.index.in_reply_to,
        JSON.stringify(obj.index.references),
        obj.index.from ? JSON.stringify(obj.index.from) : null,
        JSON.stringify(obj.index.to),
        JSON.stringify(obj.index.cc),
        obj.index.subject,
        obj.index.snippet,
        obj.index.has_attachments ? 1 : 0,
        categorize({ header: obj.index.header, from: obj.index.from?.address ?? null, subject: obj.index.subject }),
      )
      .one().seq;
    this.insertSearch(seq, obj.search);
    this.sql.exec(
      "UPDATE folders SET uid_next = ?, highest_modseq = ? WHERE id = ?",
      uid + 1,
      modseq,
      folder.id,
    );
    folder.uid_next = uid + 1;
    this.addStorage(obj.size);
    return { id, uid };
  }

  private insertSearch(seq: number, s: SearchFields): void {
    this.sql.exec(
      "INSERT INTO search (rowid, sender, recipients, subject, body) VALUES (?, ?, ?, ?, ?)",
      seq,
      s.sender,
      s.recipients,
      s.subject,
      s.body,
    );
  }

  private senderRule(sender: string | null): SenderAction | null {
    if (!sender) return null;
    const at = sender.lastIndexOf("@");
    const domain = at >= 0 ? sender.slice(at) : null;
    const rows = this.sql
      .exec<{ pattern: string; action: string }>(
        "SELECT pattern, action FROM sender_rules WHERE pattern IN (?, ?)",
        sender,
        domain ?? sender,
      )
      .toArray();
    // A rule for the exact address wins over one for its domain.
    const exact = rows.find((r) => r.pattern === sender);
    return ((exact ?? rows[0])?.action as SenderAction | undefined) ?? null;
  }

  /** Stores an incoming message in Inbox or Junk. Called once per mailbox for each delivery. */
  deliver(input: DeliverInput): DeliverResult {
    const result = this.ctx.storage.transactionSync((): DeliverResult => {
      const seen = this.sql.exec("SELECT 1 FROM deliveries WHERE key = ?", input.dedupe_key).toArray();
      if (seen.length) return { status: "duplicate" };
      if (input.quota_bytes !== null && this.metaNumber("storage_bytes") + input.size > input.quota_bytes) {
        return { status: "full" };
      }
      const rule = this.senderRule(input.sender);
      const junk = rule === "block" || (rule !== "allow" && input.junk.junk);
      const folder = this.folderRow(junk ? "junk" : "inbox");
      const modseq = this.nextModseq();
      const { id, uid } = this.insertMessage(folder, input, junk ? ["$Junk"] : [], modseq);
      this.sql.exec(
        "INSERT INTO deliveries (key, message_id, created_at) VALUES (?, ?, ?)",
        input.dedupe_key,
        id,
        Date.now(),
      );
      return { status: "stored", id, folder_id: folder.id, uid, junk };
    });
    if (result.status === "stored") this.notify([result.folder_id]);
    return result;
  }

  /** Stores a message in a folder: imports, drafts, IMAP APPEND, Sent copies and notices. */
  append(input: AppendInput): AppendResult {
    const result = this.ctx.storage.transactionSync((): AppendResult => {
      if (
        input.quota_bytes !== undefined &&
        input.quota_bytes !== null &&
        this.metaNumber("storage_bytes") + input.size > input.quota_bytes
      ) {
        throw new ApiError(507, "mailbox_full", "The mailbox is over its quota.");
      }
      const flags = applyFlagChange([], { set: input.flags });
      const folder = this.folderRow(input.folder);
      const modseq = this.nextModseq();
      const { id, uid } = this.insertMessage(folder, input, flags, modseq);
      return { id, folder_id: folder.id, uid, uid_validity: folder.uid_validity, modseq };
    });
    this.notify([result.folder_id]);
    return result;
  }

  // ---------------------------------------------------------------- imports

  /** The folder an import names, or null when it does not exist yet. */
  private importFolderRow(folder: ImportFolder): FolderRow | null {
    const [sql, value] = "role" in folder ? ["role", folder.role] : ["name", folder.name];
    return this.sql.exec<FolderRow>(`SELECT * FROM folders WHERE ${sql} = ?`, value).toArray()[0] ?? null;
  }

  /** Finds an import's folder, creating it and any missing parents. Call inside a transaction. */
  private ensureImportFolder(folder: ImportFolder, modseq: () => number): { row: FolderRow; created: boolean } {
    const existing = this.importFolderRow(folder);
    if (existing) return { row: existing, created: false };
    if ("role" in folder) return { row: this.folderRow(folder.role), created: false };
    let name: string;
    try {
      name = this.validateFolderName(folder.name);
    } catch {
      // A name flaremail cannot use: keep the mail in Archive.
      return { row: this.folderRow("archive"), created: false };
    }
    const levels = name.split("/");
    let row: FolderRow | undefined;
    let created = false;
    for (let i = 1; i <= levels.length; i++) {
      const path = levels.slice(0, i).join("/");
      row = this.sql.exec<FolderRow>("SELECT * FROM folders WHERE name = ?", path).toArray()[0];
      if (row) continue;
      row = this.sql
        .exec<FolderRow>(
          "INSERT INTO folders (name, uid_validity, highest_modseq, created_at) VALUES (?, ?, ?, ?) RETURNING *",
          path,
          this.nextUidValidity(),
          modseq(),
          Date.now(),
        )
        .one();
      created = true;
    }
    if (created) this.setMeta("folders_modseq", modseq());
    return { row: row!, created };
  }

  private hasImport(c: ImportCandidate): boolean {
    if (c.key && this.sql.exec("SELECT 1 FROM imported WHERE key = ?", c.key).toArray().length) return true;
    if (!c.message_id) return false;
    // The same message in the same folder, such as one forwarded here before the move, or imported from a file.
    const folder = this.importFolderRow(c.folder);
    if (!folder) return false;
    return (
      this.sql
        .exec("SELECT 1 FROM messages WHERE message_id = ? AND folder_id = ? LIMIT 1", c.message_id, folder.id)
        .toArray().length > 0
    );
  }

  /** For an import: which of these messages the mailbox already has. Lets the import skip downloading them. */
  importExisting(candidates: ImportCandidate[]): boolean[] {
    return candidates.map((c) => this.hasImport(c));
  }

  /**
   * Stores imported messages in one transaction, skipping those the mailbox
   * already has, and sends one change notice for the batch. Imports trigger
   * no webhooks and no junk checks; the mail keeps the folder it had.
   */
  importMessages(items: ImportItem[], quotaBytes: number | null): ImportItemResult[] {
    const folderIds = new Set<number>();
    let foldersChanged = false;
    const results = this.ctx.storage.transactionSync(() => {
      let modseq: number | null = null;
      const nextModseq = () => (modseq ??= this.nextModseq());
      return items.map((item): ImportItemResult => {
        if (this.hasImport({ key: item.key, folder: item.folder, message_id: item.index.message_id })) {
          return { status: "duplicate" };
        }
        if (quotaBytes !== null && this.metaNumber("storage_bytes") + item.size > quotaBytes) return { status: "full" };
        const { row, created } = this.ensureImportFolder(item.folder, nextModseq);
        foldersChanged ||= created;
        const { id } = this.insertMessage(row, item, applyFlagChange([], { set: item.flags }), nextModseq());
        if (item.key) {
          this.sql.exec(
            "INSERT OR IGNORE INTO imported (key, message_id, created_at) VALUES (?, ?, ?)",
            item.key,
            id,
            Date.now(),
          );
        }
        folderIds.add(row.id);
        return { status: "stored", id, folder_id: row.id };
      });
    });
    if (folderIds.size > 0 || foldersChanged) this.notify(folderIds, foldersChanged);
    return results;
  }

  // ---------------------------------------------------------------- reading

  listMessages(opts: {
    /** A folder, or `all`: every folder but Junk and Trash, like Gmail's All Mail. */
    folder?: FolderRef | "all";
    thread?: string;
    /** One row per conversation: its newest message in the list. */
    group?: "thread";
    is?: MessageFilter;
    /** `primary` stands for mail in no category. */
    categories?: (Category | "primary")[];
    limit?: number;
    cursor?: string;
  }): Page<MessageSummary> {
    const limit = Math.min(Math.max(opts.limit ?? DEFAULT_PAGE, 1), MAX_PAGE);
    if (opts.thread !== undefined) {
      const rows = this.sql
        .exec<MessageRow>(
          `SELECT ${SUMMARY_COLUMNS} FROM messages WHERE thread_id = ? ORDER BY received_at ASC, seq ASC LIMIT ?`,
          opts.thread,
          MAX_PAGE,
        )
        .toArray();
      return { items: rows.map(toSummary), next_cursor: null };
    }
    const cursor = decodeCursor(opts.cursor);
    const folderId = opts.folder === "all" ? null : this.folderRow(opts.folder ?? "inbox").id;
    const categories = opts.categories ?? [];
    const named = categories.filter((c) => c !== "primary");
    const scope: ListScope = (t) => {
      const where: string[] = [];
      const args: SqlStorageValue[] = [];
      if (folderId === null) {
        where.push(`${t}.folder_id NOT IN (SELECT id FROM folders WHERE role IN ('junk', 'trash'))`);
      } else {
        where.push(`${t}.folder_id = ?`);
        args.push(folderId);
      }
      if (categories.length) {
        const either = named.length ? [`${t}.category IN (${named.map(() => "?").join(", ")})`] : [];
        if (categories.includes("primary")) either.push(`${t}.category IS NULL`);
        where.push(`(${either.join(" OR ")})`);
        args.push(...named);
      }
      return { where: where.join(" AND "), args };
    };

    const own = scope("m");
    const where = [own.where];
    const args = [...own.args];
    const filter = opts.is;
    if (filter) where.push(`m.${MESSAGE_FILTERS[filter]}`);
    if (opts.group === "thread") {
      // A conversation's newest message in the list stands for it.
      const newer = scope("n");
      where.push(
        `NOT EXISTS (SELECT 1 FROM messages n WHERE n.thread_id = m.thread_id AND ${newer.where}` +
          `${filter ? ` AND n.${MESSAGE_FILTERS[filter]}` : ""}` +
          " AND (n.received_at > m.received_at OR (n.received_at = m.received_at AND n.seq > m.seq)))",
      );
      args.push(...newer.args);
      if (filter && !CONVERSATION_FILTERS[filter].any) {
        // A read conversation has no unread message in the list, an unstarred one no starred message.
        const other = scope("o");
        where.push(
          `NOT EXISTS (SELECT 1 FROM messages o WHERE o.thread_id = m.thread_id AND ${other.where} AND o.${CONVERSATION_FILTERS[filter].test})`,
        );
        args.push(...other.args);
      }
    }
    if (cursor) {
      where.push("(m.received_at < ? OR (m.received_at = ? AND m.seq < ?))");
      args.push(cursor[0]!, cursor[0]!, cursor[1]!);
    }
    const rows = this.sql
      .exec<MessageRow>(
        `SELECT ${LIST_COLUMNS} FROM messages m WHERE ${where.join(" AND ")} ORDER BY m.received_at DESC, m.seq DESC LIMIT ?`,
        ...args,
        limit + 1,
      )
      .toArray();
    const more = rows.length > limit;
    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    const items = page.map(toListSummary);
    if (opts.group === "thread" && items.length) {
      const conversations = this.conversations(
        items.map((m) => m.thread_id),
        scope,
      );
      for (const m of items) m.conversation = conversations.get(m.thread_id);
    }
    return {
      items,
      next_cursor: more && last ? encodeCursor([last.received_at, last.seq]) : null,
    };
  }

  /** What a list grouped by thread shows of each conversation. */
  private conversations(threadIds: string[], scope: ListScope): Map<string, ConversationSummary> {
    const listed = scope("m");
    const rows = this.sql
      .exec<{ id: string; thread_id: string; seen: number; flagged: number; from_json: string | null; listed: number; aside: number }>(
        `SELECT m.id, m.thread_id, m.seen, m.flagged, m.from_json,
           CASE WHEN ${listed.where} THEN 1 ELSE 0 END AS listed,
           m.folder_id IN (SELECT id FROM folders WHERE role IN ('drafts', 'junk', 'trash')) AS aside
         FROM messages m WHERE m.thread_id IN (SELECT value FROM json_each(?))
         ORDER BY m.received_at ASC, m.seq ASC`,
        ...listed.args,
        JSON.stringify([...new Set(threadIds)]),
      )
      .toArray();
    const out = new Map<string, ConversationSummary>();
    for (const r of rows) {
      // Drafts, Junk and Trash count only in their own lists.
      if (!r.listed && r.aside) continue;
      let c = out.get(r.thread_id);
      if (!c) {
        c = { count: 0, ids: [], unread: false, flagged: false, senders: [] };
        out.set(r.thread_id, c);
      }
      c.count++;
      if (r.listed) {
        c.ids.unshift(r.id);
        if (!r.seen) c.unread = true;
        if (r.flagged) c.flagged = true;
      }
      const from = r.from_json ? (JSON.parse(r.from_json) as EmailAddress) : null;
      if (!from) continue;
      // Each sender once, where they first wrote.
      const address = from.address.toLowerCase();
      const known = c.senders.find((x) => x.address.toLowerCase() === address);
      if (known) known.unread ||= !r.seen;
      else c.senders.push({ name: from.name, address: from.address, unread: !r.seen });
    }
    return out;
  }

  search(opts: { q: string; folder?: FolderRef; limit?: number; cursor?: string }): Page<MessageSummary> {
    const none = { items: [], next_cursor: null };
    const parsed = parseSearchQuery(opts.q);
    const query = buildFtsQuery(parsed.text);
    // As in Gmail, `in:` and `label:` name one folder each; a message is in only one.
    const folderIds = new Set<number>();
    if (opts.folder !== undefined) folderIds.add(this.folderRow(opts.folder).id);
    if (parsed.folders.length) {
      const folders = this.sql.exec<{ id: number; name: string; role: FolderRole | null }>("SELECT id, name, role FROM folders").toArray();
      for (const term of parsed.folders) {
        const role = term.op === "in" ? IN_ROLES[term.name] : undefined;
        const found = role
          ? folders.find((f) => f.role === role)
          : folders.find((f) => (term.op === "in" || !f.role) && labelSearchName(f.name) === term.name);
        if (!found) return none;
        folderIds.add(found.id);
      }
    }
    if (folderIds.size > 1) return none;
    if (!query && folderIds.size === 0 && parsed.is.length === 0 && parsed.categories.length === 0) return none;

    const limit = Math.min(Math.max(opts.limit ?? DEFAULT_PAGE, 1), MAX_PAGE);
    const offset = Number(decodeCursor(opts.cursor)?.[0] ?? 0);
    const where: string[] = [];
    const args: SqlStorageValue[] = [];
    if (query) {
      where.push("search MATCH ?");
      args.push(query);
    }
    const [folderId] = folderIds;
    if (folderId !== undefined) {
      where.push("m.folder_id = ?");
      args.push(folderId);
    } else if (!parsed.anywhere) {
      // Like Gmail, search leaves out Junk and Trash unless asked.
      where.push("m.folder_id NOT IN (SELECT id FROM folders WHERE role IN ('junk', 'trash'))");
    }
    for (const filter of parsed.is) where.push(MESSAGE_FILTERS[filter]);
    if (parsed.categories.length) {
      const named = parsed.categories.filter((c) => c !== "primary");
      const either = named.length ? [`m.category IN (${named.map(() => "?").join(", ")})`] : [];
      if (parsed.categories.includes("primary")) either.push("m.category IS NULL");
      where.push(`(${either.join(" OR ")})`);
      args.push(...named);
    }
    const prefixed = SUMMARY_COLUMNS.split(", ")
      .map((c) => `m.${c}`)
      .join(", ");
    const rows = this.sql
      .exec<MessageRow>(
        `SELECT ${prefixed}, ${ATTACHMENT_STRUCTURE("m.")}, ${UNSUBSCRIBE_HEADER("m.")}
         FROM ${query ? "search s JOIN messages m ON m.seq = s.rowid" : "messages m"}
         WHERE ${where.join(" AND ")}
         ORDER BY m.received_at DESC, m.seq DESC LIMIT ? OFFSET ?`,
        ...args,
        limit + 1,
        offset,
      )
      .toArray();
    const more = rows.length > limit;
    return {
      items: rows.slice(0, limit).map(toListSummary),
      next_cursor: more ? encodeCursor([offset + limit]) : null,
    };
  }

  private selectByUids(folderId: number, ranges: UidRange[], columns: string, extra = "", extraArgs: SqlStorageValue[] = []): MessageRow[] {
    if (ranges.length === 0) return [];
    if (ranges.length <= 50) {
      const where = ranges.map(() => "uid BETWEEN ? AND ?").join(" OR ");
      return this.sql
        .exec<MessageRow>(
          `SELECT ${columns} FROM messages WHERE folder_id = ? AND (${where}) ${extra} ORDER BY uid`,
          folderId,
          ...ranges.flat(),
          ...extraArgs,
        )
        .toArray();
    }
    return this.sql
      .exec<MessageRow>(`SELECT ${columns} FROM messages WHERE folder_id = ? ${extra} ORDER BY uid`, folderId, ...extraArgs)
      .toArray()
      .filter((r) => inRanges(r.uid, ranges));
  }

  private maxUid(folderId: number): number {
    return (
      this.sql.exec<{ m: number | null }>("SELECT MAX(uid) AS m FROM messages WHERE folder_id = ?", folderId).one().m ?? 0
    );
  }

  /** Index entries for a UID set, in ascending UID order. Pages by UID. */
  fetchByUids(opts: {
    folder: FolderRef;
    uids: string;
    fields: string[];
    changed_since?: number;
    limit?: number;
    cursor?: string;
  }): Page<MessageIndexEntry> {
    const folder = this.folderRow(opts.folder);
    const ranges = parseUidSet(opts.uids, this.maxUid(folder.id));
    if (!ranges) throw badRequest("Invalid UID set.");
    const after = Number(decodeCursor(opts.cursor)?.[0] ?? 0);
    const limit = Math.min(Math.max(opts.limit ?? 1000, 1), 5000);
    const fields = new Set(opts.fields);
    const columns = [
      SUMMARY_COLUMNS,
      fields.has("header") ? "header" : null,
      fields.has("structure") ? "structure" : null,
      fields.has("envelope") ? "envelope" : null,
    ]
      .filter(Boolean)
      .join(", ");
    const extra: string[] = ["AND uid > ?"];
    const args: SqlStorageValue[] = [after];
    if (opts.changed_since !== undefined) {
      extra.push("AND modseq > ?");
      args.push(opts.changed_since);
    }
    const rows = this.selectByUids(folder.id, ranges, columns, `${extra.join(" ")}`, args);
    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    return {
      items: page.map((row) => this.toIndexEntry(row, fields)),
      next_cursor: rows.length > limit && last ? encodeCursor([last.uid]) : null,
    };
  }

  private toIndexEntry(row: MessageRow, fields: Set<string>): MessageIndexEntry {
    const entry: MessageIndexEntry = toSummary(row);
    if (fields.has("header")) entry.header = row.header;
    if (fields.has("structure")) entry.structure = JSON.parse(row.structure);
    if (fields.has("envelope")) entry.envelope = JSON.parse(row.envelope);
    return entry;
  }

  /** One message with its index fields and the R2 key of its raw bytes. */
  getMessage(id: string): (MessageIndexEntry & { r2_key: string; references: string[] }) | null {
    const row = this.sql.exec<MessageRow>("SELECT * FROM messages WHERE id = ?", id).toArray()[0];
    if (!row) return null;
    return {
      ...this.toIndexEntry(row, new Set(["header", "structure", "envelope"])),
      r2_key: row.r2_key,
      references: JSON.parse(row.refs) as string[],
    };
  }

  changesSince(since: number, limit = 500): MessageChanges {
    const current = this.metaNumber("modseq");
    if (since < this.metaNumber("tombstone_floor")) {
      return { modseq: current, resync: true, messages: [], removed: [], folders_changed: true, more: false };
    }
    const cap = Math.min(Math.max(limit, 1), 2000);
    const rows = this.sql
      .exec<MessageRow>(
        `SELECT ${SUMMARY_COLUMNS} FROM messages WHERE modseq > ? ORDER BY modseq, seq LIMIT ?`,
        since,
        cap + 1,
      )
      .toArray();
    const more = rows.length > cap;
    const page = rows.slice(0, cap);
    // When truncated, stop at a modseq whose changes are all included.
    let upto = current;
    if (more) {
      const lastIncluded = page[page.length - 1]!.modseq;
      const firstExcluded = rows[cap]!.modseq;
      upto = lastIncluded === firstExcluded ? lastIncluded - 1 : lastIncluded;
    }
    const messages = page.filter((r) => r.modseq <= upto).map(toSummary);
    const removed = this.sql
      .exec<{ id: string; folder_id: number; uid: number; modseq: number }>(
        "SELECT id, folder_id, uid, modseq FROM removed WHERE modseq > ? AND modseq <= ? ORDER BY modseq",
        since,
        upto,
      )
      .toArray();
    const foldersModseq = this.metaNumber("folders_modseq");
    return {
      modseq: Math.max(upto, since),
      resync: false,
      messages,
      removed,
      folders_changed: foldersModseq > since && foldersModseq <= upto,
      more: more && upto > since,
    };
  }

  // ---------------------------------------------------------------- changing messages

  private selectTargets(req: { ids?: string[]; folder_id?: number; uids?: string }): MessageRow[] {
    if (req.ids?.length) {
      if (req.ids.length > 5000) throw badRequest("At most 5000 messages per request.");
      if (!req.ids.every((id) => typeof id === "string")) throw badRequest("ids must be message IDs, such as msg_….");
      const rows: MessageRow[] = [];
      for (let i = 0; i < req.ids.length; i += 100) {
        const chunk = req.ids.slice(i, i + 100);
        rows.push(
          ...this.sql
            .exec<MessageRow>(`SELECT * FROM messages WHERE id IN (${chunk.map(() => "?").join(",")})`, ...chunk)
            .toArray(),
        );
      }
      return rows.sort((a, b) => a.folder_id - b.folder_id || a.uid - b.uid);
    }
    if (req.folder_id !== undefined && req.uids !== undefined) {
      const folder = this.folderRow(req.folder_id);
      const ranges = parseUidSet(req.uids, this.maxUid(folder.id));
      if (!ranges) throw badRequest("Invalid UID set.");
      return this.selectByUids(folder.id, ranges, "*");
    }
    return [];
  }

  /** Removes rows, records tombstones and returns the R2 keys they pointed at. Call inside a transaction. */
  private removeRows(rows: MessageRow[], modseq: number): string[] {
    const now = Date.now();
    const keys = new Set<string>();
    const touched = new Set<number>();
    for (const r of rows) {
      this.sql.exec("DELETE FROM messages WHERE id = ?", r.id);
      this.sql.exec("DELETE FROM search WHERE rowid = ?", r.seq);
      this.sql.exec(
        "INSERT INTO removed (id, folder_id, uid, modseq, removed_at) VALUES (?, ?, ?, ?, ?)",
        r.id,
        r.folder_id,
        r.uid,
        modseq,
        now,
      );
      this.addStorage(-r.size);
      keys.add(r.r2_key);
      touched.add(r.folder_id);
    }
    for (const f of touched) this.sql.exec("UPDATE folders SET highest_modseq = ? WHERE id = ?", modseq, f);
    return [...keys];
  }

  /** Deletes the R2 objects that no message points at any more. */
  private async deleteUnreferenced(keys: string[]): Promise<void> {
    const orphans = keys.filter(
      (k) => this.sql.exec("SELECT 1 FROM messages WHERE r2_key = ? LIMIT 1", k).toArray().length === 0,
    );
    for (let i = 0; i < orphans.length; i += 1000) {
      try {
        await this.env.MESSAGES.delete(orphans.slice(i, i + 1000));
      } catch (err) {
        // The daily sweep removes objects that were left behind.
        console.error("R2 delete failed", err);
      }
    }
  }

  async batch(req: BatchRequest): Promise<BatchResult> {
    if (req.action === "move" || req.action === "copy") {
      if (req.to_folder_id === undefined) throw badRequest("to_folder_id is required.");
    }
    if (req.action === "flags" && !req.flags) throw badRequest("flags is required.");
    if (req.action === "categorize" && !(req.category === "primary" || CATEGORIES.includes(req.category!))) {
      throw badRequest(`category must be one of primary, ${CATEGORIES.join(", ")}.`);
    }
    let keys: string[] = [];
    const touched = new Set<number>();
    const result = this.ctx.storage.transactionSync((): BatchResult => {
      let rows = this.selectTargets(req);
      if (req.action === "expunge") {
        if (!req.ids?.length && req.uids === undefined) {
          if (req.folder_id === undefined) throw badRequest("folder_id is required.");
          rows = this.sql
            .exec<MessageRow>("SELECT * FROM messages WHERE folder_id = ? AND deleted = 1 ORDER BY uid", this.folderRow(req.folder_id).id)
            .toArray();
        } else rows = rows.filter((r) => r.deleted === 1);
      }
      const modified: string[] = [];
      if (req.unchanged_since !== undefined) {
        rows = rows.filter((r) => {
          if (r.modseq > req.unchanged_since!) {
            modified.push(r.id);
            return false;
          }
          return true;
        });
      }
      const items: BatchItem[] = [];
      let modseq = this.metaNumber("modseq");
      if (rows.length === 0) return { items, modified, modseq };
      modseq = this.nextModseq();

      switch (req.action) {
        case "flags": {
          for (const r of rows) {
            const before = rowFlags(r);
            const after = applyFlagChange(before, req.flags!);
            if (!sameFlags(before, after)) {
              const c = flagsToColumns(after);
              this.sql.exec(
                "UPDATE messages SET seen = ?, answered = ?, flagged = ?, deleted = ?, draft = ?, keywords = ?, modseq = ? WHERE id = ?",
                c.seen,
                c.answered,
                c.flagged,
                c.deleted,
                c.draft,
                c.keywords,
                modseq,
                r.id,
              );
              this.sql.exec("UPDATE folders SET highest_modseq = ? WHERE id = ?", modseq, r.folder_id);
              touched.add(r.folder_id);
              items.push({ id: r.id, folder_id: r.folder_id, uid: r.uid, modseq, flags: after });
            } else {
              items.push({ id: r.id, folder_id: r.folder_id, uid: r.uid, modseq: r.modseq, flags: before });
            }
          }
          return { items, modified, modseq };
        }
        case "move":
        case "copy": {
          const dest = this.folderRow(req.to_folder_id!);
          const now = Date.now();
          for (const r of rows) {
            if (req.action === "move" && r.folder_id === dest.id) {
              items.push({ id: r.id, folder_id: r.folder_id, uid: r.uid, modseq: r.modseq, flags: rowFlags(r), new_id: r.id, new_uid: r.uid });
              continue;
            }
            const newUid = dest.uid_next++;
            touched.add(r.folder_id);
            touched.add(dest.id);
            if (req.action === "move") {
              this.sql.exec("UPDATE messages SET folder_id = ?, uid = ?, modseq = ? WHERE id = ?", dest.id, newUid, modseq, r.id);
              this.sql.exec(
                "INSERT INTO removed (id, folder_id, uid, modseq, removed_at) VALUES (?, ?, ?, ?, ?)",
                r.id,
                r.folder_id,
                r.uid,
                modseq,
                now,
              );
              this.sql.exec("UPDATE folders SET highest_modseq = ? WHERE id = ?", modseq, r.folder_id);
              items.push({ id: r.id, folder_id: r.folder_id, uid: r.uid, modseq, flags: rowFlags(r), new_id: r.id, new_uid: newUid });
            } else {
              const newId = randomId("msg");
              const newSeq = this.sql
                .exec<{ seq: number }>(
                  `INSERT INTO messages (id, folder_id, uid, modseq, seen, answered, flagged, deleted, draft, keywords,
                    received_at, date, size, r2_key, header, structure, envelope, thread_id, thread_subject,
                    message_id, in_reply_to, refs, from_json, to_json, cc_json, subject, snippet, has_attachments, category)
                   SELECT ?, ?, ?, ?, seen, answered, flagged, deleted, draft, keywords,
                    received_at, date, size, r2_key, header, structure, envelope, thread_id, thread_subject,
                    message_id, in_reply_to, refs, from_json, to_json, cc_json, subject, snippet, has_attachments, category
                   FROM messages WHERE seq = ? RETURNING seq`,
                  newId,
                  dest.id,
                  newUid,
                  modseq,
                  r.seq,
                )
                .one().seq;
              this.sql.exec(
                "INSERT INTO search (rowid, sender, recipients, subject, body) SELECT ?, sender, recipients, subject, body FROM search WHERE rowid = ?",
                newSeq,
                r.seq,
              );
              this.addStorage(r.size);
              items.push({ id: r.id, folder_id: r.folder_id, uid: r.uid, modseq: r.modseq, flags: rowFlags(r), new_id: newId, new_uid: newUid });
            }
          }
          this.sql.exec("UPDATE folders SET uid_next = ?, highest_modseq = ? WHERE id = ?", dest.uid_next, modseq, dest.id);
          return { items, modified, modseq, dest_uid_validity: dest.uid_validity };
        }
        case "categorize": {
          // Inbox tabs are flaremail's own: nothing an IMAP client sees changes, so messages keep their modseq.
          const category = req.category === "primary" ? null : req.category!;
          for (const r of rows) {
            if (r.category !== category) {
              this.sql.exec("UPDATE messages SET category = ? WHERE id = ?", category, r.id);
              touched.add(r.folder_id);
            }
            const previous = (r.category as Category | null) ?? null;
            items.push({ id: r.id, folder_id: r.folder_id, uid: r.uid, modseq: r.modseq, flags: rowFlags(r), previous_category: previous });
          }
          return { items, modified, modseq };
        }
        case "delete":
        case "expunge": {
          keys = this.removeRows(rows, modseq);
          for (const r of rows) {
            touched.add(r.folder_id);
            items.push({ id: r.id, folder_id: r.folder_id, uid: r.uid, modseq, flags: rowFlags(r) });
          }
          return { items, modified, modseq };
        }
        default:
          throw badRequest("Unknown action.");
      }
    });
    if (keys.length) await this.deleteUnreferenced(keys);
    if (touched.size) this.notify(touched);
    return result;
  }

  async updateMessage(id: string, update: { flags?: FlagChange; folder_id?: number }): Promise<MessageSummary> {
    if (!this.getMessage(id)) throw notFound("Message");
    if (update.flags) await this.batch({ action: "flags", ids: [id], flags: update.flags });
    if (update.folder_id !== undefined) await this.batch({ action: "move", ids: [id], to_folder_id: update.folder_id });
    const row = this.sql.exec<MessageRow>(`SELECT ${SUMMARY_COLUMNS} FROM messages WHERE id = ?`, id).one();
    return toSummary(row);
  }

  async deleteMessage(id: string): Promise<void> {
    const result = await this.batch({ action: "delete", ids: [id] });
    if (result.items.length === 0) throw notFound("Message");
  }

  // ---------------------------------------------------------------- sender lists

  listSenderRules(): SenderRule[] {
    return this.sql
      .exec<{ pattern: string; action: string; created_at: number }>(
        "SELECT pattern, action, created_at FROM sender_rules ORDER BY pattern",
      )
      .toArray()
      .map((r) => ({ pattern: r.pattern, action: r.action as SenderAction, created_at: r.created_at }));
  }

  putSenderRule(pattern: string, action: SenderAction): SenderRule {
    const now = Date.now();
    this.sql.exec(
      "INSERT INTO sender_rules (pattern, action, created_at) VALUES (?, ?, ?) ON CONFLICT (pattern) DO UPDATE SET action = excluded.action",
      pattern,
      action,
      now,
    );
    return { pattern, action, created_at: now };
  }

  deleteSenderRule(pattern: string): boolean {
    return this.sql.exec("DELETE FROM sender_rules WHERE pattern = ?", pattern).rowsWritten > 0;
  }

  // ---------------------------------------------------------------- sending

  private sendsToday(): number {
    const today = new Date().toISOString().slice(0, 10);
    return this.meta("sends_day") === today ? this.metaNumber("sends_count") : 0;
  }

  /**
   * Starts a send: checks the idempotency key and the daily limit, and counts
   * the recipients against the limit.
   */
  beginSend(input: {
    idempotency_key: string | null;
    subject: string;
    recipients: string[];
    limit: number;
    original_message_id: string | null;
  }): BeginSendResult {
    return this.ctx.storage.transactionSync((): BeginSendResult => {
      if (input.idempotency_key) {
        const existing = this.sql
          .exec<{ state: string; result: string | null }>(
            "SELECT state, result FROM outbound WHERE idempotency_key = ?",
            input.idempotency_key,
          )
          .toArray()[0];
        if (existing?.result) return { status: "replay", result: JSON.parse(existing.result) as SendResult };
        if (existing) return { status: "in_progress" };
      }
      const today = new Date().toISOString().slice(0, 10);
      const used = this.sendsToday();
      if (used + input.recipients.length > input.limit) {
        return { status: "limit", sends_today: used, limit: input.limit };
      }
      this.setMeta("sends_day", today);
      this.setMeta("sends_count", used + input.recipients.length);
      const now = Date.now();
      const id = this.sql
        .exec<{ id: number }>(
          "INSERT INTO outbound (idempotency_key, subject, state, original_message_id, created_at, updated_at) VALUES (?, ?, 'sending', ?, ?, ?) RETURNING id",
          input.idempotency_key,
          input.subject,
          input.original_message_id,
          now,
          now,
        )
        .one().id;
      for (const address of new Set(input.recipients.map((r) => r.toLowerCase()))) {
        this.sql.exec(
          "INSERT INTO outbound_recipients (outbound_id, address, status) VALUES (?, ?, 'sending')",
          id,
          address,
        );
      }
      return { status: "started", outbound_id: id };
    });
  }

  completeSend(outboundId: number, result: SendResult): void {
    this.ctx.storage.transactionSync(() => {
      const now = Date.now();
      this.sql.exec(
        "UPDATE outbound SET state = 'sent', result = ?, sent_message_id = ?, updated_at = ? WHERE id = ?",
        JSON.stringify(result),
        result.sent_copy?.id ?? null,
        now,
        outboundId,
      );
      for (const id of result.cloudflare_message_ids) {
        this.sql.exec(
          "INSERT OR REPLACE INTO outbound_refs (cloudflare_message_id, outbound_id) VALUES (?, ?)",
          id,
          outboundId,
        );
      }
      this.sql.exec(
        "UPDATE outbound_recipients SET status = 'sent' WHERE outbound_id = ? AND status = 'sending'",
        outboundId,
      );
      for (const address of result.dropped) {
        this.sql.exec(
          "UPDATE outbound_recipients SET status = 'rejected', detail = 'suppressed' WHERE outbound_id = ? AND address = ?",
          outboundId,
          address.toLowerCase(),
        );
      }
    });
  }

  /** Undoes beginSend after Email Sending refused the message, so a retry can try again. */
  failSend(outboundId: number, recipientCount: number): void {
    this.ctx.storage.transactionSync(() => {
      this.sql.exec("DELETE FROM outbound_recipients WHERE outbound_id = ?", outboundId);
      this.sql.exec("DELETE FROM outbound WHERE id = ?", outboundId);
      if (this.meta("sends_day") === new Date().toISOString().slice(0, 10)) {
        this.setMeta("sends_count", Math.max(0, this.metaNumber("sends_count") - recipientCount));
      }
    });
  }

  applyDeliveryEvent(input: DeliveryEventInput): DeliveryEventResult {
    return this.ctx.storage.transactionSync((): DeliveryEventResult => {
      const ref = this.sql
        .exec<{ outbound_id: number }>(
          "SELECT outbound_id FROM outbound_refs WHERE cloudflare_message_id = ?",
          input.cloudflare_message_id,
        )
        .toArray()[0];
      if (!ref) return { matched: false };
      const outbound = this.sql
        .exec<{ subject: string; sent_message_id: string | null; original_message_id: string | null }>(
          "SELECT subject, sent_message_id, original_message_id FROM outbound WHERE id = ?",
          ref.outbound_id,
        )
        .one();
      const address = input.recipient.toLowerCase();
      const current = this.sql
        .exec<{ status: string }>(
          "SELECT status FROM outbound_recipients WHERE outbound_id = ? AND address = ?",
          ref.outbound_id,
          address,
        )
        .toArray()[0]?.status as DeliveryStatus | undefined;
      const rank: Record<DeliveryStatus, number> = {
        sending: 0,
        sent: 1,
        deferred: 2,
        delivered: 3,
        bounced: 3,
        failed: 3,
        rejected: 3,
        complained: 4,
      };
      const final = (s: DeliveryStatus | undefined) => s === "bounced" || s === "failed" || s === "rejected";
      const wasFinalFailure = final(current);
      if (current === undefined || rank[input.status] >= rank[current]) {
        this.sql.exec(
          `INSERT INTO outbound_recipients (outbound_id, address, status, detail) VALUES (?, ?, ?, ?)
           ON CONFLICT (outbound_id, address) DO UPDATE SET status = excluded.status, detail = excluded.detail`,
          ref.outbound_id,
          address,
          input.status,
          input.detail,
        );
        this.sql.exec("UPDATE outbound SET updated_at = ? WHERE id = ?", Date.now(), ref.outbound_id);
      }
      return {
        matched: true,
        outbound_id: ref.outbound_id,
        subject: outbound.subject,
        sent_message_id: outbound.sent_message_id,
        original_message_id: outbound.original_message_id,
        notify_failure: final(input.status) && !wasFinalFailure,
      };
    });
  }

  listOutbound(opts: { limit?: number; cursor?: string }): Page<OutboundMessage> {
    const limit = Math.min(Math.max(opts.limit ?? DEFAULT_PAGE, 1), MAX_PAGE);
    const before = Number(decodeCursor(opts.cursor)?.[0] ?? Number.MAX_SAFE_INTEGER);
    const rows = this.sql
      .exec<{ id: number; subject: string; created_at: number; updated_at: number; sent_message_id: string | null }>(
        "SELECT id, subject, created_at, updated_at, sent_message_id FROM outbound WHERE id < ? AND state = 'sent' ORDER BY id DESC LIMIT ?",
        before,
        limit + 1,
      )
      .toArray();
    const page = rows.slice(0, limit);
    const items = page.map((r): OutboundMessage => ({
      ...r,
      cloudflare_message_ids: this.sql
        .exec<{ cloudflare_message_id: string }>(
          "SELECT cloudflare_message_id FROM outbound_refs WHERE outbound_id = ?",
          r.id,
        )
        .toArray()
        .map((x) => x.cloudflare_message_id),
      recipients: this.sql
        .exec<{ address: string; status: string; detail: string | null }>(
          "SELECT address, status, detail FROM outbound_recipients WHERE outbound_id = ? ORDER BY address",
          r.id,
        )
        .toArray()
        .map((x) => ({ address: x.address, status: x.status as DeliveryStatus, detail: x.detail })),
    }));
    const last = page[page.length - 1];
    return { items, next_cursor: rows.length > limit && last ? encodeCursor([last.id]) : null };
  }
}
