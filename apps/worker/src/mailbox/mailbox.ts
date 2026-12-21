// The Mailbox Durable Object: one per mailbox, reached by mailbox ID.
//
// It holds the mailbox's folders, the message index (UIDs, flags, headers,
// MIME structure), the full-text search index, records of sent messages, and
// the open WebSockets that receive change notifications. Message bodies are
// in R2; rows here point at them by key.
//
// An object runs one request at a time, and every change happens inside one
// synchronous transaction, so UIDs and the change counter (modseq) only ever
// increase. Its tables are in schema.ts and search.ts; it applies the
// migrations it lacks when it starts.

import { DurableObject } from "cloudflare:workers";
import {
  and,
  asc,
  count,
  countDistinct,
  desc,
  eq,
  gt,
  gte,
  inArray,
  isNull,
  lt,
  lte,
  max,
  notExists,
  notInArray,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import { drizzle, type DrizzleSqliteDODatabase } from "drizzle-orm/durable-sqlite";
import { migrate } from "drizzle-orm/durable-sqlite/migrator";
import { alias, type AnySQLiteColumn } from "drizzle-orm/sqlite-core";
import { CATEGORIES, contactMatches, labelSearchName } from "@flaremail/api";
import type {
  Category,
  AppendResult,
  AssistantConversation,
  AssistantConversationDetail,
  AssistantMessage,
  ConversationCounts,
  ConversationSummary,
  Contact,
  BatchItem,
  BatchRequest,
  BatchResult,
  DeliveryStatus,
  DetailsFeedback,
  EmailAddress,
  Folder,
  FolderRole,
  FolderUids,
  LiveEvent,
  MailboxUsage,
  KeyDetails,
  MessageAi,
  MessageChanges,
  MessageIndexEntry,
  MessageSummary,
  MimePart,
  OutboundMessage,
  Page,
  SearchIndexStatus,
  SearchSort,
  SendResult,
  SenderAction,
  SenderRule,
  FlagChange,
} from "@flaremail/api";
import type { Bindings } from "../cloudflare/bindings";
import { cloudflarePlatform } from "../cloudflare/platform";
import type { Platform } from "../platform";
import { ApiError, badRequest, conflict, notFound } from "../lib/errors";
import { formatUidSet, parseUidSet, type UidRange } from "../lib/uidset";
import { applyFlagChange, flagsToColumns, rowFlags, sameFlags } from "./flags";
import { attachmentPreview, flattenAddresses } from "../mail/mime";
import { categorize } from "../mail/categories";
import { failureNoticeKey } from "../mail/notice";
import { unsubscribeFromHeader } from "../mail/unsubscribe";
import { randomId } from "../lib/crypto";
import migrations from "../../migrations/mailbox/migrations.js";
import {
  aiAnswers,
  assistantConversations,
  assistantMessages,
  contacts,
  deliveries,
  folders,
  imported,
  messages,
  meta,
  outbound,
  outboundRecipients,
  outboundRefs,
  removed,
  searchIndexDeletes,
  senderRules,
  spamExamples,
} from "./schema";
import { search } from "./search";
import { addSighting, CONTACTS_VERSION, contactSightings, type ContactSighting } from "./contacts";
import type {
  AiAnswerContent,
  AiAnswerKind,
  AiSourceMessage,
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
  ArrivalCheckInput,
  ArrivalQuestions,
  BatchOptions,
  PendingSpamExample,
  SearchIndexWork,
  StoredObject,
} from "./types";

const DAY = 24 * 60 * 60 * 1000;
/** Removal records are kept this long; a client that synced longer ago must reload. */
const TOMBSTONE_TTL = 30 * DAY;
const DELIVERY_KEY_TTL = 14 * DAY;
const DEFAULT_PAGE = 50;
const MAX_PAGE = 500;
/** How many messages emptying Trash or Junk deletes in each step. */
const EMPTY_PAGE = 500;
/** The most messages of one change that `changesSince` sends past its page; a larger change asks for a reload. */
const MAX_CHANGE_GROUP = 10_000;
/** Spam examples kept of each label; older ones are deleted as new ones come. */
const SPAM_EXAMPLES_KEPT = 500;
/** How much of a message's body its spam example's embedding is made from. */
const SPAM_EXAMPLE_TEXT = 2000;
/** How much of a message's body the writing model is given; it keeps less once quoted replies are dropped. */
const AI_SOURCE_TEXT = 16_000;
/** What the writing model made is kept this long, or until what it was made from changes. */
const AI_ANSWER_TTL = 30 * DAY;
/** Ask your inbox's conversations are kept this long after they were last added to. */
const ASSISTANT_TTL = 30 * DAY;
/** Conversations kept for each person; starting another deletes their oldest. */
const ASSISTANT_CONVERSATIONS_KEPT = 50;
/** Questions and answers in one conversation, after which it takes no more. */
const ASSISTANT_CONVERSATION_MESSAGES = 100;
/** Characters of the first question that name a conversation. */
const ASSISTANT_TITLE = 80;
/** Characters of a message's text that its vector for search by meaning is made from. */
const SEARCH_INDEX_TEXT = 2000;
/** Characters of the recipients that it is made from: a long Bcc list says little. */
const SEARCH_INDEX_RECIPIENTS = 300;
/** A search index job queued longer ago than this is taken as lost, and another is queued. */
const SEARCH_INDEX_JOB_STALE = 10 * 60 * 1000;
/** A send with no result after this long was stopped part way, and its idempotency key is let go. */
const STALE_SEND_MS = 15 * 60 * 1000;
/** Seconds a job waits on the queue, so that mail arriving together is embedded together. */
const SEARCH_INDEX_JOB_DELAY = 5;
/** Ranked search's candidates from the full-text index, the best by its own score. */
const RANKED_CANDIDATES = 200;
/** Reciprocal rank fusion's constant: a result's score from a list is 1 / (60 + its rank there). */
const RRF_K = 60;

const DEFAULT_FOLDERS: [string, FolderRole][] = [
  ["INBOX", "inbox"],
  ["Drafts", "drafts"],
  ["Sent", "sent"],
  ["Archive", "archive"],
  ["Junk", "junk"],
  ["Trash", "trash"],
];

const FOLDER_ROLES = new Set<string>(DEFAULT_FOLDERS.map(([, role]) => role));

type FolderRow = typeof folders.$inferSelect;
type MessageRow = typeof messages.$inferSelect;
type SpamLabel = (typeof spamExamples.$inferSelect)["label"];

/** What a flag change says of a message: marking it `$NotJunk` that it is good mail, `$Junk` that it is spam. */
function labelFromFlags(before: string[], after: string[]): SpamLabel | null {
  const had = new Set(before.map((f) => f.toLowerCase()));
  const added = (flag: string) => !had.has(flag) && after.some((f) => f.toLowerCase() === flag);
  return added("$notjunk") ? "ham" : added("$junk") ? "spam" : null;
}

/** What a move says of a message: into Junk, that it is spam; out of Junk, except to Trash, that it is good mail. */
function labelFromMove(spamFolders: { junk: number | null; trash: number | null }, from: number, to: number): SpamLabel | null {
  if (spamFolders.junk === null || from === to) return null;
  if (to === spamFolders.junk) return "spam";
  return from === spamFolders.junk && to !== spamFolders.trash ? "ham" : null;
}

/** Whether a sender rule or failed authentication sends a delivery to Junk, whatever the spam filter says. */
function decidedJunk(rule: SenderAction | null, junk: DeliverInput["junk"]): boolean {
  // An allow rule trusts a sender, not mail forged in its name: a DMARC failure stays in Junk.
  return rule === "block" || (junk.junk && (rule !== "allow" || junk.dmarc_failed));
}

/** Where a delivery goes, Inbox or Junk, with which flags, and what it keeps of the AI features' answers. */
function deliveryPlacement(rule: SenderAction | null, input: DeliverInput): { junk: boolean; flags: string[]; ai: MessageAi | null } {
  const decided = decidedJunk(rule, input.junk);
  // The spam filter only adds caution where neither a sender list nor authentication decided.
  const spam = rule === null && !input.junk.junk ? input.spam : undefined;
  const tab = decided ? undefined : input.tab;
  const junk = decided || spam?.action === "junk";
  // Key details make mail easier to act on, so mail that is junk or doubted gets none.
  const details = junk || spam?.action === "warning" ? undefined : input.details;
  const flags = junk ? ["$Junk"] : [];
  if (spam?.action === "junk" && spam.verdict === "phishing") flags.push("$Phishing");
  return { junk, flags, ai: keptAi({ spam, tab, details }) };
}

/** The AI features' answers that a message keeps, or null when there are none. */
function keptAi({ spam, tab, details }: Pick<MessageAi, "spam" | "tab" | "details">): MessageAi | null {
  return spam || tab || details ? { ...(spam && { spam }), ...(tab && { tab }), ...(details && { details }) } : null;
}

export type MessageFilter = "unread" | "read" | "starred" | "unstarred";

/** The columns of `messages`, or of an alias of it, that list conditions read. */
type ListColumns = Record<"folder_id" | "category" | "thread_id" | "seen" | "flagged" | "received_at" | "seq", AnySQLiteColumn>;

const MESSAGE_FILTERS: Record<MessageFilter, (t: ListColumns) => SQL> = {
  unread: (t) => eq(t.seen, 0),
  read: (t) => eq(t.seen, 1),
  starred: (t) => eq(t.flagged, 1),
  unstarred: (t) => eq(t.flagged, 0),
};

/**
 * In a list grouped by thread, each filter asks whether any message of a
 * conversation in the list passes a test, or whether none does.
 */
const CONVERSATION_FILTERS: Record<MessageFilter, { any: boolean; test: (t: ListColumns) => SQL }> = {
  unread: { any: true, test: (t) => eq(t.seen, 0) },
  read: { any: false, test: (t) => eq(t.seen, 0) },
  starred: { any: true, test: (t) => eq(t.flagged, 1) },
  unstarred: { any: false, test: (t) => eq(t.flagged, 1) },
};

/** Conversations among the rows grouped, and those with unread mail. */
const THREAD_COUNTS = {
  threads: countDistinct(messages.thread_id),
  unseen_threads: sql<number>`COUNT(DISTINCT CASE WHEN ${messages.seen} = 0 THEN ${messages.thread_id} END)`,
};

interface FolderStats {
  total: number;
  unseen: number;
  size: number;
  threads: ConversationCounts;
}

/** Which messages a list holds, for the `messages` table or an alias of it. */
type ListScope = (t: ListColumns) => SQL;

/** Mail in some inbox tabs; `primary` stands for mail in no category. */
function inCategories(t: ListColumns, categories: (Category | "primary")[]): SQL | undefined {
  if (categories.length === 0) return undefined;
  const named = categories.filter((c): c is Category => c !== "primary");
  return or(named.length ? inArray(t.category, named) : undefined, categories.includes("primary") ? isNull(t.category) : undefined);
}

/** What a message summary needs: every column but the header, MIME structure and the like. */
const SUMMARY = {
  seq: messages.seq,
  id: messages.id,
  folder_id: messages.folder_id,
  uid: messages.uid,
  modseq: messages.modseq,
  seen: messages.seen,
  answered: messages.answered,
  flagged: messages.flagged,
  deleted: messages.deleted,
  draft: messages.draft,
  keywords: messages.keywords,
  received_at: messages.received_at,
  date: messages.date,
  size: messages.size,
  thread_id: messages.thread_id,
  message_id: messages.message_id,
  in_reply_to: messages.in_reply_to,
  from_json: messages.from_json,
  to_json: messages.to_json,
  cc_json: messages.cc_json,
  subject: messages.subject,
  snippet: messages.snippet,
  has_attachments: messages.has_attachments,
  category: messages.category,
  r2_key: messages.r2_key,
};

type SummaryRow = Pick<MessageRow, keyof typeof SUMMARY>;

/** What changing or removing a message reads: its place, flags, size and object, not its header or structure. */
const TARGET = {
  seq: messages.seq,
  id: messages.id,
  folder_id: messages.folder_id,
  uid: messages.uid,
  modseq: messages.modseq,
  seen: messages.seen,
  answered: messages.answered,
  flagged: messages.flagged,
  deleted: messages.deleted,
  draft: messages.draft,
  keywords: messages.keywords,
  size: messages.size,
  r2_key: messages.r2_key,
  category: messages.category,
  thread_id: messages.thread_id,
};

type TargetRow = Pick<MessageRow, keyof typeof TARGET>;

/** A batch's item for a message moved or copied: where it now is. */
type PlacedItem = BatchItem & { new_id: string; new_uid: number };

/** What a batch's transaction leaves to do once it commits, and whether it keeps spam examples. */
interface BatchWork {
  /** Whether mail marked as spam or as good mail is kept as examples, while the spam filter is on. */
  learn: boolean;
  /** R2 keys of the messages removed, deleted when no message points at them. */
  keys: string[];
  /** Folders whose WebSockets are told of the change. */
  touched: Set<number>;
  /** Mail marked as spam or as good mail. */
  examples: Map<string, SpamLabel>;
}

/** Checks that a batch request has what its action needs. */
function checkBatch(req: BatchRequest): void {
  if ((req.action === "move" || req.action === "copy") && req.to_folder_id === undefined) throw badRequest("to_folder_id is required.");
  if (req.action === "flags" && !req.flags) throw badRequest("flags is required.");
  if (req.action === "categorize" && !(req.category === "primary" || CATEGORIES.includes(req.category!))) {
    throw badRequest(`category must be one of primary, ${CATEGORIES.join(", ")}.`);
  }
}

/**
 * The condition that a message of a folder has a UID in `ranges`. The ranges
 * go in as one JSON parameter, however many there are (SQLite allows only so
 * many bound parameters), and each is looked up in the folder's UID index.
 */
function uidsIn(folderId: number, ranges: UidRange[]): SQL {
  const json = JSON.stringify(ranges);
  return sql`${messages.uid} IN (SELECT m.uid FROM json_each(${json}) AS r CROSS JOIN ${messages} AS m WHERE m.folder_id = ${folderId} AND m.uid BETWEEN r.value ->> 0 AND r.value ->> 1)`;
}

function toSummary(row: SummaryRow): MessageSummary {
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
    category: row.category,
  };
}

