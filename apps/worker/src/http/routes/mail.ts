// A mailbox's mail: folders, messages, drafts, sending, live updates, sender lists, AI settings,
// thread summaries and writing help.

import { Hono } from "hono";
import type {
  ApiErrorBody,
  AssistRequest,
  AssistResult,
  BatchRequest,
  ConnectedAgent,
  Contact,
  CreateFolderRequest,
  CreateSenderRuleRequest,
  EmptyFolderResult,
  FolderRole,
  MessageDetail,
  MessageIndexEntry,
  Page,
  SaveDraftRequest,
  SearchIndexStatus,
  SearchSort,
  SendRequest,
  SuggestedReplies,
  ThreadSummary,
  UpdateFolderRequest,
  UpdateMessageRequest,
} from "@flaremail/api";
import { ASSIST_ACTIONS, MAX_CONTACTS, SEARCH_SORTS } from "@flaremail/api";
import { CATEGORIES, MAX_MESSAGE_BYTES, UNSUBSCRIBED_KEYWORD, type Category, type UnsubscribeInfo, type UnsubscribeResult } from "@flaremail/api";
import { mailboxStub, type AppEnv } from "../../env";
import { requireMailbox, type MailboxNeed } from "../../auth/context";
import { connectedAgents, mailboxAddresses, type MailboxRow } from "../../directory/directory";
import { aiSettings } from "../../ai/settings";
import { findByMeaning } from "../../ai/meaning";
import { summarize } from "../../ai/summary";
import { assist, MAX_ASSIST_TEXT, suggestReplies } from "../../ai/writing";
import type { Reader } from "../../ai/write";
import { db } from "../../directory/db";
import { normalizeAddress, splitAddress } from "../../lib/address";
import { ApiError, badRequest, forbidden, notFound } from "../../lib/errors";
import { getConfig } from "../../config";
import { readCloudflareAuthResults } from "../../mail/auth-results";
import { fetchRemote } from "../../mail/remote";
import { composeMessage, newMessageId } from "../../mail/compose";
import { parseContent } from "../../mail/content";
import { deleteUnreferenced, indexMessage, putRaw } from "../../mail/ingest";
import { parseHeaderFields, type HeaderField } from "../../mail/mime";
import { readAddress, readAddressList, readAttachments, sendFields, sendRaw } from "../../mail/send";
import { findUnsubscribe, parseMailto, postOneClick } from "../../mail/unsubscribe";
import type { AiAnswerContent, AiSourceMessage, BatchOptions, FolderRef } from "../../mailbox/types";
import type { MessageFilter } from "../../mailbox/mailbox";
import { intParam, optionalInt, readJson, requireString, type Ctx, type HonoEnv } from "../util";

export const mailRoutes = new Hono<HonoEnv>();

const ROLES: FolderRole[] = ["inbox", "sent", "drafts", "trash", "junk", "archive"];

export function folderRef(value: string | undefined, name = "folder"): FolderRef {
  if (value === undefined || value === "") throw badRequest(`${name} is required.`);
  if (/^\d+$/.test(value)) return Number(value);
  const lower = value.toLowerCase() as FolderRole;
  if (ROLES.includes(lower)) return lower;
  throw badRequest(`${name} must be a folder ID or one of ${ROLES.join(", ")}.`);
}

async function open(c: Ctx, need: MailboxNeed) {
  const mailboxId = c.req.param("mailbox")!;
  const mailbox = await requireMailbox(c.env, c.get("auth"), mailboxId, need);
  return { mailbox, stub: mailboxStub(c.env, mailboxId) };
}

/** While the spam filter is on, mail moved into or out of Junk is kept as examples for it (docs/ai-features.md, 4.2). */
function batchOptions(mailbox: MailboxRow): BatchOptions {
  return aiSettings(mailbox.ai).spam_filter ? { spam_examples_for: mailbox.id } : {};
}

export async function readRaw(c: Ctx): Promise<Uint8Array> {
  const length = Number(c.req.header("Content-Length") ?? 0);
  if (length > MAX_MESSAGE_BYTES) throw new ApiError(413, "payload_too_large", "Messages are limited to 25 MiB.");
  const raw = new Uint8Array(await c.req.arrayBuffer());
  if (raw.length === 0) throw badRequest("The request body must be a raw RFC 5322 message.");
  if (raw.length > MAX_MESSAGE_BYTES) throw new ApiError(413, "payload_too_large", "Messages are limited to 25 MiB.");
  return raw;
}

