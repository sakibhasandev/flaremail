// A mailbox's messages: listing, reading, changing and storing them.

import { Hono } from "hono";
import {
  SEARCH_SORTS,
  CATEGORIES,
  UNSUBSCRIBED_KEYWORD,
  type ApiErrorBody,
  type BatchItem,
  type BatchRequest,
  type MessageDetail,
  type MessageIndexEntry,
  type SearchSort,
  type UpdateMessageRequest,
  type Category,
  type UnsubscribeInfo,
  type UnsubscribeResult,
} from "@flaremail/api";
import type { Platform } from "../../platform";
import { readsMail } from "../../auth/context";
import { mailboxAddresses, type MailboxRow } from "../../directory/directory";
import { findByMeaning } from "../../ai/meaning";
import { normalizeAddress } from "../../lib/address";
import { ApiError, badRequest, forbidden, notFound } from "../../lib/errors";
import { getConfig } from "../../config";
import { readAuthResults } from "../../mail/auth-results";
import { fetchRemote } from "../../mail/remote";
import { parseContent } from "../../mail/content";
import { deleteUnreferenced, indexMessage, putRaw } from "../../mail/ingest";
import { parseHeaderFields, type HeaderField } from "../../mail/mime";
import { sendFields } from "../../mail/send";
import { findUnsubscribe, parseMailto, postOneClick } from "../../mail/unsubscribe";
import type { MessageFilter, StoredMessage } from "../../mailbox/types";
import { senderPictures } from "../../pictures";
import { intParam, optionalInt, readJson, requireString, type Ctx, type HonoEnv } from "../util";
import { batchOptions, folderRef, openMailbox, readRaw } from "./mailbox-request";

export const messageRoutes = new Hono<HonoEnv>();