const LIST = {
  ...SUMMARY,
  /** Folder and search pages also read the structure of messages with attachments, to name them. */
  attachment_structure: sql<string | null>`CASE WHEN ${messages.has_attachments} = 1 THEN ${messages.structure} END`,
  /** The header, only for mail from a list: the rest never need it read. */
  unsubscribe_header: sql<string | null>`CASE WHEN instr(lower(${messages.header}), 'list-unsubscribe:') > 0 THEN ${messages.header} END`,
  /** What key details found, without the rest of what AI features worked out. */
  details: sql<string | null>`json_extract(${messages.ai}, '$.details')`,
};

function toListSummary(
  row: SummaryRow & { attachment_structure: string | null; unsubscribe_header: string | null; details: string | null },
): MessageSummary {
  const summary = toSummary(row);
  if (row.details) summary.details = JSON.parse(row.details) as KeyDetails;
  if (row.attachment_structure) {
    summary.attachment_preview = attachmentPreview(JSON.parse(row.attachment_structure) as MimePart);
  }
  const unsubscribe = row.unsubscribe_header ? unsubscribeFromHeader(row.unsubscribe_header) : undefined;
  if (unsubscribe) summary.list_unsubscribe = unsubscribe;
  return summary;
}

/** How many rows a page of a list or a search holds: as many as asked, from 1 to MAX_PAGE. */
function pageSize(limit: number | undefined): number {
  return Math.min(Math.max(limit ?? DEFAULT_PAGE, 1), MAX_PAGE);
}

/** Counts a message in its conversation's summary; `listed` is whether it is in the list itself. */
function addToConversation(
  c: ConversationSummary,
  r: Pick<MessageRow, "id" | "seen" | "flagged" | "from_json"> & { listed: number },
): void {
  c.count++;
  if (r.listed) {
    c.ids.unshift(r.id);
    if (!r.seen) c.unread = true;
    if (r.flagged) c.flagged = true;
  }
  const from = r.from_json ? (JSON.parse(r.from_json) as EmailAddress) : null;
  if (!from) return;
  // Each sender once, where they first wrote.
  const address = from.address.toLowerCase();
  const known = c.senders.find((x) => x.address.toLowerCase() === address);
  if (known) known.unread ||= !r.seen;
  else c.senders.push({ name: from.name, address: from.address, unread: !r.seen });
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

interface SearchQuery {
  /** `in:` and `label:` terms, lower case. */
  folders: { op: "in" | "label"; name: string }[];
  /** `in:anywhere`: Junk and Trash too. */
  anywhere: boolean;
  is: MessageFilter[];
  categories: (Category | "primary")[];
  /** `has:attachment`. */
  attachment: boolean;
  /** Limits on when mail was received, as written; `timeRange` reads them. */
  times: TimeTerm[];
  /** The rest, for the full-text index. */
  text: string;
}

/**
 * Gmail's date operators: `after:` and `before:` a day (`2026/01/31`, `2026-01-31`, or
 * seconds since 1970), and `newer_than:` and `older_than:` a span (`7d`, `2w`, `6m`, `1y`).
 * `newer:` and `older:` are Gmail's other names for `after:` and `before:`.
 */
interface TimeTerm {
  op: "after" | "before" | "newer_than" | "older_than";
  value: string;
}

const DAY_VALUE = /^(?:\d{4}[/-]\d{1,2}[/-]\d{1,2}|\d{9,11})$/;
const SPAN_VALUE = /^\d{1,4}[dwmy]$/;

/** A narrowing operator: the values it takes, and how a value it takes narrows the query. A term with any other value stays text. */
interface SearchOperator {
  takes: (value: string) => boolean;
  read: (out: SearchQuery, value: string) => void;
}

/** `in:` and `label:` name a folder; `in:anywhere` takes in Junk and Trash. */
function folderOperator(op: "in" | "label"): SearchOperator {
  return {
    takes: (value) => value !== "",
    read: (out, value) => {
      if (op === "in" && value === "anywhere") out.anywhere = true;
      else out.folders.push({ op, name: labelSearchName(value) });
    },
  };
}

/** A date operator, kept as `op`, whose value is written as `pattern` wants. */
function timeOperator(op: TimeTerm["op"], pattern: RegExp): SearchOperator {
  return { takes: (value) => pattern.test(value), read: (out, value) => out.times.push({ op, value }) };
}

/** The narrowing operators by name, in a Map so that no name finds what objects inherit. */
const SEARCH_OPERATORS = new Map<string, SearchOperator>([
  ["in", folderOperator("in")],
  ["label", folderOperator("label")],
  ["is", { takes: (value) => value in MESSAGE_FILTERS, read: (out, value) => out.is.push(value as MessageFilter) }],
  [
    "category",
    {
      takes: (value) => value === "primary" || CATEGORIES.includes(value as Category),
      read: (out, value) => out.categories.push(value as Category | "primary"),
    },
  ],
  [
    "has",
    {
      takes: (value) => value === "attachment" || value === "attachments",
      read: (out) => {
        out.attachment = true;
      },
    },
  ],
  ["after", timeOperator("after", DAY_VALUE)],
  ["newer", timeOperator("after", DAY_VALUE)],
  ["before", timeOperator("before", DAY_VALUE)],
  ["older", timeOperator("before", DAY_VALUE)],
  ["newer_than", timeOperator("newer_than", SPAN_VALUE)],
  ["older_than", timeOperator("older_than", SPAN_VALUE)],
]);

/** Splits Gmail's narrowing operators (`in:`, `label:`, `is:`, `category:`, `has:`, dates) from the words of a search. */
export function parseSearchQuery(q: string): SearchQuery {
  const out: SearchQuery = { folders: [], anywhere: false, is: [], categories: [], attachment: false, times: [], text: "" };
  const rest: string[] = [];
  for (const m of q.matchAll(/(?:(\w+):)?(?:"([^"]*)"|(\S+))/g)) {
    const operator = m[1] === undefined ? undefined : SEARCH_OPERATORS.get(m[1].toLowerCase());
    const value = (m[2] ?? m[3] ?? "").toLowerCase();
    if (operator?.takes(value)) operator.read(out, value);
    else rest.push(m[0]);
  }
  out.text = rest.join(" ");
  return out;
}

/** Whether a search has operators besides `in:` and `label:` that narrow it, so that it needs no words. */
function isNarrowed(parsed: SearchQuery): boolean {
  return parsed.is.length > 0 || parsed.categories.length > 0 || parsed.attachment || parsed.times.length > 0;
}

/**
 * The folder an `in:` or `label:` term names. `in:` names a system folder by its role, as in
 * `in:spam`, or any folder by its name; `label:` only a folder the person made.
 */
function findSearchFolder<F extends Pick<FolderRow, "name" | "role">>(all: F[], term: SearchQuery["folders"][number]): F | undefined {
  const role = term.op === "in" ? IN_ROLES[term.name] : undefined;
  return role
    ? all.find((f) => f.role === role)
    : all.find((f) => (term.op === "in" || !f.role) && labelSearchName(f.name) === term.name);
}

/** How far ahead of UTC an IANA time zone is at an instant, in milliseconds; 0 for UTC or an unknown zone. */
function zoneOffset(timeZone: string | undefined, at: number): number {
  if (!timeZone) return 0;
  try {
    const name = new Intl.DateTimeFormat("en-US", { timeZone, timeZoneName: "longOffset" })
      .formatToParts(at)
      .find((p) => p.type === "timeZoneName")?.value;
    const m = name && /GMT([+-])(\d{2}):(\d{2})/.exec(name);
    return m ? (m[1] === "-" ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3])) * 60_000 : 0;
  } catch {
    return 0;
  }
}

/** The start of a day as `after:` and `before:` write it, in `timeZone`; or a time in seconds. */
function dayStart(value: string, timeZone: string | undefined): number {
  if (/^\d+$/.test(value)) return Number(value) * 1000;
  const [y, m, d] = value.split(/[/-]/).map(Number) as [number, number, number];
  const utc = Date.UTC(y, m - 1, d);
  // The zone's offset at its own midnight, which differs from UTC midnight's around a change of clocks.
  return utc - zoneOffset(timeZone, utc - zoneOffset(timeZone, utc));
}

/** `now` less a span such as `7d` or `6m`; months and years by the calendar. */
function spanBefore(value: string, now: number): number {
  const n = Number(value.slice(0, -1));
  const at = new Date(now);
  switch (value.at(-1)) {
    case "d":
      return now - n * DAY;
    case "w":
      return now - n * 7 * DAY;
    case "m":
      return at.setUTCMonth(at.getUTCMonth() - n);
    default:
      return at.setUTCFullYear(at.getUTCFullYear() - n);
  }
}

/**
 * The received times that date operators allow: from `since`, and before `until`. As in
 * Gmail, `after:` takes the day it names and `before:` stops at its start; days are read in
 * `timeZone`, an IANA name such as `Asia/Dhaka`, or else UTC.
 */
export function timeRange(times: TimeTerm[], now: number, timeZone?: string): { since: number | null; until: number | null } {
  let since: number | null = null;
  let until: number | null = null;
  for (const t of times) {
    const at = t.op === "after" || t.op === "before" ? dayStart(t.value, timeZone) : spanBefore(t.value, now);
    if (t.op === "after" || t.op === "newer_than") since = Math.max(since ?? at, at);
    else until = Math.min(until ?? at, at);
  }
  return { since, until };
}

/** The search index's columns that `from:`, `to:`, `cc:`, `subject:` and `body:` search. */
const FTS_COLUMNS: Record<string, string> = {
  from: "sender",
  to: "recipients",
  cc: "recipients",
  subject: "subject",
  body: "body",
};

/** One term of a search as an FTS5 expression: a quoted phrase, or words that each match as a prefix; null when it has no word. */
function ftsTerm(field: string | undefined, phrase: string | undefined, word: string | undefined): string | null {
  const column = field && FTS_COLUMNS[field];
  let text = phrase ?? word ?? "";
  if (field && !column) text = `${field}:${text}`;
  // Keep only characters the tokenizer indexes; the rest separate words.
  const tokens = text
    .split(/[^\p{L}\p{N}_]+/u)
    .filter(Boolean)
    .map((t) => `"${t.replace(/"/g, '""')}"`);
  if (tokens.length === 0) return null;
  const expr = phrase !== undefined ? tokens.join(" + ") : tokens.map((t) => `${t}*`).join(" ");
  return column ? `${column} : (${expr})` : `(${expr})`;
}

/**
 * Turns free text into an FTS5 query. Supports `from:`, `to:`, `subject:`, `body:`, quoted
 * phrases, and as in Gmail `OR` in capitals between two terms, for either: `rent invoice OR bill`
 * is rent and either invoice or bill.
 */
export function buildFtsQuery(q: string): string | null {
  // Terms that must all match, each one term or several of which one will do.
  const groups: string[][] = [];
  let or = false;
  const re = /(?:(\w+):)?(?:"([^"]*)"|(\S+))/g;
  for (const m of q.matchAll(re)) {
    const field = m[1]?.toLowerCase();
    if (!field && m[3] === "OR") {
      or = groups.length > 0;
      continue;
    }
    const term = ftsTerm(field, m[2], m[3]);
    if (term === null) continue;
    if (or) groups.at(-1)!.push(term);
    else groups.push([term]);
    or = false;
  }
  if (!groups.length) return null;
  return groups.map((g) => (g.length > 1 ? `(${g.join(" OR ")})` : g[0])).join(" AND ");
}

/**
 * Stops a mailbox made before flaremail used Drizzle's migrations. Its tables
 * were created by hand-written SQL and versioned by `meta.schema_version`; the
 * migrator would try to create them again and fail with "table already
 * exists". Its data is not converted: such a deployment starts again with a
 * new D1 database and new mailboxes.
 */
export function refuseLegacySchema(storage: SqlStorage): void {
  const tables = new Set(
    storage
      .exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('__drizzle_migrations', 'meta', 'folders', 'messages')")
      .toArray()
      .map((r) => r.name),
  );
  if (tables.has("__drizzle_migrations") || tables.size === 0) return;
  throw new Error(
    "This mailbox was created by a version of flaremail from before its storage moved to Drizzle migrations " +
      "(commit 1467d77, \"Use Drizzle ORM for D1 and the Mailbox objects\"), and this version cannot open it. " +
      "Its data is not converted: the deployment needs a fresh D1 database and new mailboxes.",
  );
}

export class Mailbox extends DurableObject<Bindings> {
  private db: DrizzleSqliteDODatabase;

  constructor(ctx: DurableObjectState, env: Bindings) {
    super(ctx, env);
    this.db = drizzle(ctx.storage);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
    ctx.blockConcurrencyWhile(async () => {
      refuseLegacySchema(ctx.storage.sql);
      await migrate(this.db, migrations);
      this.seed();
      if ((await ctx.storage.getAlarm()) === null) await ctx.storage.setAlarm(Date.now() + DAY);
    });
  }

  private get platform(): Platform {
    return cloudflarePlatform(this.env);
  }

  // ---------------------------------------------------------------- schema