// ---------------------------------------------------------------- folders

mailRoutes.get("/mailboxes/:mailbox/folders", async (c) => {
  const { stub } = await open(c, "read");
  return c.json({ items: await stub.listFolders(), next_cursor: null });
});

mailRoutes.post("/mailboxes/:mailbox/folders", async (c) => {
  const { stub } = await open(c, "write");
  const body = await readJson<CreateFolderRequest>(c);
  return c.json(await stub.createFolder(requireString(body.name, "name", 255)), 201);
});

mailRoutes.get("/mailboxes/:mailbox/folders/:folder", async (c) => {
  const { stub } = await open(c, "read");
  return c.json(await stub.getFolder(folderRef(c.req.param("folder"))));
});

mailRoutes.patch("/mailboxes/:mailbox/folders/:folder", async (c) => {
  const { stub } = await open(c, "write");
  const body = await readJson<UpdateFolderRequest>(c);
  return c.json(await stub.updateFolder(folderRef(c.req.param("folder")), body));
});

mailRoutes.delete("/mailboxes/:mailbox/folders/:folder", async (c) => {
  const { stub } = await open(c, "write");
  await stub.deleteFolder(folderRef(c.req.param("folder")));
  return c.body(null, 204);
});

mailRoutes.post("/mailboxes/:mailbox/folders/:folder/empty", async (c) => {
  const { stub } = await open(c, "write");
  const result: EmptyFolderResult = { deleted: await stub.emptyFolder(folderRef(c.req.param("folder"))) };
  return c.json(result);
});

mailRoutes.get("/mailboxes/:mailbox/folders/:folder/uids", async (c) => {
  const { stub } = await open(c, "read");
  const removedSince = optionalInt(c.req.query("removed_since"), "removed_since");
  return c.json(await stub.folderUids(folderRef(c.req.param("folder")), removedSince));
});

// ---------------------------------------------------------------- messages

mailRoutes.get("/mailboxes/:mailbox/messages", async (c) => {
  const { mailbox, stub } = await open(c, "read");
  const q = c.req.query();
  const limit = optionalInt(q.limit, "limit");
  if (q.since_modseq !== undefined) {
    return c.json(await stub.changesSince(intParam(q.since_modseq, "since_modseq"), limit));
  }
  if (q.uids !== undefined) {
    return c.json(
      await stub.fetchByUids({
        folder: folderRef(q.folder),
        uids: q.uids,
        fields: (q.fields ?? "").split(",").filter(Boolean),
        changed_since: optionalInt(q.changed_since, "changed_since"),
        limit,
        cursor: q.cursor,
      }),
    );
  }
  if (q.q !== undefined) {
    const sort = sortParam(q.sort);
    // The best matches first: with search by meaning on, those found by what they are about too.
    const meaning = sort === "relevance" ? await findByMeaning(c.env, mailbox, q.q, c.req.raw.signal) : undefined;
    return c.json(
      await stub.search({
        q: q.q,
        folder: q.folder ? folderRef(q.folder) : undefined,
        tz: timeZoneParam(q.tz),
        limit,
        cursor: q.cursor,
        sort,
        meaning,
      }),
    );
  }
  if (q.thread !== undefined) return c.json(await stub.listMessages({ thread: requireString(q.thread, "thread", 64) }));
  return c.json(
    await stub.listMessages({
      folder: q.folder === "all" ? "all" : q.folder ? folderRef(q.folder) : "inbox",
      group: groupParam(q.group),
      is: messageFilter(q.is),
      categories: categoryList(q.category),
      limit,
      cursor: q.cursor,
    }),
  );
});

/** An IANA time zone name, such as `Asia/Dhaka` or `UTC`. */
function timeZoneParam(value: string | undefined): string | undefined {
  if (value === undefined || value === "") return undefined;
  try {
    return new Intl.DateTimeFormat("en-US", { timeZone: value }).resolvedOptions().timeZone;
  } catch {
    throw badRequest("tz must be an IANA time zone, such as Europe/Berlin.");
  }
}