messageRoutes.get("/mailboxes/:mailbox/messages", async (c) => {
  const { mailbox, stub } = await openMailbox(c, "read");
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
  if (q.thread !== undefined) {
    const page = await stub.listMessages({ thread: requireString(q.thread, "thread", 64), newest: q.newest === "1" });
    const pictures = await senderPictures(c.env, mailbox.id, page.items);
    return c.json({ ...page, items: page.items.map((m) => ({ ...m, from_picture: pictures.get(m.id) })) });
  }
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
export function timeZoneParam(value: string | undefined): string | undefined {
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
messageRoutes.post("/mailboxes/:mailbox/messages", async (c) => {
  const { mailbox, stub } = await openMailbox(c, "write");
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

messageRoutes.post("/mailboxes/:mailbox/messages/batch", async (c) => {
  const body = await readJson<BatchRequest>(c);
  const { mailbox, stub } = await openMailbox(c, "write");
  // The result names each message it changed. A key that may not read mail names them itself:
  // a range of UIDs would otherwise tell it which messages a folder holds, and their flags.
  if (body.uids !== undefined && !readsMail(c.get("auth"))) {
    throw forbidden("Without the read permission, name the messages by ids, not by folder_id and uids.");
  }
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
  const { stub } = await openMailbox(c, "read");
  const entry = await stub.getMessage(c.req.param("id")!);
  if (!entry) throw notFound("Message");
  return entry;
}

/** A stored message's text, attachments and headers, decoded. */
async function readContent(env: Platform, entry: Pick<StoredMessage, "r2_key">) {
  const obj = await env.files.get(entry.r2_key);
  if (!obj) throw notFound("Message content");
  return parseContent(await obj.arrayBuffer());
}

messageRoutes.get("/mailboxes/:mailbox/messages/:id", async (c) => {
  const entry = await messageOr404(c);
  const [content, pictures] = await Promise.all([
    readContent(c.env, entry),
    senderPictures(c.env, c.req.param("mailbox"), [entry]),
  ]);
  const { header: _h, structure: _s, envelope: _e, r2_key: _k, references, ai, ...summary } = entry;
  const fields = parseHeaderFields(entry.header ?? "");
  const auth = readAuthResults(fields, c.env.inbound.authServId);
  const detail: MessageDetail = {
    ...summary,
    from_picture: pictures.get(entry.id),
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
  env: Platform,
  mailbox: MailboxRow,
  entry: Pick<MessageIndexEntry, "id" | "to" | "cc">,
  mailto: NonNullable<ReturnType<typeof parseMailto>>,
): Promise<void> {
  const own = (await mailboxAddresses(env.db, [mailbox.id])).get(mailbox.id) ?? [];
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
  env: Platform,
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
messageRoutes.post("/mailboxes/:mailbox/messages/:id/unsubscribe", async (c) => {
  // It reads the message to find how to unsubscribe, and answers with what it found.
  const auth = c.get("auth");
  if (auth.kind === "api_key" && !auth.permissions.has("read")) throw forbidden("This API key lacks the read permission.");
  const { mailbox, stub } = await openMailbox(c, "send");
  const entry = await stub.getMessage(c.req.param("id")!);
  if (!entry) throw notFound("Message");
  const content = await readContent(c.env, entry);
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
messageRoutes.get("/mailboxes/:mailbox/messages/:id/raw", async (c) => {
  const entry = await messageOr404(c);
  const rangeHeader = c.req.header("Range");
  const range = rangeHeader ? byteRange(rangeHeader, entry.size) : null;
  if (range === "unsatisfiable") {
    // With the API's error body, as every refusal has: the proxy takes a 4xx without one to come from in front of the Worker.
    const body: ApiErrorBody = { error: { code: "bad_request", message: "The range starts past the end of the message." } };
    return Response.json(body, { status: 416, headers: { "Content-Range": `bytes */${entry.size}` } });
  }
  const obj = await c.env.files.get(entry.r2_key, range ?? undefined);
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
messageRoutes.get("/mailboxes/:mailbox/remote", async (c) => {
  if (!c.get("web")) throw new ApiError(404, "not_found", "Remote content is shown only in the web inbox.");
  await openMailbox(c, "read");
  const target = c.req.query("url");
  if (!target) throw badRequest("url is required.");
  const { webHostname } = await getConfig(c.env);
  const ownHosts = [new URL(c.req.url).hostname, ...(webHostname ? [webHostname] : [])];
  return fetchRemote(target, ownHosts);
});

const INLINE_SAFE = new Set(["image/png", "image/jpeg", "image/gif", "image/webp", "image/avif"]);

messageRoutes.get("/mailboxes/:mailbox/messages/:id/attachments/:n", async (c) => {
  const entry = await messageOr404(c);
  const n = intParam(c.req.param("n"), "n");
  const content = await readContent(c.env, entry);
  const att = content.email.attachments[n];
  const info = content.attachments[n];
  if (!att || !info) throw notFound("Attachment");
  const body = typeof att.content === "string" ? new TextEncoder().encode(att.content) : att.content;
  const inline = c.req.query("inline") === "1" && INLINE_SAFE.has(info.content_type.toLowerCase());
  const filename = info.filename ?? `attachment-${n}`;
  return new Response(body as BodyInit, {
    headers: {
      // Attachments are served from the web inbox's origin, so never let them run as a page.
      "Content-Type": inline ? info.content_type : "application/octet-stream",
      "Content-Disposition": `${inline ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(filename)}`,
      "Content-Security-Policy": "sandbox; default-src 'none'",
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "private, max-age=300",
      // As the sender wrote it, unless a header cannot carry it.
      "X-Flaremail-Content-Type": /^[\x20-\x7e]+$/.test(info.content_type) ? info.content_type : "application/octet-stream",
    },
  });
});

messageRoutes.patch("/mailboxes/:mailbox/messages/:id", async (c) => {
  const body = await readJson<UpdateMessageRequest>(c);
  if (body.details_feedback !== undefined && body.details_feedback !== "right" && body.details_feedback !== "wrong") {
    throw badRequest("details_feedback must be right or wrong.");
  }
  const { mailbox, stub } = await openMailbox(c, "write");
  const message = await stub.updateMessage(c.req.param("id")!, body, batchOptions(mailbox));
  if (readsMail(c.get("auth"))) return c.json(message);
  // A key that may change mail but not read it learns where the message now is, as a batch's
  // item says, and nothing of who wrote it or what it says.
  const { id, folder_id, uid, modseq, flags } = message;
  const placed: BatchItem = { id, folder_id, uid, modseq, flags };
  return c.json(placed);
});

messageRoutes.delete("/mailboxes/:mailbox/messages/:id", async (c) => {
  const { stub } = await openMailbox(c, "write");
  await stub.deleteMessage(c.req.param("id")!);
  return c.body(null, 204);
});
