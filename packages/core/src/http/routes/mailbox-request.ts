// What the endpoints of one mailbox read from a request: the mailbox, a folder, a raw message.

import { MAX_MESSAGE_BYTES, type FolderRole } from "@flaremail/api";
import { requireMailbox, type MailboxNeed } from "../../auth/context";
import type { MailboxRow } from "../../directory/directory";
import { aiSettings } from "../../ai/settings";
import { ApiError, badRequest } from "../../lib/errors";
import type { BatchOptions, FolderRef } from "../../mailbox/types";
import type { Ctx } from "../util";

const ROLES: FolderRole[] = ["inbox", "sent", "drafts", "trash", "junk", "archive"];

export function folderRef(value: string | undefined, name = "folder"): FolderRef {
  if (value === undefined || value === "") throw badRequest(`${name} is required.`);
  if (/^\d+$/.test(value)) return Number(value);
  const lower = value.toLowerCase() as FolderRole;
  if (ROLES.includes(lower)) return lower;
  throw badRequest(`${name} must be a folder ID or one of ${ROLES.join(", ")}.`);
}

export async function openMailbox(c: Ctx, need: MailboxNeed) {
  const mailboxId = c.req.param("mailbox")!;
  const mailbox = await requireMailbox(c.env, c.get("auth"), mailboxId, need);
  return { mailbox, stub: c.env.mailboxes.get(mailboxId) };
}

/** While the spam filter is on, mail moved into or out of Junk is kept as examples for it (docs/ai-features.md, 4.2). */
export function batchOptions(mailbox: MailboxRow): BatchOptions {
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