function sortParam(value: string | undefined): SearchSort {
  if (value === undefined || value === "") return "newest";
  if (SEARCH_SORTS.includes(value as SearchSort)) return value as SearchSort;
  throw badRequest(`sort must be one of ${SEARCH_SORTS.join(", ")}.`);
}

function groupParam(value: string | undefined): "thread" | undefined {
  if (value === undefined || value === "") return undefined;
  if (value === "thread") return value;
  throw badRequest("group must be thread.");
}

const MESSAGE_FILTERS: readonly MessageFilter[] = ["unread", "read", "starred", "unstarred"];

function messageFilter(value: string | undefined): MessageFilter | undefined {
  if (value === undefined || value === "") return undefined;
  if (MESSAGE_FILTERS.includes(value as MessageFilter)) return value as MessageFilter;
  throw badRequest(`is must be one of ${MESSAGE_FILTERS.join(", ")}.`);
}

function categoryList(value: string | undefined): (Category | "primary")[] | undefined {
  if (value === undefined || value === "") return undefined;
  const allowed: readonly string[] = ["primary", ...CATEGORIES];
  const list = value.split(",").map((v) => v.trim().toLowerCase());
  const bad = list.find((v) => !allowed.includes(v));
  if (bad !== undefined) throw badRequest(`category must be a comma-separated list of ${allowed.join(", ")}.`);
  return list as (Category | "primary")[];
}

/** Stores a raw message in a folder: imports, IMAP APPEND. */
mailRoutes.post("/mailboxes/:mailbox/messages", async (c) => {
  const { mailbox, stub } = await open(c, "write");
  const folder = folderRef(c.req.query("folder"));
  const flags = (c.req.query("flags") ?? "").split(",").map((f) => f.trim()).filter(Boolean);
  const receivedAt = optionalInt(c.req.query("received_at"), "received_at") ?? Date.now();
  const raw = await readRaw(c);
  const { index, search } = await indexMessage(raw);
  const key = await putRaw(c.env, mailbox.id, raw);
  try {
    const result = await stub.append({
      r2_key: key,
      size: raw.length,
      received_at: receivedAt,
      index,
      search,
      folder,
      flags,
      quota_bytes: mailbox.quota_bytes,
    });
    return c.json(result, 201);
  } catch (err) {
    await deleteUnreferenced(c.env, mailbox.id, [key]);
    throw err;
  }
});

mailRoutes.post("/mailboxes/:mailbox/messages/batch", async (c) => {
  const body = await readJson<BatchRequest>(c);
  const { mailbox, stub } = await open(c, "write");
  return c.json(await stub.batch(body, batchOptions(mailbox)));
});

/** How to unsubscribe, or null. A message whose body cannot be read for it still opens. */
function unsubscribeInfo(fields: HeaderField[], html: string | null, text: string | null): UnsubscribeInfo | null {
  try {
    return findUnsubscribe(fields, html, text);
  } catch (err) {
    console.warn("Could not look for an unsubscribe link", err);
    return null;
  }
}

async function messageOr404(c: Ctx) {
  const { stub } = await open(c, "read");
  const entry = await stub.getMessage(c.req.param("id")!);
  if (!entry) throw notFound("Message");
  return entry;
}

mailRoutes.get("/mailboxes/:mailbox/messages/:id", async (c) => {
  const entry = await messageOr404(c);
  const obj = await c.env.MESSAGES.get(entry.r2_key);
  if (!obj) throw notFound("Message content");
  const content = await parseContent(await obj.arrayBuffer());
  const { header: _h, structure: _s, envelope: _e, r2_key: _k, references, ai, ...summary } = entry;
  const fields = parseHeaderFields(entry.header ?? "");
  const auth = readCloudflareAuthResults(fields);
  const detail: MessageDetail = {
    ...summary,
    headers: content.headers,
    reply_to: content.replyTo,
    bcc: content.bcc,
    references,
    text: content.text,
    html: content.html,
    attachments: content.attachments,
    authentication: auth,
    unsubscribe: unsubscribeInfo(fields, content.html, content.text),
    spam_filter: ai?.spam ?? null,
    smart_tabs: ai?.tab ?? null,
    ...(ai?.details && { details: ai.details }),
    ...(ai?.details_feedback && { details_feedback: ai.details_feedback }),
  };
  return c.json(detail);
});

