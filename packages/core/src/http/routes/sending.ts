// Drafts, sending, what became of what was sent, and live updates.

import { Hono } from "hono";
import { MAX_MESSAGE_BYTES, type SaveDraftRequest, type SendRequest } from "@flaremail/api";
import { mailboxAddresses } from "../../directory/directory";
import { normalizeAddress, splitAddress } from "../../lib/address";
import { ApiError, badRequest } from "../../lib/errors";
import { composeMessage, newMessageId } from "../../mail/compose";
import { deleteUnreferenced, indexMessage, putRaw } from "../../mail/ingest";
import { checkContent, readAddress, readAddressList, readAttachments, sendFields, sendRaw } from "../../mail/send";
import { optionalInt, readJson, type HonoEnv } from "../util";
import { openMailbox, readRaw } from "./mailbox-request";

export const sendingRoutes = new Hono<HonoEnv>();

sendingRoutes.post("/mailboxes/:mailbox/drafts", async (c) => {
  const body = await readJson<SaveDraftRequest>(c);
  const { mailbox, stub } = await openMailbox(c, "write");
  const addresses = (await mailboxAddresses(c.env.db, [mailbox.id])).get(mailbox.id) ?? [];
  const fromInput = body.from ? readAddress(body.from, "from") : { name: mailbox.display_name, address: addresses[0] ?? "" };
  const fromAddress = normalizeAddress(fromInput.address);
  if (!fromAddress || !addresses.includes(fromAddress)) throw badRequest("from must be an address of this mailbox.");
  if (body.subject !== undefined && typeof body.subject !== "string") throw badRequest("subject must be text.");
  checkContent(body);
  const raw = composeMessage({
    from: { name: fromInput.name, address: fromAddress },
    to: readAddressList(body.to, "to"),
    cc: readAddressList(body.cc, "cc"),
    bcc: readAddressList(body.bcc, "bcc"),
    replyTo: body.reply_to ? readAddress(body.reply_to, "reply_to") : null,
    subject: body.subject ?? "",
    text: body.text ?? undefined,
    html: body.html ?? undefined,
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

sendingRoutes.post("/mailboxes/:mailbox/send", async (c) => {
  const { mailbox } = await openMailbox(c, "send");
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

sendingRoutes.get("/mailboxes/:mailbox/outbound", async (c) => {
  const { stub } = await openMailbox(c, "read");
  return c.json(await stub.listOutbound({ limit: optionalInt(c.req.query("limit"), "limit"), cursor: c.req.query("cursor") }));
});

sendingRoutes.get("/mailboxes/:mailbox/events", async (c) => {
  const { mailbox } = await openMailbox(c, "read");
  if (c.req.header("Upgrade")?.toLowerCase() !== "websocket") {
    throw new ApiError(426, "bad_request", "This endpoint is a WebSocket.");
  }
  return c.env.mailboxes.live(mailbox.id, c.req.raw);
});