  /** Gives a new mailbox its system folders and counters. */
  private seed(): void {
    if (this.meta("modseq") !== undefined) return;
    this.ctx.storage.transactionSync(() => {
      const now = Date.now();
      let validity = Math.floor(now / 1000);
      for (const [name, role] of DEFAULT_FOLDERS) {
        this.db.insert(folders).values({ name, role, uid_validity: validity++, created_at: now }).run();
      }
      this.setMeta("last_uid_validity", validity);
      this.setMeta("storage_bytes", 0);
      this.setMeta("tombstone_floor", 0);
      this.setMeta("folders_modseq", 1);
      this.setMeta("modseq", 1);
    });
  }

  private meta(key: string): string | undefined {
    return this.db.select({ value: meta.value }).from(meta).where(eq(meta.key, key)).get()?.value;
  }

  private setMeta(key: string, value: string | number): void {
    this.db
      .insert(meta)
      .values({ key, value: String(value) })
      .onConflictDoUpdate({ target: meta.key, set: { value: String(value) } })
      .run();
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
      const pruned = this.db
        .select({ m: max(removed.modseq) })
        .from(removed)
        .where(lt(removed.removed_at, cutoff))
        .get()?.m;
      if (pruned) {
        this.db.delete(removed).where(lte(removed.modseq, pruned)).run();
        this.setMeta("tombstone_floor", Math.max(this.metaNumber("tombstone_floor"), pruned));
      }
      this.db.delete(deliveries).where(lt(deliveries.created_at, now - DELIVERY_KEY_TTL)).run();
      this.db.delete(aiAnswers).where(lt(aiAnswers.created_at, now - AI_ANSWER_TTL)).run();
      this.deleteAssistantConversations(lt(assistantConversations.updated_at, now - ASSISTANT_TTL));
    });
    // In case a search index job was lost.
    if (this.searchIndexPending()) await this.queueSearchIndex();
    await this.ctx.storage.setAlarm(now + DAY);
  }

  usage(): MailboxUsage {
    return {
      storage_bytes: this.metaNumber("storage_bytes"),
      message_count: this.db.select({ n: count() }).from(messages).get()!.n,
      sends_today: this.sendsToday(),
      modseq: this.metaNumber("modseq"),
    };
  }

  /** Whether some message still points at an R2 key. */
  private isReferenced(key: string): boolean {
    return this.db.select({ one: sql`1` }).from(messages).where(eq(messages.r2_key, key)).limit(1).get() !== undefined;
  }

  /** Of the given R2 keys, returns those that some message still points at. */
  referencedKeys(keys: string[]): string[] {
    return keys.filter((key) => this.isReferenced(key));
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
        ? this.db.select().from(folders).where(eq(folders.id, ref)).get()
        : FOLDER_ROLES.has(ref)
          ? this.db.select().from(folders).where(eq(folders.role, ref)).get()
          : undefined;
    if (!row) throw notFound("Folder");
    return row;
  }

  private folderByName(name: string): FolderRow | undefined {
    return this.db.select().from(folders).where(eq(folders.name, name)).get();
  }

  /**
   * The folders inside `name`, at any depth. Matched exactly, not with LIKE, which ignores
   * case: folder names are case-sensitive, so "projects/B" is not inside "Projects".
   */
  private subfolders(name: string) {
    return this.db
      .select({ id: folders.id, name: folders.name })
      .from(folders)
      .where(sql`instr(${folders.name}, ${`${name}/`}) = 1`);
  }

  /** The IDs of the folders with these roles, as a subquery. */
  private foldersWithRoles(roles: FolderRole[]) {
    return this.db.select({ id: folders.id }).from(folders).where(inArray(folders.role, roles));
  }

  private folderStats(): Map<number, FolderStats> {
    const stats = new Map<number, FolderStats>();
    const rows = this.db
      .select({
        folder_id: messages.folder_id,
        total: count(),
        unseen: sql<number | null>`SUM(${messages.seen} = 0)`,
        size: sql<number | null>`SUM(${messages.size})`,
        ...THREAD_COUNTS,
      })
      .from(messages)
      .groupBy(messages.folder_id)
      .all();
    for (const r of rows) {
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
      role: row.role,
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
    const rows = this.db
      .select({
        category: messages.category,
        total: count(),
        unseen: sql<number | null>`SUM(${messages.seen} = 0)`,
        ...THREAD_COUNTS,
      })
      .from(messages)
      .where(and(eq(messages.folder_id, folderId), sql`${messages.category} IS NOT NULL`))
      .groupBy(messages.category)
      .all();
    for (const r of rows) {
      if (!r.category) continue;
      stats[r.category] = {
        total: r.total,
        unseen: r.unseen ?? 0,
        threads: { total: r.threads, unseen: r.unseen_threads },
      };
    }
    return stats;
  }

  listFolders(): Folder[] {
    const stats = this.folderStats();
    return this.db
      .select()
      .from(folders)
      .orderBy(sql`CASE WHEN ${folders.role} = 'inbox' THEN 0 ELSE 1 END`, folders.name)
      .all()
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

  /** Creates a folder at `path`. Call inside a transaction. */
  private insertFolder(path: string, modseq: number): FolderRow {
    return this.db
      .insert(folders)
      .values({ name: path, uid_validity: this.nextUidValidity(), highest_modseq: modseq, created_at: Date.now() })
      .returning()
      .get();
  }

  createFolder(name: string): Folder {
    const clean = this.validateFolderName(name);
    const created = this.ctx.storage.transactionSync(() => {
      if (this.folderByName(clean)) throw conflict(`A folder named ${clean} already exists.`);
      const levels = clean.split("/");
      const modseq = this.nextModseq();
      let id = 0;
      for (let i = 1; i <= levels.length; i++) {
        const path = levels.slice(0, i).join("/");
        id = (this.folderByName(path) ?? this.insertFolder(path, modseq)).id;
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
        if (this.folderByName(name)) throw conflict(`A folder named ${name} already exists.`);
        const children = this.subfolders(row.name).all();
        const rename = (id: number, to: string) =>
          this.db.update(folders).set({ name: to, highest_modseq: modseq }).where(eq(folders.id, id)).run();
        rename(row.id, name);
        for (const child of children) rename(child.id, name + child.name.slice(row.name.length));
      }
      if (update.subscribed !== undefined) {
        this.db
          .update(folders)
          .set({ subscribed: update.subscribed ? 1 : 0 })
          .where(eq(folders.id, row.id))
          .run();
      }
      this.setMeta("folders_modseq", modseq);
    });
    this.notify([row.id], true);
    return this.getFolder(row.id);
  }

  async deleteFolder(ref: FolderRef): Promise<void> {
    const row = this.folderRow(ref);
    if (row.role) throw badRequest(`The ${row.role} folder cannot be deleted.`);
    if (this.subfolders(row.name).limit(1).get()) throw conflict("Delete or move the folders inside this one first.");
    const { keys, removed } = this.ctx.storage.transactionSync(() => {
      const rows = this.db.select(TARGET).from(messages).where(eq(messages.folder_id, row.id)).all();
      const modseq = this.nextModseq();
      const removedKeys = this.removeRows(rows, modseq);
      this.db.delete(folders).where(eq(folders.id, row.id)).run();
      this.setMeta("folders_modseq", modseq);
      return { keys: removedKeys, removed: rows.length };
    });
    await this.deleteUnreferenced(keys);
    if (removed) await this.queueSearchIndex();
    this.notify([row.id], true);
  }

  /** With `removedSince`, also the UIDs that left the folder after that modseq (IMAP QRESYNC). */
  folderUids(ref: FolderRef, removedSince?: number): FolderUids {
    const row = this.folderRow(ref);
    const uids: number[] = [];
    let unseen = 0;
    let firstUnseen: number | null = null;
    const rows = this.db
      .select({ uid: messages.uid, seen: messages.seen })
      .from(messages)
      .where(eq(messages.folder_id, row.id))
      .orderBy(asc(messages.uid))
      .all();
    for (const r of rows) {
      uids.push(r.uid);
      if (!r.seen) {
        unseen++;
        firstUnseen ??= r.uid;
      }
    }
    const result: FolderUids = {
      folder_id: row.id,
      uid_validity: row.uid_validity,
      uid_next: row.uid_next,
      highest_modseq: Math.max(row.highest_modseq, 1),
      total: uids.length,
      unseen,
      first_unseen_uid: firstUnseen,
      uids: formatUidSet(uids),
    };
    if (removedSince !== undefined) result.removed = this.removedUids(row.id, removedSince);
    return result;
  }

  /**
   * The UIDs that left a folder after a modseq, from the removal records, or
   * null when they no longer reach back that far.
   */
  private removedUids(folderId: number, since: number): string | null {
    if (since < this.metaNumber("tombstone_floor")) return null;
    const rows = this.db
      .selectDistinct({ uid: removed.uid })
      .from(removed)
      .where(and(gt(removed.modseq, since), eq(removed.folder_id, folderId)))
      .orderBy(asc(removed.uid))
      .all();
    return formatUidSet(rows.map((r) => r.uid));
  }

  // ---------------------------------------------------------------- storing messages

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

  /** Inserts a message row and its search entry. Call inside a transaction. */
  private insertMessage(
    folder: FolderRow,
    obj: StoredObject,
    flags: string[],
    modseq: number,
    ai: MessageAi | null = null,
  ): { id: string; uid: number } {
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
    this.addStorage(obj.size);
    const { from, to, cc, envelope } = obj.index;
    this.noteContacts(contactSightings(folder.role, { from, to, cc, bcc: flattenAddresses(envelope.bcc) }), obj.received_at);
    return { id, uid };
  }

  // ---------------------------------------------------------------- contacts

  /** Counts one more message, which arrived or was sent `at`, for the people it names. Call inside a transaction. */
  private noteContacts(sightings: ContactSighting[], at: number): void {
    for (const s of sightings) {
      const row = this.db.select().from(contacts).where(eq(contacts.address, s.address)).get();
      const next = addSighting(row, s, at);
      this.db.insert(contacts).values(next).onConflictDoUpdate({ target: contacts.address, set: next }).run();
    }
  }

  /**
   * Builds the contacts from the mail already stored, once for a mailbox made before
   * them, and again when the rules that pick them change (CONTACTS_VERSION).
   */
  private buildContacts(): void {
    if (this.metaNumber("contacts_version") === CONTACTS_VERSION) return;
    this.ctx.storage.transactionSync(() => {
      const built = new Map<string, Contact>();
      // A raw cursor reads one row at a time, where Drizzle would hold every message at once.
      const rows = this.ctx.storage.sql.exec<{ role: FolderRole | null; from_json: string | null; to_json: string; cc_json: string; envelope: string | null; received_at: number }>(
        `SELECT f.role, m.from_json, m.to_json, m.cc_json, CASE WHEN f.role = 'sent' THEN m.envelope END AS envelope, m.received_at
         FROM messages m JOIN folders f ON f.id = m.folder_id
         WHERE f.role IS NULL OR f.role NOT IN ('drafts', 'junk', 'trash')`,
      );
      for (const r of rows) {
        const sightings = contactSightings(r.role, {
          from: r.from_json ? (JSON.parse(r.from_json) as EmailAddress) : null,
          to: JSON.parse(r.to_json) as EmailAddress[],
          cc: JSON.parse(r.cc_json) as EmailAddress[],
          bcc: r.envelope ? flattenAddresses((JSON.parse(r.envelope) as IndexFields["envelope"]).bcc) : [],
        });
        for (const s of sightings) built.set(s.address, addSighting(built.get(s.address), s, r.received_at));
      }
      this.db.delete(contacts).run();
      for (const c of built.values()) this.db.insert(contacts).values(c).run();
      this.setMeta("contacts_version", CONTACTS_VERSION);
    });
  }

  /**
   * The contacts matching `q`, or all of them, best first: those written to often and
   * lately, then those heard from. Leaves out `exclude`, the mailbox's own addresses.
   */
  contacts(opts: { q?: string; limit: number; exclude?: string[] }): Contact[] {
    this.buildContacts();
    const q = opts.q?.trim() ?? "";
    const exclude = new Set(opts.exclude);
    // Each message written to them counts four times one from them, of which at most ten
    // count, so a mailing list does not outrank people; the score halves after 60 days.
    const score = sql`(${contacts.sent_count} * 4 + min(${contacts.received_count}, 10)) / (1.0 + max(0, ${Date.now()} - ${contacts.last_at}) * 1.0 / ${60 * DAY})`;
    const query = this.db.select().from(contacts).orderBy(desc(score), desc(contacts.last_at), asc(contacts.address));
    // Without a query the best are the first rows; with one, they are checked in order until enough match.
    const rows = q ? query.all() : query.limit(opts.limit + exclude.size).all();
    const out: Contact[] = [];
    for (const r of rows) {
      if (exclude.has(r.address) || (q && !contactMatches(r, q))) continue;
      out.push(r);
      if (out.length >= opts.limit) break;
    }
    return out;
  }

  private senderRule(sender: string | null): SenderAction | null {
    if (!sender) return null;
    const at = sender.lastIndexOf("@");
    const domain = at >= 0 ? sender.slice(at) : null;
    const rows = this.db
      .select({ pattern: senderRules.pattern, action: senderRules.action })
      .from(senderRules)
      .where(inArray(senderRules.pattern, [sender, domain ?? sender]))
      .all();
    // A rule for the exact address wins over one for its domain.
    const exact = rows.find((r) => r.pattern === sender);
    return (exact ?? rows[0])?.action ?? null;
  }

  private hasDelivery(key: string): boolean {
    return this.db.select({ one: sql`1` }).from(deliveries).where(eq(deliveries.key, key)).get() !== undefined;
  }

  /** Whether the mailbox has sent mail to an address: through flaremail, or as mail in Sent, such as a mail app's copy or imported mail. */
  private hasWrittenTo(address: string): boolean {
    const sent = this.db
      .select({ one: sql`1` })
      .from(outboundRecipients)
      .where(eq(outboundRecipients.address, address))
      .limit(1)
      .get();
    if (sent) return true;
    // The search index's recipients column holds each message's To, Cc and Bcc, as "name address" words.
    const words = address.split(/[^\p{L}\p{N}_]+/u).filter(Boolean);
    if (words.length === 0) return false;
    const phrase = `recipients : (${words.map((w) => `"${w.replace(/"/g, '""')}"`).join(" + ")})`;
    const hit = this.db
      .select({ one: sql`1` })
      .from(search)
      .innerJoin(messages, eq(messages.seq, search.rowid))
      .where(
        and(
          sql`${search} MATCH ${phrase}`,
          inArray(messages.folder_id, this.foldersWithRoles(["sent"])),
          sql`instr(' ' || lower(${search.recipients}) || ' ', ${` ${address} `}) > 0`,
        ),
      )
      .limit(1)
      .get();
    return hit !== undefined;
  }

  /** Whether In-Reply-To or References names a message the mailbox sent. */
  private repliesToOwnMail(refs: string[]): boolean {
    const ids = [...new Set(refs.filter(Boolean))].slice(-21);
    if (ids.length === 0) return false;
    const inSent = this.db
      .select({ one: sql`1` })
      .from(messages)
      .where(and(inArray(messages.message_id, ids), inArray(messages.folder_id, this.foldersWithRoles(["sent"]))))
      .limit(1)
      .get();
    if (inSent) return true;
    // Email Sending gives what it sends a Message-ID of its own.
    return this.db.select({ one: sql`1` }).from(outboundRefs).where(inArray(outboundRefs.cloudflare_message_id, ids)).limit(1).get() !== undefined;
  }

  /**
   * Which of the classifier's questions to ask about a delivery, and how to look for key
   * details, for the features that `input` says are on. Nothing is asked or looked for in a
   * retry of a delivery already stored, or in mail that a block rule or failed authentication
   * sends to Junk. Neither question is asked about mail from an address the mailbox has
   * written to, or replies to the mailbox's own mail: people's mail stays in Primary, and key
   * details in it come from patterns, never the model. The spam filter also skips allowed
   * senders, and mail that failed authentication but that an allow rule lets in.
   */
  arrivalQuestions(input: ArrivalCheckInput): ArrivalQuestions {
    const none: ArrivalQuestions = { spam: false, tab: false, details: "none" };
    if ((!input.spam_filter && !input.smart_tabs && !input.key_details) || this.hasDelivery(input.dedupe_key)) return none;
    const rule = this.senderRule(input.sender);
    if (decidedJunk(rule, input.junk)) return none;
    const spam = input.spam_filter && rule === null && !input.junk.junk;
    if (!spam && !input.smart_tabs && !input.key_details) return none;
    // People's mail: no question, and key details from patterns alone.
    if (this.isPeoplesMail(input.sender, input.refs)) return { ...none, details: input.key_details ? "patterns" : "none" };
    return { spam, tab: input.smart_tabs, details: input.key_details ? "model" : "none" };
  }

  /** Whether mail is from an address the mailbox has written to, or replies to the mailbox's own mail. */
  private isPeoplesMail(sender: string | null, refs: string[]): boolean {
    return (!!sender && this.hasWrittenTo(sender.toLowerCase())) || this.repliesToOwnMail(refs);
  }

  /** Stores an incoming message in Inbox or Junk, or a delivery-failure notice. Called once per mailbox for each delivery. */
  async deliver(input: DeliverInput): Promise<DeliverResult> {
    const result = this.ctx.storage.transactionSync((): DeliverResult => {
      if (this.hasDelivery(input.dedupe_key)) return { status: "duplicate" };
      if (input.quota_bytes !== null && this.metaNumber("storage_bytes") + input.size > input.quota_bytes) {
        return { status: "full" };
      }
      const { junk, flags, ai } = deliveryPlacement(this.senderRule(input.sender), input);
      const folder = this.folderRow(junk ? "junk" : "inbox");
      const modseq = this.nextModseq();
      const { id, uid } = this.insertMessage(folder, input, flags, modseq, ai);
      this.db.insert(deliveries).values({ key: input.dedupe_key, message_id: id, created_at: Date.now() }).run();
      return { status: "stored", id, folder_id: folder.id, uid, junk, ...(ai && { ai }) };
    });
    if (result.status === "stored") {
      this.notify([result.folder_id]);
      await this.queueSearchIndex();
    }
    return result;
  }

  /** Stores a message in a folder: imports, drafts, IMAP APPEND, Sent copies and notices. */
  async append(input: AppendInput): Promise<AppendResult> {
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
    await this.queueSearchIndex();
    return result;
  }

  // ---------------------------------------------------------------- imports

  /** The folder an import names, or null when it does not exist yet. */
  private importFolderRow(folder: ImportFolder): FolderRow | null {
    const where = "role" in folder ? eq(folders.role, folder.role) : eq(folders.name, folder.name);
    return this.db.select().from(folders).where(where).get() ?? null;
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
      row = this.folderByName(path);
      if (row) continue;
      row = this.insertFolder(path, modseq());
      created = true;
    }
    if (created) this.setMeta("folders_modseq", modseq());
    return { row: row!, created };
  }

  private hasImport(c: ImportCandidate): boolean {
    if (c.key && this.db.select({ one: sql`1` }).from(imported).where(eq(imported.key, c.key)).get()) return true;
    if (!c.message_id) return false;
    // The same message in the same folder, such as one forwarded here before the move, or imported from a file.
    const folder = this.importFolderRow(c.folder);
    if (!folder) return false;
    const found = this.db
      .select({ one: sql`1` })
      .from(messages)
      .where(and(eq(messages.message_id, c.message_id), eq(messages.folder_id, folder.id)))
      .limit(1)
      .get();
    return found !== undefined;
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
  async importMessages(items: ImportItem[], quotaBytes: number | null): Promise<ImportItemResult[]> {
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
          this.db.insert(imported).values({ key: item.key, message_id: id, created_at: Date.now() }).onConflictDoNothing().run();
        }
        folderIds.add(row.id);
        return { status: "stored", id, folder_id: row.id };
      });
    });
    if (folderIds.size > 0 || foldersChanged) this.notify(folderIds, foldersChanged);
    if (folderIds.size > 0) await this.queueSearchIndex();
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
    const limit = pageSize(opts.limit);
    if (opts.thread !== undefined) return this.threadMessages(opts.thread);
    const cursor = decodeCursor(opts.cursor);
    const scope = this.listScope(opts.folder, opts.categories ?? []);

    // The list's own rows are `messages`; the subqueries below read it again under other names.
    const m = messages;
    const filter = opts.is;
    const where: (SQL | undefined)[] = [scope(m), filter && MESSAGE_FILTERS[filter](m)];
    if (opts.group === "thread") where.push(...this.conversationHeads(scope, filter));
    if (cursor) {
      const [time, seq] = [Number(cursor[0]), Number(cursor[1])];
      where.push(or(lt(m.received_at, time), and(eq(m.received_at, time), lt(m.seq, seq))));
    }
    const rows = this.db
      .select(LIST)
      .from(m)
      .where(and(...where))
      .orderBy(desc(m.received_at), desc(m.seq))
      .limit(limit + 1)
      .all();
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

  /** A conversation's messages, oldest first, wherever they are. */
  private threadMessages(threadId: string): Page<MessageSummary> {
    const rows = this.db
      .select(SUMMARY)
      .from(messages)
      .where(eq(messages.thread_id, threadId))
      .orderBy(asc(messages.received_at), asc(messages.seq))
      .limit(MAX_PAGE)
      .all();
    return { items: rows.map(toSummary), next_cursor: null };
  }

  /** Which messages a list holds: a folder's, or with `all` every folder's but Junk and Trash, in some inbox tabs if given. */
  private listScope(folder: FolderRef | "all" | undefined, categories: (Category | "primary")[]): ListScope {
    const folderId = folder === "all" ? null : this.folderRow(folder ?? "inbox").id;
    return (t) =>
      and(
        folderId === null ? notInArray(t.folder_id, this.foldersWithRoles(["junk", "trash"])) : eq(t.folder_id, folderId),
        inCategories(t, categories),
      )!;
  }

  /**
   * The conditions that leave one row per conversation in a list grouped by thread: its newest
   * message there, of those that pass `filter`.
   */
  private conversationHeads(scope: ListScope, filter: MessageFilter | undefined): SQL[] {
    const m = messages;
    // A conversation's newest message in the list stands for it.
    const n = alias(messages, "n");
    const newer = this.db
      .select({ one: sql`1` })
      .from(n)
      .where(
        and(
          eq(n.thread_id, m.thread_id),
          scope(n),
          filter && MESSAGE_FILTERS[filter](n),
          or(gt(n.received_at, m.received_at), and(eq(n.received_at, m.received_at), gt(n.seq, m.seq))),
        ),
      );
    if (!filter || CONVERSATION_FILTERS[filter].any) return [notExists(newer)];
    // A read conversation has no unread message in the list, an unstarred one no starred message.
    const o = alias(messages, "o");
    const other = this.db
      .select({ one: sql`1` })
      .from(o)
      .where(and(eq(o.thread_id, m.thread_id), scope(o), CONVERSATION_FILTERS[filter].test(o)));
    return [notExists(newer), notExists(other)];
  }

  /** What a list grouped by thread shows of each conversation. */
  private conversations(threadIds: string[], scope: ListScope): Map<string, ConversationSummary> {
    // One parameter for the whole list, which can be longer than the limit on bound parameters.
    const ids = JSON.stringify([...new Set(threadIds)]);
    const rows = this.db
      .select({
        id: messages.id,
        thread_id: messages.thread_id,
        seen: messages.seen,
        flagged: messages.flagged,
        from_json: messages.from_json,
        listed: sql<number>`CASE WHEN ${scope(messages)} THEN 1 ELSE 0 END`,
        aside: sql<number>`${inArray(messages.folder_id, this.foldersWithRoles(["drafts", "junk", "trash"]))}`,
      })
      .from(messages)
      .where(sql`${messages.thread_id} IN (SELECT value FROM json_each(${ids}))`)
      .orderBy(asc(messages.received_at), asc(messages.seq))
      .all();
    const out = new Map<string, ConversationSummary>();
    for (const r of rows) {
      // Drafts, Junk and Trash count only in their own lists.
      if (!r.listed && r.aside) continue;
      let c = out.get(r.thread_id);
      if (!c) {
        c = { count: 0, ids: [], unread: false, flagged: false, senders: [] };
        out.set(r.thread_id, c);
      }
      addToConversation(c, r);
    }
    return out;
  }

  search(opts: {
    q: string;
    folder?: FolderRef;
    /** The IANA time zone that `after:` and `before:` days are in; UTC if left out. */
    tz?: string;
    limit?: number;
    cursor?: string;
    /** `relevance`: the best matches first, by reciprocal rank fusion of the full-text index's own ranking and `meaning`. */
    sort?: SearchSort;
    /**
     * With `relevance`: messages that search by meaning found, best first. Those that no
     * longer exist or that the query's operators leave out are dropped here.
     */
    meaning?: string[];
  }): Page<MessageSummary> {
    const none = { items: [], next_cursor: null };
    const parsed = parseSearchQuery(opts.q);
    const query = buildFtsQuery(parsed.text);
    // As in Gmail, `in:` and `label:` name one folder each; a message is in only one.
    const folderIds = this.searchFolders(opts.folder, parsed.folders);
    if (!folderIds || folderIds.size > 1) return none;
    if (!query && folderIds.size === 0 && !isNarrowed(parsed)) return none;
    const range = timeRange(parsed.times, Date.now(), opts.tz);
    if (range.since !== null && range.until !== null && range.since >= range.until) return none;

    const limit = pageSize(opts.limit);
    const offset = Number(decodeCursor(opts.cursor)?.[0] ?? 0);
    const [folderId] = folderIds;
    const where = this.searchConditions(parsed, folderId, range);
    const meaning = opts.sort === "relevance" ? (opts.meaning ?? []).filter((id) => typeof id === "string") : [];
    if (opts.sort === "relevance" && (query || meaning.length)) return this.rankedSearch(query, where, meaning, limit, offset);
    return this.newestSearch(query, where, limit, offset);
  }

  /**
   * The folders a search is limited to: `folder`, and those its `in:` and `label:` terms
   * name. Null when a term names no folder, so that nothing matches.
   */
  private searchFolders(folder: FolderRef | undefined, terms: SearchQuery["folders"]): Set<number> | null {
    const ids = new Set<number>();
    if (folder !== undefined) ids.add(this.folderRow(folder).id);
    if (terms.length === 0) return ids;
    const all = this.db.select({ id: folders.id, name: folders.name, role: folders.role }).from(folders).all();
    for (const term of terms) {
      const found = findSearchFolder(all, term);
      if (!found) return null;
      ids.add(found.id);
    }
    return ids;
  }

  /** The conditions that a search's operators make: its folder, or every folder but Junk and Trash; flags, tabs, attachments and dates. */
  private searchConditions(parsed: SearchQuery, folderId: number | undefined, range: ReturnType<typeof timeRange>): (SQL | undefined)[] {
    const where: (SQL | undefined)[] = [];
    if (folderId !== undefined) {
      where.push(eq(messages.folder_id, folderId));
    } else if (!parsed.anywhere) {
      // Like Gmail, search leaves out Junk and Trash unless asked.
      where.push(notInArray(messages.folder_id, this.foldersWithRoles(["junk", "trash"])));
    }
    for (const filter of parsed.is) where.push(MESSAGE_FILTERS[filter](messages));
    where.push(inCategories(messages, parsed.categories));
    if (parsed.attachment) where.push(eq(messages.has_attachments, 1));
    if (range.since !== null) where.push(gte(messages.received_at, range.since));
    if (range.until !== null) where.push(lt(messages.received_at, range.until));
    return where;
  }

  /** Search results newest first, with the words matched in the full-text index when there are any. */
  private newestSearch(query: string | null, where: (SQL | undefined)[], limit: number, offset: number): Page<MessageSummary> {
    if (query) where.push(sql`${search} MATCH ${query}`);
    let select = this.db.select(LIST).from(messages).$dynamic();
    if (query) select = select.innerJoin(search, eq(search.rowid, messages.seq));
    const rows = select
      .where(and(...where))
      .orderBy(desc(messages.received_at), desc(messages.seq))
      .limit(limit + 1)
      .offset(offset)
      .all();
    const more = rows.length > limit;
    return {
      items: rows.slice(0, limit).map(toListSummary),
      next_cursor: more ? encodeCursor([offset + limit]) : null,
    };
  }

  /**
   * Search results best first: the full-text index's best matches by its own score (BM25,
   * with the subject counting most and the sender next), and the messages search by meaning
   * found, fused by reciprocal rank, so a message both found ranks first. `where` is the
   * query's operators. At most `RANKED_CANDIDATES` from the full-text index, so the last page
   * comes sooner than in newest-first order.
   */
  private rankedSearch(query: string | null, where: (SQL | undefined)[], meaning: string[], limit: number, offset: number): Page<MessageSummary> {
    type Row = Parameters<typeof toListSummary>[0];
    const rows = new Map<string, Row>();
    const lists: string[][] = [];
    if (query) {
      const found = this.db
        .select(LIST)
        .from(messages)
        .innerJoin(search, eq(search.rowid, messages.seq))
        .where(and(sql`${search} MATCH ${query}`, ...where))
        .orderBy(sql`bm25(${search}, 2.0, 1.0, 4.0, 1.0)`, desc(messages.received_at), desc(messages.seq))
        .limit(RANKED_CANDIDATES)
        .all();
      for (const r of found) rows.set(r.id, r);
      lists.push(found.map((r) => r.id));
    }
    if (meaning.length) {
      // One parameter, however many there are.
      const found = this.db
        .select(LIST)
        .from(messages)
        .where(and(sql`${messages.id} IN (SELECT value FROM json_each(${JSON.stringify(meaning)}))`, ...where))
        .all();
      const at = new Map(meaning.map((id, i) => [id, i]));
      found.sort((a, b) => at.get(a.id)! - at.get(b.id)!);
      for (const r of found) rows.set(r.id, r);
      lists.push(found.map((r) => r.id));
    }
    const score = new Map<string, number>();
    for (const list of lists) list.forEach((id, rank) => score.set(id, (score.get(id) ?? 0) + 1 / (RRF_K + rank + 1)));
    const ranked = [...rows.values()].sort(
      (a, b) => score.get(b.id)! - score.get(a.id)! || b.received_at - a.received_at || b.seq - a.seq,
    );
    return {
      items: ranked.slice(offset, offset + limit).map(toListSummary),
      next_cursor: ranked.length > offset + limit ? encodeCursor([offset + limit]) : null,
    };
  }

  private maxUid(folderId: number): number {
    return this.db.select({ m: max(messages.uid) }).from(messages).where(eq(messages.folder_id, folderId)).get()?.m ?? 0;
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
    // The header, structure and envelope are large: read them only when asked.
    const ifAsked = (field: string, column: AnySQLiteColumn) => (fields.has(field) ? sql<string>`${column}` : sql<string>`NULL`);
    if (ranges.length === 0) return { items: [], next_cursor: null };
    const rows = this.db
      .select({
        ...SUMMARY,
        header: ifAsked("header", messages.header),
        structure: ifAsked("structure", messages.structure),
        envelope: ifAsked("envelope", messages.envelope),
      })
      .from(messages)
      .where(
        and(
          eq(messages.folder_id, folder.id),
          uidsIn(folder.id, ranges),
          gt(messages.uid, after),
          opts.changed_since === undefined ? undefined : gt(messages.modseq, opts.changed_since),
        ),
      )
      .orderBy(asc(messages.uid))
      .limit(limit + 1)
      .all();
    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    return {
      items: page.map((row) => this.toIndexEntry(row, fields)),
      next_cursor: rows.length > limit && last ? encodeCursor([last.uid]) : null,
    };
  }

  private toIndexEntry(row: SummaryRow & Pick<MessageRow, "header" | "structure" | "envelope">, fields: Set<string>): MessageIndexEntry {
    const entry: MessageIndexEntry = toSummary(row);
    if (fields.has("header")) entry.header = row.header;
    if (fields.has("structure")) entry.structure = JSON.parse(row.structure);
    if (fields.has("envelope")) entry.envelope = JSON.parse(row.envelope);
    return entry;
  }

  /** One message with its index fields, the R2 key of its raw bytes, and what AI features worked out about it. */
  getMessage(id: string): (MessageIndexEntry & { r2_key: string; references: string[]; ai: MessageAi | null }) | null {
    const row = this.db.select().from(messages).where(eq(messages.id, id)).get();
    if (!row) return null;
    return {
      ...this.toIndexEntry(row, new Set(["header", "structure", "envelope"])),
      r2_key: row.r2_key,
      references: JSON.parse(row.refs) as string[],
      ai: row.ai,
    };
  }

  changesSince(since: number, limit = 500): MessageChanges {
    const current = this.metaNumber("modseq");
    if (since < this.metaNumber("tombstone_floor")) {
      return { modseq: current, resync: true, messages: [], removed: [], folders_changed: true, more: false };
    }
    const cap = Math.min(Math.max(limit, 1), 2000);
    let rows = this.db
      .select(SUMMARY)
      .from(messages)
      .where(gt(messages.modseq, since))
      .orderBy(asc(messages.modseq), asc(messages.seq))
      .limit(cap + 1)
      .all();
    // When truncated, stop at a modseq whose changes are all included.
    let upto = current;
    if (rows.length > cap) {
      const last = rows[cap - 1]!;
      if (rows[cap]!.modseq === last.modseq) {
        // One change, such as marking a whole folder read, touched more messages than a page holds. They
        // share its modseq, so a page that stopped inside it could never move past it: send all of it.
        const rest = this.db
          .select(SUMMARY)
          .from(messages)
          .where(and(eq(messages.modseq, last.modseq), gt(messages.seq, last.seq)))
          .orderBy(asc(messages.seq))
          .limit(MAX_CHANGE_GROUP + 1)
          .all();
        // Too many for one answer: the client reloads, as when it synced too long ago.
        if (rest.length > MAX_CHANGE_GROUP) {
          return { modseq: current, resync: true, messages: [], removed: [], folders_changed: true, more: false };
        }
        rows = [...rows.slice(0, cap), ...rest];
      } else {
        rows = rows.slice(0, cap);
      }
      upto = last.modseq;
    }
    const changed = rows.map(toSummary);
    const gone = this.db
      .select({ id: removed.id, folder_id: removed.folder_id, uid: removed.uid, modseq: removed.modseq })
      .from(removed)
      .where(and(gt(removed.modseq, since), lte(removed.modseq, upto)))
      .orderBy(asc(removed.modseq))
      .all();
    const foldersModseq = this.metaNumber("folders_modseq");
    return {
      modseq: Math.max(upto, since),
      resync: false,
      messages: changed,
      removed: gone,
      folders_changed: foldersModseq > since && foldersModseq <= upto,
      more: upto < current,
    };
  }

  // ---------------------------------------------------------------- changing messages

  private selectTargets(req: { ids?: string[]; folder_id?: number; uids?: string }): TargetRow[] {
    if (req.ids?.length) {
      if (req.ids.length > 5000) throw badRequest("At most 5000 messages per request.");
      if (!req.ids.every((id) => typeof id === "string")) throw badRequest("ids must be message IDs, such as msg_….");
      // Once each: an ID repeated in another chunk would otherwise be read, and acted on, twice.
      const ids = [...new Set(req.ids)];
      const rows: TargetRow[] = [];
      for (let i = 0; i < ids.length; i += 100) {
        rows.push(...this.db.select(TARGET).from(messages).where(inArray(messages.id, ids.slice(i, i + 100))).all());
      }
      return rows.sort((a, b) => a.folder_id - b.folder_id || a.uid - b.uid);
    }
    if (req.folder_id !== undefined && req.uids !== undefined) {
      const folder = this.folderRow(req.folder_id);
      const ranges = parseUidSet(req.uids, this.maxUid(folder.id));
      if (!ranges) throw badRequest("Invalid UID set.");
      if (ranges.length === 0) return [];
      return this.db
        .select(TARGET)
        .from(messages)
        .where(and(eq(messages.folder_id, folder.id), uidsIn(folder.id, ranges)))
        .orderBy(asc(messages.uid))
        .all();
    }
    return [];
  }

  /** Records that a message left a folder, for clients that synced before. */
  private recordRemoval(r: Pick<TargetRow, "id" | "folder_id" | "uid">, modseq: number, now: number): void {
    this.db.insert(removed).values({ id: r.id, folder_id: r.folder_id, uid: r.uid, modseq, removed_at: now }).run();
  }

  private touchFolder(folderId: number, modseq: number): void {
    this.db.update(folders).set({ highest_modseq: modseq }).where(eq(folders.id, folderId)).run();
  }

  /** Removes rows, records tombstones and returns the R2 keys they pointed at. Call inside a transaction. */
  private removeRows(rows: TargetRow[], modseq: number): string[] {
    const now = Date.now();
    const keys = new Set<string>();
    const touched = new Set<number>();
    for (const r of rows) {
      this.db.delete(messages).where(eq(messages.id, r.id)).run();
      this.db.delete(search).where(eq(search.rowid, r.seq)).run();
      this.recordRemoval(r, modseq, now);
      this.addStorage(-r.size);
      keys.add(r.r2_key);
      touched.add(r.folder_id);
    }
    for (const f of touched) this.touchFolder(f, modseq);
    this.forgetAiAnswers(rows);
    this.forgetVectors(rows);
    return [...keys];
  }

  /** Deletes the R2 objects that no message points at any more. */
  private async deleteUnreferenced(keys: string[]): Promise<void> {
    const orphans = keys.filter((k) => !this.isReferenced(k));
    for (let i = 0; i < orphans.length; i += 1000) {
      try {
        await this.platform.files.delete(orphans.slice(i, i + 1000));
      } catch (err) {
        // The daily sweep removes objects that were left behind.
        console.error("R2 delete failed", err);
      }
    }
  }

  async batch(req: BatchRequest, opts: BatchOptions = {}): Promise<BatchResult> {
    checkBatch(req);
    const work: BatchWork = { learn: opts.spam_examples_for !== undefined, keys: [], touched: new Set(), examples: new Map() };
    let toEmbed = false;
    const result = this.ctx.storage.transactionSync((): BatchResult => {
      const done = this.runBatch(req, work);
      if (work.examples.size) toEmbed = this.labelSpamExamples(work.examples);
      return done;
    });
    if (work.keys.length) await this.deleteUnreferenced(work.keys);
    if (work.touched.size) this.notify(work.touched);
    if (toEmbed && opts.spam_examples_for) await this.queueSpamExamples(opts.spam_examples_for);
    // A copy needs a vector of its own, and a deleted message's vector goes.
    if (result.items.length && (req.action === "copy" || req.action === "delete" || req.action === "expunge")) await this.queueSearchIndex();
    return result;
  }

  /** Does what a batch asks, inside its transaction, and notes in `work` what is left for after it commits. */
  private runBatch(req: BatchRequest, work: BatchWork): BatchResult {
    const { rows, modified } = this.batchTargets(req);
    let modseq = this.metaNumber("modseq");
    if (rows.length === 0) return { items: [], modified, modseq };
    modseq = this.nextModseq();

    switch (req.action) {
      case "flags":
        return { items: this.changeFlags(rows, req.flags!, modseq, work), modified, modseq };
      case "move":
      case "copy": {
        const dest = this.folderRow(req.to_folder_id!);
        const items = this.moveOrCopy(req.action, rows, dest, modseq, work);
        return { items, modified, modseq, dest_uid_validity: dest.uid_validity };
      }
      case "categorize":
        // Inbox tabs are flaremail's own: nothing an IMAP client sees changes, so messages keep their modseq.
        return { items: this.setCategory(rows, req.category === "primary" ? null : req.category!, work), modified, modseq };
      case "delete":
      case "expunge":
        work.keys = this.removeRows(rows, modseq);
        for (const r of rows) work.touched.add(r.folder_id);
        return { items: rows.map((r) => ({ id: r.id, folder_id: r.folder_id, uid: r.uid, modseq, flags: rowFlags(r) })), modified, modseq };
      default:
        throw badRequest("Unknown action.");
    }
  }

  /**
   * The messages a batch acts on: an expunge only those marked \Deleted. With `unchanged_since`
   * (CONDSTORE), those changed since are left out and listed as modified.
   */
  private batchTargets(req: BatchRequest): { rows: TargetRow[]; modified: string[] } {
    let rows = this.selectTargets(req);
    if (req.action === "expunge") rows = this.expungeTargets(req, rows);
    const modified: string[] = [];
    const since = req.unchanged_since;
    if (since !== undefined) {
      rows = rows.filter((r) => {
        if (r.modseq > since) {
          modified.push(r.id);
          return false;
        }
        return true;
      });
    }
    return { rows, modified };
  }

  /** What an expunge removes: of the messages it names, those marked \Deleted; naming none, all of them in its folder. */
  private expungeTargets(req: BatchRequest, rows: TargetRow[]): TargetRow[] {
    if (req.ids?.length || req.uids !== undefined) return rows.filter((r) => r.deleted === 1);
    if (req.folder_id === undefined) throw badRequest("folder_id is required.");
    return this.db
      .select(TARGET)
      .from(messages)
      .where(and(eq(messages.folder_id, this.folderRow(req.folder_id).id), eq(messages.deleted, 1)))
      .orderBy(asc(messages.uid))
      .all();
  }

  /** Changes messages' flags. Marking mail `$Junk` or `$NotJunk` keeps it as an example when `work.learn` says to. */
  private changeFlags(rows: TargetRow[], change: FlagChange, modseq: number, work: BatchWork): BatchItem[] {
    const items: BatchItem[] = [];
    for (const r of rows) {
      const before = rowFlags(r);
      const after = applyFlagChange(before, change);
      const label = work.learn ? labelFromFlags(before, after) : null;
      if (label) work.examples.set(r.id, label);
      if (!sameFlags(before, after)) {
        this.db
          .update(messages)
          .set({ ...flagsToColumns(after), modseq })
          .where(eq(messages.id, r.id))
          .run();
        this.touchFolder(r.folder_id, modseq);
        work.touched.add(r.folder_id);
        items.push({ id: r.id, folder_id: r.folder_id, uid: r.uid, modseq, flags: after });
      } else {
        items.push({ id: r.id, folder_id: r.folder_id, uid: r.uid, modseq: r.modseq, flags: before });
      }
    }
    return items;
  }

  /**
   * Moves or copies messages to `dest`, each with a new UID there; a message moved to its own
   * folder stays as it is. Mail moved or copied into or out of Junk is kept as an example when
   * `work.learn` says to.
   */
  private moveOrCopy(action: "move" | "copy", rows: TargetRow[], dest: FolderRow, modseq: number, work: BatchWork): BatchItem[] {
    const now = Date.now();
    const spamFolders = work.learn ? this.spamFolders() : null;
    const items: BatchItem[] = [];
    for (const r of rows) {
      if (action === "move" && r.folder_id === dest.id) {
        items.push({ id: r.id, folder_id: r.folder_id, uid: r.uid, modseq: r.modseq, flags: rowFlags(r), new_id: r.id, new_uid: r.uid });
        continue;
      }
      const newUid = dest.uid_next++;
      work.touched.add(r.folder_id);
      work.touched.add(dest.id);
      const item = action === "move" ? this.moveRow(r, dest.id, newUid, modseq, now) : this.copyRow(r, dest.id, newUid, modseq);
      // A mail app without MOVE copies a message to Junk and deletes the original.
      const label = spamFolders ? labelFromMove(spamFolders, r.folder_id, dest.id) : null;
      if (label) work.examples.set(item.new_id, label);
      items.push(item);
    }
    this.db
      .update(folders)
      .set({ uid_next: dest.uid_next, highest_modseq: modseq })
      .where(eq(folders.id, dest.id))
      .run();
    return items;
  }

  /** Moves a message to another folder under a new UID, recording that it left its own. */
  private moveRow(r: TargetRow, folderId: number, uid: number, modseq: number, now: number): PlacedItem {
    this.db
      .update(messages)
      .set({ folder_id: folderId, uid, modseq })
      .where(eq(messages.id, r.id))
      .run();
    this.recordRemoval(r, modseq, now);
    this.touchFolder(r.folder_id, modseq);
    return { id: r.id, folder_id: r.folder_id, uid: r.uid, modseq, flags: rowFlags(r), new_id: r.id, new_uid: uid };
  }

  /** Copies a message, with its search entry, to a folder under a new ID and UID. */
  private copyRow(r: TargetRow, folderId: number, uid: number, modseq: number): PlacedItem {
    // The full row, header and structure included, is read only here, one message at a time.
    const { seq, ...copy } = this.db.select().from(messages).where(eq(messages.id, r.id)).get()!;
    const newId = randomId("msg");
    const newSeq = this.db
      .insert(messages)
      .values({ ...copy, id: newId, folder_id: folderId, uid, modseq })
      .returning({ seq: messages.seq })
      .get().seq;
    const entry = this.db
      .select({ sender: search.sender, recipients: search.recipients, subject: search.subject, body: search.body })
      .from(search)
      .where(eq(search.rowid, seq))
      .get();
    if (entry) this.db.insert(search).values({ rowid: newSeq, ...entry }).run();
    this.addStorage(r.size);
    return { id: r.id, folder_id: r.folder_id, uid: r.uid, modseq: r.modseq, flags: rowFlags(r), new_id: newId, new_uid: uid };
  }

  /** Puts messages in an inbox tab, or with null in Primary. */
  private setCategory(rows: TargetRow[], category: Category | null, work: BatchWork): BatchItem[] {
    const items: BatchItem[] = [];
    for (const r of rows) {
      if (r.category !== category) {
        this.db.update(messages).set({ category }).where(eq(messages.id, r.id)).run();
        work.touched.add(r.folder_id);
      }
      items.push({ id: r.id, folder_id: r.folder_id, uid: r.uid, modseq: r.modseq, flags: rowFlags(r), previous_category: r.category });
    }
    return items;
  }

  async updateMessage(
    id: string,
    update: { flags?: FlagChange; folder_id?: number; details_feedback?: DetailsFeedback },
    opts: BatchOptions = {},
  ): Promise<MessageSummary> {
    const found = this.getMessage(id);
    if (!found) throw notFound("Message");
    if (update.details_feedback) this.setDetailsFeedback(id, found.folder_id, found.ai, update.details_feedback);
    if (update.flags) await this.batch({ action: "flags", ids: [id], flags: update.flags }, opts);
    if (update.folder_id !== undefined) await this.batch({ action: "move", ids: [id], to_folder_id: update.folder_id }, opts);
    const row = this.db.select(SUMMARY).from(messages).where(eq(messages.id, id)).get();
    if (!row) throw notFound("Message");
    return toSummary(row);
  }

  /**
   * Keeps what the reader said of a message's key details. Wrong ones are removed, so
   * neither the list nor the message shows them again.
   */
  private setDetailsFeedback(id: string, folderId: number, ai: MessageAi | null, feedback: DetailsFeedback): void {
    const { details, ...rest } = ai ?? {};
    const kept = feedback === "right" && details ? { details } : {};
    this.db
      .update(messages)
      .set({ ai: { ...rest, ...kept, details_feedback: feedback } })
      .where(eq(messages.id, id))
      .run();
    this.notify([folderId]);
  }

  async deleteMessage(id: string): Promise<void> {
    const result = await this.batch({ action: "delete", ids: [id] });
    if (result.items.length === 0) throw notFound("Message");
  }

  /**
   * Deletes every message in Trash or Junk for good, as Gmail's Empty Trash now does. A
   * page at a time, each its own change, so a large folder is not one long transaction.
   * Returns how many were deleted.
   */
  async emptyFolder(ref: FolderRef): Promise<number> {
    const folder = this.folderRow(ref);
    if (folder.role !== "trash" && folder.role !== "junk") throw badRequest("Only Trash and Junk can be emptied.");
    let deleted = 0;
    for (;;) {
      const ids = this.db
        .select({ id: messages.id })
        .from(messages)
        .where(eq(messages.folder_id, folder.id))
        .limit(EMPTY_PAGE)
        .all()
        .map((r) => r.id);
      if (ids.length === 0) return deleted;
      const { items } = await this.batch({ action: "delete", ids });
      if (items.length === 0) return deleted;
      deleted += items.length;
    }
  }

  // ---------------------------------------------------------------- drafts

  /** A draft by ID: a message in Drafts or flagged \Draft. Undefined for any other message. */
  private draftRow(id: string) {
    return this.db
      .select({ id: messages.id, in_reply_to: messages.in_reply_to, refs: messages.refs })
      .from(messages)
      .where(and(eq(messages.id, id), or(eq(messages.draft, 1), inArray(messages.folder_id, this.foldersWithRoles(["drafts"])))))
      .get();
  }

  /**
   * Deletes a draft that was sent or saved again. Any other message is left
   * alone, so an ID given as a draft's cannot delete mail.
   */
  async deleteDraft(id: string): Promise<boolean> {
    if (typeof id !== "string" || !this.draftRow(id)) return false;
    await this.batch({ action: "delete", ids: [id] });
    return true;
  }

  /**
   * The messages a draft answers or forwards, found by Message-ID: a reply
   * names its original in In-Reply-To, a forward only in References. Drafts
   * keep no other record of it, so this is how a draft reopened from Drafts
   * and sent still marks its original.
   */
  private draftOriginal(id: string): { ids: string[]; forwarded: boolean } | null {
    const draft = this.draftRow(id);
    if (!draft) return null;
    const refs = JSON.parse(draft.refs) as string[];
    const target = draft.in_reply_to ?? refs[refs.length - 1];
    if (!target) return null;
    const ids = this.db
      .select({ id: messages.id })
      .from(messages)
      .where(and(eq(messages.message_id, target), notInArray(messages.folder_id, this.foldersWithRoles(["drafts"]))))
      .limit(20)
      .all()
      .map((r) => r.id);
    return ids.length ? { ids, forwarded: draft.in_reply_to === null } : null;
  }

  /**
   * After a send: deletes the draft it was written in, if `draft_id` is a
   * draft, and marks the message it answers \Answered or forwards
   * $Forwarded. Without `original_id`, the draft says which message that is.
   */
  async afterSend(input: { draft_id?: string; original_id?: string; forwarded?: boolean }): Promise<void> {
    let original = input.original_id !== undefined ? { ids: [input.original_id], forwarded: input.forwarded === true } : null;
    if (input.draft_id !== undefined) {
      original ??= typeof input.draft_id === "string" ? this.draftOriginal(input.draft_id) : null;
      await this.deleteDraft(input.draft_id);
    }
    if (original) {
      await this.batch({ action: "flags", ids: original.ids, flags: { add: [original.forwarded ? "$Forwarded" : "\\Answered"] } });
    }
  }

  // ---------------------------------------------------------------- spam examples

  /** The Junk and Trash folders' IDs. */
  private spamFolders(): { junk: number | null; trash: number | null } {
    const rows = this.db
      .select({ id: folders.id, role: folders.role })
      .from(folders)
      .where(inArray(folders.role, ["junk", "trash"]))
      .all();
    return { junk: rows.find((r) => r.role === "junk")?.id ?? null, trash: rows.find((r) => r.role === "trash")?.id ?? null };
  }

  /**
   * Labels messages as spam or good mail. A message labelled again keeps its
   * embedding, which depends only on its text. Returns whether any of them
   * still needs one. Call inside a transaction.
   */
  private labelSpamExamples(labels: Map<string, SpamLabel>): boolean {
    const now = Date.now();
    let waiting = false;
    for (const [message_id, label] of labels) {
      const row = this.db
        .insert(spamExamples)
        .values({ message_id, label, labeled_at: now })
        .onConflictDoUpdate({ target: spamExamples.message_id, set: { label, labeled_at: now } })
        .returning({ waiting: sql<number>`${spamExamples.vector} IS NULL` })
        .get();
      if (row?.waiting) waiting = true;
    }
    for (const label of new Set(labels.values())) {
      const kept = this.db
        .select({ id: spamExamples.message_id })
        .from(spamExamples)
        .where(eq(spamExamples.label, label))
        .orderBy(desc(spamExamples.labeled_at))
        .limit(SPAM_EXAMPLES_KEPT);
      this.db
        .delete(spamExamples)
        .where(and(eq(spamExamples.label, label), notInArray(spamExamples.message_id, kept)))
        .run();
    }
    return waiting;
  }

  /** Asks the queue to embed new examples. If that fails, the next example's job embeds them too. */
  private async queueSpamExamples(mailboxId: string): Promise<void> {
    try {
      await this.platform.jobs.send({ kind: "spam_examples", mailbox_id: mailboxId });
    } catch (err) {
      console.error("Could not queue spam examples to embed", err);
    }
  }

  /**
   * Examples waiting for their embedding, newest first, with what it is made from:
   * the sender, subject and start of the body. Examples whose message was deleted
   * before it was embedded are dropped.
   */
  pendingSpamExamples(limit: number): PendingSpamExample[] {
    this.db
      .delete(spamExamples)
      .where(
        and(
          isNull(spamExamples.vector),
          notExists(this.db.select({ one: sql`1` }).from(messages).where(eq(messages.id, spamExamples.message_id))),
        ),
      )
      .run();
    return this.db
      .select({
        message_id: spamExamples.message_id,
        sender: search.sender,
        subject: search.subject,
        body: sql<string>`substr(${search.body}, 1, ${SPAM_EXAMPLE_TEXT})`,
      })
      .from(spamExamples)
      .innerJoin(messages, eq(messages.id, spamExamples.message_id))
      .innerJoin(search, eq(search.rowid, messages.seq))
      .where(isNull(spamExamples.vector))
      .orderBy(desc(spamExamples.labeled_at))
      .limit(limit)
      .all();
  }

  /** Stores examples' embeddings, made by `model`. Returns how many still wait for one. */
  saveSpamExampleVectors(model: string, vectors: { message_id: string; vector: Float32Array }[]): number {
    this.ctx.storage.transactionSync(() => {
      for (const v of vectors) {
        // An example deleted meanwhile, as one of more than 500, stays deleted.
        this.db.update(spamExamples).set({ model, vector: v.vector }).where(eq(spamExamples.message_id, v.message_id)).run();
      }
    });
    return this.db.select({ n: count() }).from(spamExamples).where(isNull(spamExamples.vector)).get()!.n;
  }

  /** How many examples of each label there are, and how many of them have their embedding. */
  spamExampleCounts(): Record<SpamLabel, { total: number; embedded: number }> {
    const counts = { spam: { total: 0, embedded: 0 }, ham: { total: 0, embedded: 0 } };
    const rows = this.db
      .select({ label: spamExamples.label, total: count(), embedded: count(spamExamples.vector) })
      .from(spamExamples)
      .groupBy(spamExamples.label)
      .all();
    for (const r of rows) counts[r.label] = { total: r.total, embedded: r.embedded };
    return counts;
  }

  /** Deletes every example, when the spam filter is turned off. */
  clearSpamExamples(): void {
    this.db.delete(spamExamples).run();
  }

  // ---------------------------------------------------------------- search by meaning

  /**
   * The mailbox whose Vectorize index this object feeds, while search by meaning is on
   * (docs/ai-features.md, 4.9). The index has a vector for every message up to `seq`
   * `search_index_upto` but drafts, which change with each save; the queue embeds the rest
   * in `seq` order, which covers new mail and copies as they come.
   */
  private searchIndexFor(): string | undefined {
    return this.meta("search_index_for");
  }

  /** Messages that search by meaning covers: all but drafts. */
  private indexable(): SQL {
    return and(eq(messages.draft, 0), notInArray(messages.folder_id, this.foldersWithRoles(["drafts"])))!;
  }

  /** Starts feeding a new, empty index: the mailbox's mail, oldest first, then new mail as it comes. */
  async startSearchIndex(mailboxId: string): Promise<void> {
    this.ctx.storage.transactionSync(() => {
      this.setMeta("search_index_for", mailboxId);
      this.setMeta("search_index_upto", 0);
      this.db.delete(meta).where(eq(meta.key, "search_index_job")).run();
      this.db.delete(searchIndexDeletes).run();
    });
    await this.queueSearchIndex();
  }

  /** Stops feeding the index, when search by meaning is turned off. The Worker deletes the index. */
  stopSearchIndex(): void {
    this.ctx.storage.transactionSync(() => {
      this.db.delete(meta).where(inArray(meta.key, ["search_index_for", "search_index_upto", "search_index_job"])).run();
      this.db.delete(searchIndexDeletes).run();
    });
  }

  /** Whether the index lacks some message's vector, or has one of a deleted message. */
  private searchIndexPending(): boolean {
    if (!this.searchIndexFor()) return false;
    const upto = this.metaNumber("search_index_upto");
    const waiting = this.db
      .select({ one: sql`1` })
      .from(messages)
      .where(and(gt(messages.seq, upto), this.indexable()))
      .limit(1)
      .get();
    return waiting !== undefined || this.db.select({ one: sql`1` }).from(searchIndexDeletes).limit(1).get() !== undefined;
  }

  /** Asks the queue to bring the index up to date, unless a job is already on its way. If that fails, the next change or the daily alarm asks again. */
  private async queueSearchIndex(): Promise<void> {
    const mailboxId = this.searchIndexFor();
    if (!mailboxId) return;
    const queued = this.metaNumber("search_index_job");
    if (queued && Date.now() - queued < SEARCH_INDEX_JOB_STALE) return;
    this.setMeta("search_index_job", Date.now());
    try {
      await this.platform.jobs.send({ kind: "search_index", mailbox_id: mailboxId }, { delaySeconds: SEARCH_INDEX_JOB_DELAY });
    } catch (err) {
      this.db.delete(meta).where(eq(meta.key, "search_index_job")).run();
      console.error("Could not queue a search index job", err);
    }
  }

  /** Notes that deleted messages' vectors must go from the index. Call inside a transaction. */
  private forgetVectors(rows: Pick<TargetRow, "id" | "seq">[]): void {
    if (rows.length === 0 || !this.searchIndexFor()) return;
    const upto = this.metaNumber("search_index_upto");
    for (const r of rows) {
      if (r.seq <= upto) this.db.insert(searchIndexDeletes).values({ message_id: r.id }).onConflictDoNothing().run();
    }
  }

  /**
   * The next messages to embed, oldest first, with what their vector is made from, and up to
   * `deleteLimit` deleted messages whose vector must go. Null while search by meaning is off.
   */
  searchIndexWork(limit: number, deleteLimit: number): SearchIndexWork | null {
    if (!this.searchIndexFor()) return null;
    const upto = this.metaNumber("search_index_upto");
    const rows = this.db
      .select({
        id: messages.id,
        seq: messages.seq,
        subject: messages.subject,
        sender: search.sender,
        recipients: sql<string | null>`substr(${search.recipients}, 1, ${SEARCH_INDEX_RECIPIENTS})`,
        body: sql<string | null>`substr(${search.body}, 1, ${SEARCH_INDEX_TEXT})`,
      })
      .from(messages)
      .leftJoin(search, eq(search.rowid, messages.seq))
      .where(and(gt(messages.seq, upto), this.indexable()))
      .orderBy(asc(messages.seq))
      .limit(limit)
      .all();
    const deletes = this.db
      .select({ id: searchIndexDeletes.message_id })
      .from(searchIndexDeletes)
      .limit(deleteLimit)
      .all()
      .map((r) => r.id);
    return {
      items: rows.map((r) => ({ id: r.id, sender: r.sender ?? "", recipients: r.recipients ?? "", subject: r.subject, body: r.body ?? "" })),
      upto: rows.at(-1)?.seq ?? upto,
      deletes,
    };
  }

  /**
   * Records a job's work: the index now covers up to `upto`, and the `deleted` vectors are gone.
   * A message deleted while its vector was being made is noted for deletion in turn. Returns
   * whether more waits, for another job.
   */
  searchIndexDone(done: { upto: number; embedded: string[]; deleted: string[] }): boolean {
    if (!this.searchIndexFor()) return false;
    return this.ctx.storage.transactionSync(() => {
      this.setMeta("search_index_upto", Math.max(this.metaNumber("search_index_upto"), done.upto));
      if (done.deleted.length) {
        this.db
          .delete(searchIndexDeletes)
          .where(sql`${searchIndexDeletes.message_id} IN (SELECT value FROM json_each(${JSON.stringify(done.deleted)}))`)
          .run();
      }
      if (done.embedded.length) {
        const present = new Set(
          this.db
            .select({ id: messages.id })
            .from(messages)
            .where(sql`${messages.id} IN (SELECT value FROM json_each(${JSON.stringify(done.embedded)}))`)
            .all()
            .map((r) => r.id),
        );
        for (const id of done.embedded) {
          if (!present.has(id)) this.db.insert(searchIndexDeletes).values({ message_id: id }).onConflictDoNothing().run();
        }
      }
      const more = this.searchIndexPending();
      if (more) this.setMeta("search_index_job", Date.now());
      else this.db.delete(meta).where(eq(meta.key, "search_index_job")).run();
      return more;
    });
  }

  /** How far the index has got through the mailbox's mail. */
  searchIndexStatus(): SearchIndexStatus {
    if (!this.searchIndexFor()) return { state: "off", indexed: 0, total: 0 };
    const upto = this.metaNumber("search_index_upto");
    const row = this.db
      .select({ total: count(), indexed: sql<number>`coalesce(sum(${messages.seq} <= ${upto}), 0)` })
      .from(messages)
      .where(this.indexable())
      .get()!;
    return { state: row.indexed < row.total ? "indexing" : "ready", indexed: row.indexed, total: row.total };
  }

  // ---------------------------------------------------------------- summaries and writing help

  /** The columns the writing model reads, with the start of the message's text. */
  private aiSourceRows(where: SQL | undefined, order: "asc" | "desc", limit: number): AiSourceMessage[] {
    const rows = this.db
      .select({
        id: messages.id,
        seq: messages.seq,
        from_json: messages.from_json,
        to_json: messages.to_json,
        cc_json: messages.cc_json,
        date: messages.date,
        received_at: messages.received_at,
        subject: messages.subject,
        body: sql<string | null>`substr(${search.body}, 1, ${AI_SOURCE_TEXT})`,
      })
      .from(messages)
      .leftJoin(search, eq(search.rowid, messages.seq))
      .where(where)
      .orderBy(order === "asc" ? asc(messages.received_at) : desc(messages.received_at), order === "asc" ? asc(messages.seq) : desc(messages.seq))
      .limit(limit)
      .all();
    return rows.map((r) => ({
      id: r.id,
      seq: r.seq,
      from: r.from_json ? (JSON.parse(r.from_json) as EmailAddress) : null,
      to: JSON.parse(r.to_json) as EmailAddress[],
      cc: JSON.parse(r.cc_json) as EmailAddress[],
      date: r.date ?? r.received_at,
      subject: r.subject,
      body: r.body ?? "",
    }));
  }

  /**
   * A conversation's newest `limit` messages outside Junk, Trash and Drafts, oldest first,
   * as the writing model reads them to summarize it. Empty when it has none.
   */
  aiThread(threadId: string, limit: number): AiSourceMessage[] {
    const where = and(eq(messages.thread_id, threadId), notInArray(messages.folder_id, this.foldersWithRoles(["junk", "trash", "drafts"])));
    return this.aiSourceRows(where, "desc", limit).reverse();
  }

  /** What a summary of the conversation now covers, as `aiThread` reads it: the `seq`s of its messages, oldest first. Empty when it has none. */
  aiThreadCovers(threadId: string, limit: number): string {
    const rows = this.db
      .select({ seq: messages.seq })
      .from(messages)
      .where(and(eq(messages.thread_id, threadId), notInArray(messages.folder_id, this.foldersWithRoles(["junk", "trash", "drafts"]))))
      .orderBy(desc(messages.received_at), desc(messages.seq))
      .limit(limit)
      .all();
    return rows
      .reverse()
      .map((r) => r.seq)
      .join(",");
  }

  /**
   * A message, after up to `earlier` messages before it in its conversation (outside Junk,
   * Trash and Drafts) for context, oldest first, as the writing model reads them. Empty
   * when the message does not exist.
   */
  aiMessage(id: string, earlier: number): AiSourceMessage[] {
    const [message] = this.aiSourceRows(eq(messages.id, id), "asc", 1);
    if (!message) return [];
    if (earlier <= 0) return [message];
    const row = this.db.select({ thread_id: messages.thread_id, received_at: messages.received_at }).from(messages).where(eq(messages.id, id)).get()!;
    const before = this.aiSourceRows(
      and(
        eq(messages.thread_id, row.thread_id),
        notInArray(messages.folder_id, this.foldersWithRoles(["junk", "trash", "drafts"])),
        or(lt(messages.received_at, row.received_at), and(eq(messages.received_at, row.received_at), lt(messages.seq, message.seq))),
      ),
      "desc",
      earlier,
    );
    return [...before.reverse(), message];
  }

  /** What the writing model made of `key`, if it was made from `covers`; null otherwise. */
  aiAnswer(kind: AiAnswerKind, key: string, covers: string): { content: AiAnswerContent; created_at: number } | null {
    const row = this.db
      .select({ covers: aiAnswers.covers, content: aiAnswers.content, created_at: aiAnswers.created_at })
      .from(aiAnswers)
      .where(and(eq(aiAnswers.kind, kind), eq(aiAnswers.key, key)))
      .get();
    return row && row.covers === covers ? { content: row.content, created_at: row.created_at } : null;
  }

  /**
   * Keeps what the writing model made of `key` from the messages `covers` names. Not kept
   * when one of them was deleted meanwhile, since deleting a message deletes what was made from it.
   */
  saveAiAnswer(kind: AiAnswerKind, key: string, covers: string, content: AiAnswerContent): number {
    const now = Date.now();
    const seqs = covers.split(",").map(Number);
    const present = this.db.select({ n: count() }).from(messages).where(inArray(messages.seq, seqs)).get()!.n;
    if (present !== seqs.length) return now;
    this.db
      .insert(aiAnswers)
      .values({ kind, key, covers, content, created_at: now })
      .onConflictDoUpdate({ target: [aiAnswers.kind, aiAnswers.key], set: { covers, content, created_at: now } })
      .run();
    return now;
  }

  /**
   * Deletes what the writing model made from these messages: their suggested replies, and
   * summaries that cover them. A summary that does not, such as when a draft in the
   * conversation is replaced, is kept.
   */
  private forgetAiAnswers(rows: Pick<TargetRow, "id" | "seq" | "thread_id">[]): void {
    if (rows.length === 0) return;
    // One parameter, however many there are.
    this.db
      .delete(aiAnswers)
      .where(and(eq(aiAnswers.kind, "replies"), sql`${aiAnswers.key} IN (SELECT value FROM json_each(${JSON.stringify(rows.map((r) => r.id))}))`))
      .run();
    for (const r of rows) {
      this.db
        .delete(aiAnswers)
        .where(and(eq(aiAnswers.kind, "summary"), eq(aiAnswers.key, r.thread_id), sql`',' || ${aiAnswers.covers} || ',' LIKE ${`%,${r.seq},%`}`))
        .run();
    }
  }

  /** Deletes every kept answer of these kinds, when an admin turns their feature off. */
  clearAiAnswers(kinds: AiAnswerKind[]): void {
    if (kinds.length) this.db.delete(aiAnswers).where(inArray(aiAnswers.kind, kinds)).run();
  }

  // ---------------------------------------------------------------- Ask your inbox

  /** A person's conversations with Ask your inbox, the most recent first. */
  assistantConversations(userId: string): AssistantConversation[] {
    return this.db
      .select({
        id: assistantConversations.id,
        title: assistantConversations.title,
        created_at: assistantConversations.created_at,
        updated_at: assistantConversations.updated_at,
      })
      .from(assistantConversations)
      .where(eq(assistantConversations.user_id, userId))
      .orderBy(desc(assistantConversations.updated_at))
      .all();
  }

  /** One of a person's conversations, with its questions and answers, or null. */
  assistantConversation(userId: string, id: string): AssistantConversationDetail | null {
    const conversation = this.db
      .select({
        id: assistantConversations.id,
        title: assistantConversations.title,
        created_at: assistantConversations.created_at,
        updated_at: assistantConversations.updated_at,
      })
      .from(assistantConversations)
      .where(and(eq(assistantConversations.user_id, userId), eq(assistantConversations.id, id)))
      .get();
    return conversation ? { ...conversation, messages: this.assistantMessages(userId, id) } : null;
  }

  private assistantMessages(userId: string, conversationId: string, newest?: number): AssistantMessage[] {
    const query = this.db
      .select({
        id: assistantMessages.id,
        role: assistantMessages.role,
        text: assistantMessages.text,
        steps: assistantMessages.steps,
        created_at: assistantMessages.created_at,
      })
      .from(assistantMessages)
      .where(and(eq(assistantMessages.user_id, userId), eq(assistantMessages.conversation_id, conversationId)))
      .orderBy(desc(assistantMessages.seq));
    const rows = newest === undefined ? query.all() : query.limit(newest).all();
    return rows.reverse();
  }

  /**
   * Adds a person's question to their conversation, starting the conversation if it is new, and
   * returns the newest `history` questions and answers that came before it, oldest first, for the
   * model. A person keeps their newest conversations only; a conversation takes a set number of
   * questions and answers, then refuses more.
   */
  assistantAsk(userId: string, conversationId: string, question: AssistantMessage, history: number): AssistantMessage[] {
    return this.ctx.storage.transactionSync(() => {
      const exists = this.hasAssistantConversation(userId, conversationId);
      if (exists) {
        const n: number = this.db
          .select({ n: count() })
          .from(assistantMessages)
          .where(and(eq(assistantMessages.user_id, userId), eq(assistantMessages.conversation_id, conversationId)))
          .get()!.n;
        if (n >= ASSISTANT_CONVERSATION_MESSAGES) throw conflict("This conversation is full. Start a new one to ask more.");
      } else {
        const title = question.text.replace(/\s+/g, " ").trim();
        this.db
          .insert(assistantConversations)
          .values({
            user_id: userId,
            id: conversationId,
            title: title.length > ASSISTANT_TITLE ? `${title.slice(0, ASSISTANT_TITLE - 1).trimEnd()}…` : title,
            created_at: question.created_at,
            updated_at: question.created_at,
          })
          .run();
        const oldest = this.db
          .select({ id: assistantConversations.id })
          .from(assistantConversations)
          .where(eq(assistantConversations.user_id, userId))
          .orderBy(desc(assistantConversations.updated_at), desc(assistantConversations.created_at))
          .all()
          .slice(ASSISTANT_CONVERSATIONS_KEPT);
        if (oldest.length) {
          this.deleteAssistantConversations(
            and(eq(assistantConversations.user_id, userId), inArray(assistantConversations.id, oldest.map((r) => r.id)))!,
          );
        }
      }
      // The same question again, as after an answer that failed, is not kept twice.
      const newest = exists ? this.assistantMessages(userId, conversationId, 1)[0] : undefined;
      if (newest?.role === "user" && newest.id === question.id) return this.assistantMessages(userId, conversationId, history + 1).slice(0, -1);
      const before = this.assistantMessages(userId, conversationId, history);
      this.addAssistantMessage(userId, conversationId, question);
      return before;
    });
  }

  /** Adds an answer to a person's conversation, unless they deleted the conversation meanwhile. */
  assistantAnswer(userId: string, conversationId: string, answer: AssistantMessage): void {
    this.ctx.storage.transactionSync(() => {
      if (this.hasAssistantConversation(userId, conversationId)) this.addAssistantMessage(userId, conversationId, answer);
    });
  }

  private hasAssistantConversation(userId: string, conversationId: string): boolean {
    return Boolean(
      this.db
        .select({ one: sql`1` })
        .from(assistantConversations)
        .where(and(eq(assistantConversations.user_id, userId), eq(assistantConversations.id, conversationId)))
        .get(),
    );
  }

  private addAssistantMessage(userId: string, conversationId: string, m: AssistantMessage): void {
    this.db
      .insert(assistantMessages)
      .values({ user_id: userId, conversation_id: conversationId, id: m.id, role: m.role, text: m.text, steps: m.steps, created_at: m.created_at })
      .run();
    this.db
      .update(assistantConversations)
      .set({ updated_at: m.created_at })
      .where(and(eq(assistantConversations.user_id, userId), eq(assistantConversations.id, conversationId)))
      .run();
  }

  /** Deletes one of a person's conversations. False when they have no such conversation. */
  deleteAssistantConversation(userId: string, id: string): boolean {
    return this.ctx.storage.transactionSync(() =>
      this.deleteAssistantConversations(and(eq(assistantConversations.user_id, userId), eq(assistantConversations.id, id))!) > 0,
    );
  }

  /**
   * Deletes the conversations of these people, when they clear them or lose access to the
   * mailbox, or everyone's, when an admin turns the feature off.
   */
  clearAssistant(userIds?: string[]): void {
    this.ctx.storage.transactionSync(() => {
      if (userIds === undefined) {
        this.db.delete(assistantMessages).run();
        this.db.delete(assistantConversations).run();
      } else if (userIds.length) {
        this.deleteAssistantConversations(inArray(assistantConversations.user_id, userIds));
      }
    });
  }

  /** Deletes the conversations that `where` picks, with their messages. Returns how many. */
  private deleteAssistantConversations(where: SQL): number {
    const doomed = this.db
      .select({ user_id: assistantConversations.user_id, id: assistantConversations.id })
      .from(assistantConversations)
      .where(where)
      .all();
    for (const c of doomed) {
      this.db
        .delete(assistantMessages)
        .where(and(eq(assistantMessages.user_id, c.user_id), eq(assistantMessages.conversation_id, c.id)))
        .run();
    }
    if (doomed.length) this.db.delete(assistantConversations).where(where).run();
    return doomed.length;
  }

  // ---------------------------------------------------------------- sender lists

  listSenderRules(): SenderRule[] {
    return this.db
      .select({ pattern: senderRules.pattern, action: senderRules.action, created_at: senderRules.created_at })
      .from(senderRules)
      .orderBy(asc(senderRules.pattern))
      .all();
  }

  putSenderRule(pattern: string, action: SenderAction): SenderRule {
    const now = Date.now();
    this.db
      .insert(senderRules)
      .values({ pattern, action, created_at: now })
      .onConflictDoUpdate({ target: senderRules.pattern, set: { action } })
      .run();
    return { pattern, action, created_at: now };
  }

  deleteSenderRule(pattern: string): boolean {
    const gone = this.db
      .delete(senderRules)
      .where(eq(senderRules.pattern, pattern))
      .returning({ pattern: senderRules.pattern })
      .all();
    return gone.length > 0;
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
        const existing = this.db
          .select({ id: outbound.id, result: outbound.result, updated_at: outbound.updated_at })
          .from(outbound)
          .where(eq(outbound.idempotency_key, input.idempotency_key))
          .get();
        if (existing?.result) return { status: "replay", result: JSON.parse(existing.result) as SendResult };
        if (existing && Date.now() - existing.updated_at < STALE_SEND_MS) return { status: "in_progress" };
        if (existing) {
          // The attempt holding this key never finished, as when its Worker was stopped
          // mid-send. Its key is let go so the send can be tried again, rather than
          // being "in progress" for good; its recipients stay counted for the day.
          this.db.delete(outboundRecipients).where(eq(outboundRecipients.outbound_id, existing.id)).run();
          this.db.delete(outbound).where(eq(outbound.id, existing.id)).run();
        }
      }
      const today = new Date().toISOString().slice(0, 10);
      const used = this.sendsToday();
      if (used + input.recipients.length > input.limit) {
        return { status: "limit", sends_today: used, limit: input.limit };
      }
      this.setMeta("sends_day", today);
      this.setMeta("sends_count", used + input.recipients.length);
      const now = Date.now();
      const { id } = this.db
        .insert(outbound)
        .values({
          idempotency_key: input.idempotency_key,
          subject: input.subject,
          state: "sending",
          original_message_id: input.original_message_id,
          created_at: now,
          updated_at: now,
        })
        .returning({ id: outbound.id })
        .get();
      for (const address of new Set(input.recipients.map((r) => r.toLowerCase()))) {
        this.db.insert(outboundRecipients).values({ outbound_id: id, address, status: "sending" }).run();
      }
      return { status: "started", outbound_id: id };
    });
  }

  /** Records a send. `failed` lists recipients Email Sending refused, with why. */
  completeSend(outboundId: number, result: SendResult, failed: { address: string; detail: string }[] = []): void {
    this.ctx.storage.transactionSync(() => {
      this.db
        .update(outbound)
        .set({ state: "sent", result: JSON.stringify(result), sent_message_id: result.sent_copy?.id ?? null, updated_at: Date.now() })
        .where(eq(outbound.id, outboundId))
        .run();
      for (const id of result.cloudflare_message_ids) {
        this.db
          .insert(outboundRefs)
          .values({ cloudflare_message_id: id, outbound_id: outboundId })
          .onConflictDoUpdate({ target: outboundRefs.cloudflare_message_id, set: { outbound_id: outboundId } })
          .run();
      }
      this.db
        .update(outboundRecipients)
        .set({ status: "sent" })
        .where(and(eq(outboundRecipients.outbound_id, outboundId), eq(outboundRecipients.status, "sending")))
        .run();
      const refused = new Map(failed.map((f) => [f.address.toLowerCase(), f.detail]));
      for (const address of result.dropped) {
        const detail = refused.get(address.toLowerCase());
        this.db
          .update(outboundRecipients)
          .set(detail === undefined ? { status: "rejected", detail: "suppressed" } : { status: "failed", detail })
          .where(and(eq(outboundRecipients.outbound_id, outboundId), eq(outboundRecipients.address, address.toLowerCase())))
          .run();
      }
    });
  }

  /** Undoes beginSend after Email Sending refused the message, so a retry can try again. */
  failSend(outboundId: number, recipientCount: number): void {
    this.ctx.storage.transactionSync(() => {
      this.db.delete(outboundRecipients).where(eq(outboundRecipients.outbound_id, outboundId)).run();
      this.db.delete(outbound).where(eq(outbound.id, outboundId)).run();
      if (this.meta("sends_day") === new Date().toISOString().slice(0, 10)) {
        this.setMeta("sends_count", Math.max(0, this.metaNumber("sends_count") - recipientCount));
      }
    });
  }

  applyDeliveryEvent(input: DeliveryEventInput): DeliveryEventResult {
    return this.ctx.storage.transactionSync((): DeliveryEventResult => {
      const ref = this.db
        .select({ outbound_id: outboundRefs.outbound_id })
        .from(outboundRefs)
        .where(eq(outboundRefs.cloudflare_message_id, input.cloudflare_message_id))
        .get();
      if (!ref) return { matched: false };
      const sent = this.db
        .select({ subject: outbound.subject, sent_message_id: outbound.sent_message_id, original_message_id: outbound.original_message_id })
        .from(outbound)
        .where(eq(outbound.id, ref.outbound_id))
        .get();
      if (!sent) return { matched: false };
      const address = input.recipient.toLowerCase();
      const current = this.db
        .select({ status: outboundRecipients.status })
        .from(outboundRecipients)
        .where(and(eq(outboundRecipients.outbound_id, ref.outbound_id), eq(outboundRecipients.address, address)))
        .get()?.status;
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
      if (current === undefined || rank[input.status] >= rank[current]) {
        this.db
          .insert(outboundRecipients)
          .values({ outbound_id: ref.outbound_id, address, status: input.status, detail: input.detail })
          .onConflictDoUpdate({
            target: [outboundRecipients.outbound_id, outboundRecipients.address],
            set: { status: input.status, detail: input.detail },
          })
          .run();
        this.db.update(outbound).set({ updated_at: Date.now() }).where(eq(outbound.id, ref.outbound_id)).run();
      }
      return {
        matched: true,
        outbound_id: ref.outbound_id,
        subject: sent.subject,
        sent_message_id: sent.sent_message_id,
        original_message_id: sent.original_message_id,
        // True until the notice is stored, so handling the event again after storing it failed still sends it.
        notify_failure: final(input.status) && !this.hasDelivery(failureNoticeKey(ref.outbound_id, address)),
      };
    });
  }

  listOutbound(opts: { limit?: number; cursor?: string }): Page<OutboundMessage> {
    const limit = Math.min(Math.max(opts.limit ?? DEFAULT_PAGE, 1), MAX_PAGE);
    const before = Number(decodeCursor(opts.cursor)?.[0] ?? Number.MAX_SAFE_INTEGER);
    const rows = this.db
      .select({
        id: outbound.id,
        subject: outbound.subject,
        created_at: outbound.created_at,
        updated_at: outbound.updated_at,
        sent_message_id: outbound.sent_message_id,
      })
      .from(outbound)
      .where(and(lt(outbound.id, before), eq(outbound.state, "sent")))
      .orderBy(desc(outbound.id))
      .limit(limit + 1)
      .all();
    const page = rows.slice(0, limit);
    const items = page.map(
      (r): OutboundMessage => ({
        ...r,
        cloudflare_message_ids: this.db
          .select({ id: outboundRefs.cloudflare_message_id })
          .from(outboundRefs)
          .where(eq(outboundRefs.outbound_id, r.id))
          .all()
          .map((x) => x.id),
        recipients: this.db
          .select({ address: outboundRecipients.address, status: outboundRecipients.status, detail: outboundRecipients.detail })
          .from(outboundRecipients)
          .where(eq(outboundRecipients.outbound_id, r.id))
          .orderBy(asc(outboundRecipients.address))
          .all(),
      }),
    );
    const last = page[page.length - 1];
    return { items, next_cursor: rows.length > limit && last ? encodeCursor([last.id]) : null };
  }
}