/** Writes to a list to ask it to stop, from the address the list sends to, so the list knows whom to drop. */
async function emailUnsubscribe(
  env: AppEnv,
  mailbox: MailboxRow,
  entry: Pick<MessageIndexEntry, "id" | "to" | "cc">,
  mailto: NonNullable<ReturnType<typeof parseMailto>>,
): Promise<void> {
  const own = (await mailboxAddresses(db(env), [mailbox.id])).get(mailbox.id) ?? [];
  const received = [...entry.to, ...entry.cc].map((a) => normalizeAddress(a.address)).find((a) => a && own.includes(a));
  const from = received ?? own[0];
  if (!from) throw new ApiError(409, "conflict", "This mailbox has no address to send from.");
  await sendFields(
    env,
    mailbox,
    { from, to: [mailto.to], subject: mailto.subject || "Unsubscribe", text: mailto.body || "Unsubscribe", save_copy: false },
    // Twice for one message sends once.
    { idempotencyKey: `unsubscribe:${entry.id}`, defaultSaveCopy: false },
  );
}

/** Asks the sender to stop: with a one-click request, or else an email. Null when neither works. */
async function askToStop(
  env: AppEnv,
  mailbox: MailboxRow,
  entry: Pick<MessageIndexEntry, "id" | "to" | "cc">,
  info: UnsubscribeInfo,
): Promise<UnsubscribeResult | null> {
  if (info.one_click && info.url && (await postOneClick(info.url))) return { method: "one_click" };
  const mailto = info.mailto ? parseMailto(info.mailto) : null;
  if (!mailto) return null;
  await emailUnsubscribe(env, mailbox, entry, mailto);
  return { method: "email" };
}

/**
 * Asks the sender to stop, the way the message offers: an RFC 8058 one-click request, or
 * an email from the address the message came to. A sender with only a web page is left
 * to the reader, with its address in the result. Done, the message gets `$Unsubscribed`.
 */
mailRoutes.post("/mailboxes/:mailbox/messages/:id/unsubscribe", async (c) => {
  // It reads the message to find how to unsubscribe, and answers with what it found.
  const auth = c.get("auth");
  if (auth.kind === "api_key" && !auth.permissions.has("read")) throw forbidden("This API key lacks the read permission.");
  const { mailbox, stub } = await open(c, "send");
  const entry = await stub.getMessage(c.req.param("id")!);
  if (!entry) throw notFound("Message");
  const obj = await c.env.MESSAGES.get(entry.r2_key);
  if (!obj) throw notFound("Message content");
  const content = await parseContent(await obj.arrayBuffer());
  const info = unsubscribeInfo(parseHeaderFields(entry.header ?? ""), content.html, content.text);
  if (!info) throw new ApiError(409, "conflict", "This message gives no way to unsubscribe.");

  const result = await askToStop(c.env, mailbox, entry, info);
  if (!result) {
    // Only a mailto: link that could not be read.
    if (!info.url) throw new ApiError(409, "conflict", "This message's unsubscribe link cannot be used.");
    return c.json({ method: "website", url: info.url } satisfies UnsubscribeResult);
  }
  await stub.batch({ action: "flags", ids: [entry.id], flags: { add: [UNSUBSCRIBED_KEYWORD] } });
  return c.json(result);
});

/**
 * The one byte range a `Range` header asks for in a message of `size` bytes (RFC 9110, 14.1.2).
 * Null when the header is not a single valid range, which is then ignored and the whole
 * message sent; "unsatisfiable" when the range starts past the end.
 */
export function byteRange(header: string, size: number): { offset: number; length: number } | "unsatisfiable" | null {
  const m = /^bytes=(\d*)-(\d*)$/i.exec(header.trim());
  if (!m || (m[1] === "" && m[2] === "")) return null;
  if (m[1] === "") {
    const suffix = Number(m[2]);
    if (suffix === 0 || size === 0) return "unsatisfiable";
    const offset = Math.max(size - suffix, 0);
    return { offset, length: size - offset };
  }
  const first = Number(m[1]);
  const last = m[2] === "" ? Infinity : Number(m[2]);
  if (last < first) return null;
  if (first >= size) return "unsatisfiable";
  return { offset: first, length: Math.min(last, size - 1) - first + 1 };
}

/** The original bytes. Supports `Range`, so one MIME part can be read using the offsets in its structure. */
mailRoutes.get("/mailboxes/:mailbox/messages/:id/raw", async (c) => {
  const entry = await messageOr404(c);
  const rangeHeader = c.req.header("Range");
  const range = rangeHeader ? byteRange(rangeHeader, entry.size) : null;
  if (range === "unsatisfiable") {
    // With the API's error body, as every refusal has: the proxy takes a 4xx without one to come from in front of the Worker.
    const body: ApiErrorBody = { error: { code: "bad_request", message: "The range starts past the end of the message." } };
    return Response.json(body, { status: 416, headers: { "Content-Range": `bytes */${entry.size}` } });
  }
  const obj = await c.env.MESSAGES.get(entry.r2_key, range ? { range } : undefined);
  if (!obj) throw notFound("Message content");
  const headers = new Headers({
    "Content-Type": "message/rfc822",
    "Accept-Ranges": "bytes",
    "Content-Security-Policy": "sandbox; default-src 'none'",
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": "private, no-store",
  });
  if (c.get("web")) headers.set("Content-Disposition", `attachment; filename="message-${entry.id}.eml"`);
  if (range) {
    headers.set("Content-Range", `bytes ${range.offset}-${range.offset + range.length - 1}/${obj.size}`);
    headers.set("Content-Length", String(range.length));
    return new Response(obj.body, { status: 206, headers });
  }
  headers.set("Content-Length", String(obj.size));
  return new Response(obj.body, { headers });
});

/**
 * A message's remote image, fetched here for the web inbox so that the browser never follows
 * a sender's URL with the reader's cookie (mail/remote.ts). Only on the web hostname, the one
 * that shows messages.
 */
mailRoutes.get("/mailboxes/:mailbox/remote", async (c) => {
  if (!c.get("web")) throw new ApiError(404, "not_found", "Remote content is shown only in the web inbox.");
  await open(c, "read");
  const target = c.req.query("url");
  if (!target) throw badRequest("url is required.");
  const { webHostname } = await getConfig(c.env);
  const ownHosts = [new URL(c.req.url).hostname, ...(webHostname ? [webHostname] : [])];
  return fetchRemote(target, ownHosts);
});

const INLINE_SAFE = new Set(["image/png", "image/jpeg", "image/gif", "image/webp", "image/avif"]);

mailRoutes.get("/mailboxes/:mailbox/messages/:id/attachments/:n", async (c) => {
  const entry = await messageOr404(c);
  const n = intParam(c.req.param("n"), "n");
  const obj = await c.env.MESSAGES.get(entry.r2_key);
  if (!obj) throw notFound("Message content");
  const content = await parseContent(await obj.arrayBuffer());
  const att = content.email.attachments[n];
  const info = content.attachments[n];
  if (!att || !info) throw notFound("Attachment");
  const body = typeof att.content === "string" ? new TextEncoder().encode(att.content) : att.content;
  const inline = c.req.query("inline") === "1" && INLINE_SAFE.has(info.content_type.toLowerCase());
  const filename = info.filename ?? `attachment-${n}`;
  return new Response(body, {
    headers: {
      // Attachments are served from the web inbox's origin, so never let them run as a page.
      "Content-Type": inline ? info.content_type : "application/octet-stream",
      "Content-Disposition": `${inline ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(filename)}`,
      "Content-Security-Policy": "sandbox; default-src 'none'",
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "private, max-age=300",
      "X-Flaremail-Content-Type": info.content_type,
    },
  });
});

mailRoutes.patch("/mailboxes/:mailbox/messages/:id", async (c) => {
  const body = await readJson<UpdateMessageRequest>(c);
  if (body.details_feedback !== undefined && body.details_feedback !== "right" && body.details_feedback !== "wrong") {
    throw badRequest("details_feedback must be right or wrong.");
  }
  const { mailbox, stub } = await open(c, "write");
  return c.json(await stub.updateMessage(c.req.param("id")!, body, batchOptions(mailbox)));
});

mailRoutes.delete("/mailboxes/:mailbox/messages/:id", async (c) => {
  const { stub } = await open(c, "write");
  await stub.deleteMessage(c.req.param("id")!);
  return c.body(null, 204);
});

// ---------------------------------------------------------------- drafts and sending

mailRoutes.post("/mailboxes/:mailbox/drafts", async (c) => {
  const body = await readJson<SaveDraftRequest>(c);
  const { mailbox, stub } = await open(c, "write");
  const addresses = (await mailboxAddresses(db(c.env), [mailbox.id])).get(mailbox.id) ?? [];
  const fromInput = body.from ? readAddress(body.from, "from") : { name: mailbox.display_name, address: addresses[0] ?? "" };
  const fromAddress = normalizeAddress(fromInput.address);
  if (!fromAddress || !addresses.includes(fromAddress)) throw badRequest("from must be an address of this mailbox.");
  if (body.subject !== undefined && typeof body.subject !== "string") throw badRequest("subject must be text.");
  const raw = composeMessage({
    from: { name: fromInput.name, address: fromAddress },
    to: readAddressList(body.to, "to"),
    cc: readAddressList(body.cc, "cc"),
    bcc: readAddressList(body.bcc, "bcc"),
    replyTo: body.reply_to ? readAddress(body.reply_to, "reply_to") : null,
    subject: body.subject ?? "",
    text: body.text,
    html: body.html,
    inReplyTo: body.in_reply_to ?? null,
    references: body.references,
    attachments: readAttachments(body.attachments),
    messageId: newMessageId(splitAddress(fromAddress)!.domain),
  });
  if (raw.length > MAX_MESSAGE_BYTES) throw new ApiError(413, "payload_too_large", "Messages are limited to 25 MiB.");
  const { index, search } = await indexMessage(raw);
  const key = await putRaw(c.env, mailbox.id, raw);
  let result;
  try {
    result = await stub.append({
      r2_key: key,
      size: raw.length,
      received_at: Date.now(),
      index,
      search,
      folder: "drafts",
      flags: ["\\Draft", "\\Seen"],
      quota_bytes: mailbox.quota_bytes,
    });
  } catch (err) {
    await deleteUnreferenced(c.env, mailbox.id, [key]);
    throw err;
  }
  // Only a draft is replaced; an ID that names other mail leaves it alone.
  if (body.replace_id !== undefined) await stub.deleteDraft(body.replace_id).catch(() => undefined);
  return c.json(result, 201);
});

mailRoutes.post("/mailboxes/:mailbox/send", async (c) => {
  const { mailbox } = await open(c, "send");
  const auth = c.get("auth");
  const idempotencyKey = c.req.header("Idempotency-Key")?.slice(0, 200) || null;
  // Mail apps save their own copy to Sent over IMAP; a second copy would be a duplicate.
  const defaultSaveCopy = auth.kind !== "proxy";
  const contentType = (c.req.header("Content-Type") ?? "").toLowerCase();
  if (contentType.startsWith("message/rfc822")) {
    const raw = await readRaw(c);
    const recipients = c.req.queries("rcpt") ?? [];
    const saveCopy = c.req.query("save_copy");
    return c.json(
      await sendRaw(c.env, mailbox, raw, {
        recipients,
        idempotencyKey,
        saveCopy: saveCopy === undefined ? defaultSaveCopy : saveCopy === "true" || saveCopy === "1",
      }),
    );
  }
  const body = await readJson<SendRequest>(c);
  return c.json(await sendFields(c.env, mailbox, body, { idempotencyKey, defaultSaveCopy }));
});

mailRoutes.get("/mailboxes/:mailbox/outbound", async (c) => {
  const { stub } = await open(c, "read");
  return c.json(await stub.listOutbound({ limit: optionalInt(c.req.query("limit"), "limit"), cursor: c.req.query("cursor") }));
});

// ---------------------------------------------------------------- live updates

mailRoutes.get("/mailboxes/:mailbox/events", async (c) => {
  const { stub } = await open(c, "read");
  if (c.req.header("Upgrade")?.toLowerCase() !== "websocket") {
    throw new ApiError(426, "bad_request", "This endpoint is a WebSocket.");
  }
  return stub.fetch(c.req.raw);
});

// ---------------------------------------------------------------- sender lists

function senderPattern(value: string): string {
  const v = value.trim().toLowerCase();
  if (v.startsWith("@")) {
    const domain = splitAddress(`x${v}`);
    if (!domain) throw badRequest("Invalid domain pattern.");
    return `@${domain.domain}`;
  }
  const address = normalizeAddress(v);
  if (!address) throw badRequest("pattern must be an address or @domain.");
  return address;
}

mailRoutes.get("/mailboxes/:mailbox/senders", async (c) => {
  const { stub } = await open(c, "read");
  return c.json({ items: await stub.listSenderRules(), next_cursor: null });
});

mailRoutes.post("/mailboxes/:mailbox/senders", async (c) => {
  const body = await readJson<CreateSenderRuleRequest>(c);
  const { stub } = await open(c, "write");
  if (body.action !== "block" && body.action !== "allow") throw badRequest("action must be block or allow.");
  return c.json(await stub.putSenderRule(senderPattern(requireString(body.pattern, "pattern", 320)), body.action), 201);
});

mailRoutes.delete("/mailboxes/:mailbox/senders/:pattern", async (c) => {
  const { stub } = await open(c, "write");
  // Hono has already decoded the parameter; decoding it again breaks patterns with "%".
  if (!(await stub.deleteSenderRule(senderPattern(c.req.param("pattern"))))) {
    throw notFound("Sender rule");
  }
  return c.body(null, 204);
});

// ---------------------------------------------------------------- contacts

/** Recipients to suggest. The mailbox's own addresses are left out: mail imported from Gmail labels can name them as a sender. */
mailRoutes.get("/mailboxes/:mailbox/contacts", async (c) => {
  const { mailbox, stub } = await open(c, "read");
  const q = c.req.query("q")?.slice(0, 320);
  const limit = Math.min(Math.max(optionalInt(c.req.query("limit"), "limit") ?? 20, 1), MAX_CONTACTS);
  const own = (await mailboxAddresses(db(c.env), [mailbox.id])).get(mailbox.id) ?? [];
  return c.json({ items: await stub.contacts({ q, limit, exclude: own.map((a) => a.toLowerCase()) }), next_cursor: null } satisfies Page<Contact>);
});

// ---------------------------------------------------------------- AI settings

// Anyone who can read the mailbox sees which AI features are on. Admins change them with
// the mailbox (PATCH /v1/mailboxes/{mailbox}, in admin.ts), since the deployment pays for them.
mailRoutes.get("/mailboxes/:mailbox/ai", async (c) => {
  const { mailbox } = await open(c, "read");
  return c.json(aiSettings(mailbox.ai));
});

/** How far search by meaning has got through the mailbox's mail. */
mailRoutes.get("/mailboxes/:mailbox/ai/search-index", async (c) => {
  const { mailbox, stub } = await open(c, "read");
  if (!aiSettings(mailbox.ai).semantic_search || !mailbox.search_index) {
    return c.json({ state: "off", indexed: 0, total: 0 } satisfies SearchIndexStatus);
  }
  return c.json(await stub.searchIndexStatus());
});

// Everyone who can read the mailbox sees the AI agents an admin connected to it, since its
// mail goes to them (mcp/server.ts).
mailRoutes.get("/mailboxes/:mailbox/agents", async (c) => {
  const { mailbox } = await open(c, "read");
  return c.json({ items: await connectedAgents(db(c.env), mailbox.id), next_cursor: null } satisfies Page<ConnectedAgent>);
});

// ---------------------------------------------------------------- summaries and writing help

const AI_OFF = {
  summaries: "Thread summaries are off for this mailbox. An admin can turn them on in Admin → Mailboxes.",
  writing_help: "Writing help is off for this mailbox. An admin can turn it on in Admin → Mailboxes.",
} as const;

/** Opens the mailbox for an AI feature, which must be on for it. */
async function openAi(c: Ctx, feature: keyof typeof AI_OFF) {
  const opened = await open(c, "read");
  if (!aiSettings(opened.mailbox.ai)[feature]) throw forbidden(AI_OFF[feature]);
  return opened;
}

/** Who "you" is when the model reads the mailbox's mail, with dates in the `tz` the request names. */
export async function readerOf(c: Ctx, mailbox: MailboxRow): Promise<Reader> {
  const addresses = (await mailboxAddresses(db(c.env), [mailbox.id])).get(mailbox.id) ?? [];
  return { name: mailbox.display_name, addresses: addresses.map((a) => a.toLowerCase()), timeZone: timeZoneParam(c.req.query("tz")) };
}

const aiUnavailable = () => new ApiError(503, "ai_unavailable", "Workers AI did not answer. Try again in a moment.");

/** The most messages of a conversation a summary reads: the newest. */
const SUMMARY_MESSAGES = 30;
/** Earlier messages of the conversation the model reads before the one to reply to. */
const REPLY_CONTEXT = 2;

const covers = (sources: Pick<AiSourceMessage, "seq">[]) => sources.map((m) => m.seq).join(",");

function storedSummary(threadId: string, kept: { content: AiAnswerContent; created_at: number }): ThreadSummary {
  const content = "bullets" in kept.content ? kept.content : { bullets: [], message_ids: [] };
  return { thread_id: threadId, bullets: content.bullets, message_ids: content.message_ids, created_at: kept.created_at };
}

/** The conversation's summary, if one was made since it last changed. */
mailRoutes.get("/mailboxes/:mailbox/threads/:thread/summary", async (c) => {
  const { stub } = await openAi(c, "summaries");
  const threadId = requireString(c.req.param("thread"), "thread", 64);
  const now = await stub.aiThreadCovers(threadId, SUMMARY_MESSAGES);
  if (!now) throw notFound("Conversation");
  const kept = await stub.aiAnswer("summary", threadId, now);
  if (!kept) throw notFound("Summary");
  return c.json(storedSummary(threadId, kept));
});

/** Summarizes the conversation, or returns the summary made since it last changed. */
mailRoutes.post("/mailboxes/:mailbox/threads/:thread/summary", async (c) => {
  const { mailbox, stub } = await openAi(c, "summaries");
  const threadId = requireString(c.req.param("thread"), "thread", 64);
  const sources = await stub.aiThread(threadId, SUMMARY_MESSAGES);
  if (!sources.length) throw notFound("Conversation");
  const kept = await stub.aiAnswer("summary", threadId, covers(sources));
  if (kept) return c.json(storedSummary(threadId, kept));
  const made = await summarize(c.env, sources, await readerOf(c, mailbox), c.req.raw.signal);
  if (!made) throw aiUnavailable();
  const createdAt = await stub.saveAiAnswer("summary", threadId, covers(sources), made);
  return c.json({ thread_id: threadId, ...made, created_at: createdAt } satisfies ThreadSummary);
});

/** Short replies to a message, made once and kept with it. */
mailRoutes.post("/mailboxes/:mailbox/messages/:id/replies", async (c) => {
  const { mailbox, stub } = await openAi(c, "writing_help");
  const id = c.req.param("id")!;
  const sources = await stub.aiMessage(id, REPLY_CONTEXT);
  const message = sources.at(-1);
  if (!message) throw notFound("Message");
  const kept = await stub.aiAnswer("replies", id, String(message.seq));
  if (kept && "replies" in kept.content) return c.json({ replies: kept.content.replies } satisfies SuggestedReplies);
  const replies = await suggestReplies(c.env, sources, await readerOf(c, mailbox), c.req.raw.signal);
  if (!replies) throw aiUnavailable();
  await stub.saveAiAnswer("replies", id, String(message.seq), { replies });
  return c.json({ replies } satisfies SuggestedReplies);
});

/** Drafts or rewrites what someone is writing. Nothing is sent or saved. */
mailRoutes.post("/mailboxes/:mailbox/assist", async (c) => {
  const body = await readJson<AssistRequest>(c);
  const { mailbox, stub } = await openAi(c, "writing_help");
  if (!ASSIST_ACTIONS.includes(body.action)) throw badRequest(`action must be one of ${ASSIST_ACTIONS.join(", ")}.`);
  if (typeof body.text !== "string" || !body.text.trim()) throw badRequest("text is required.");
  if (body.text.length > MAX_ASSIST_TEXT) throw badRequest(`text can be at most ${MAX_ASSIST_TEXT.toLocaleString("en-US")} characters.`);
  let answering: AiSourceMessage[] = [];
  if (body.reply_to !== undefined) {
    answering = await stub.aiMessage(requireString(body.reply_to, "reply_to", 64), 0);
    if (!answering.length) throw notFound("Message");
  }
  const text = await assist(c.env, { action: body.action, text: body.text, answering }, await readerOf(c, mailbox), c.req.raw.signal);
  if (!text) throw aiUnavailable();
  return c.json({ text } satisfies AssistResult);
});
