// Delivery-failure notices: a message put in the sender's inbox when one of
// their messages did not reach a recipient, so that a person using a mail
// app, which was told the message was accepted, learns that it was not
// delivered.

import { mailboxStub, type AppEnv } from "../env";
import { splitAddress } from "../lib/address";
import { composeFailureNotice } from "./compose";
import { deleteUnreferenced, indexMessage, putRaw } from "./ingest";

/**
 * The delivery key of the notice for one recipient of one sent message. The
 * mailbox stores a delivery with a given key once, so the notice is stored
 * once however often the event that reports the failure is handled.
 */
export function failureNoticeKey(outboundId: number, recipient: string): string {
  return `notice:${outboundId}:${recipient.toLowerCase()}`;
}

export async function storeFailureNotice(
  env: AppEnv,
  mailboxId: string,
  input: {
    outboundId: number;
    /** The address the message was sent from, which the notice goes to. */
    sender: string;
    recipient: string;
    subject: string;
    status: string;
    detail: string | null;
    originalMessageId: string | null;
  },
): Promise<void> {
  const raw = composeFailureNotice({
    to: input.sender,
    domain: splitAddress(input.sender)?.domain ?? "localhost",
    recipient: input.recipient,
    subject: input.subject,
    status: input.status,
    detail: input.detail,
    originalMessageId: input.originalMessageId,
  });
  const { index, search } = await indexMessage(raw);
  const key = await putRaw(env, mailboxId, raw);
  let result;
  try {
    result = await mailboxStub(env, mailboxId).deliver({
      r2_key: key,
      size: raw.length,
      received_at: Date.now(),
      index,
      search,
      dedupe_key: failureNoticeKey(input.outboundId, input.recipient),
      sender: null,
      junk: { junk: false, reason: null, dmarc_failed: false },
      quota_bytes: null,
    });
  } catch (err) {
    // The notice may be stored even so, and then a retry finds its key and stores no other.
    await deleteUnreferenced(env, mailboxId, [key]);
    throw err;
  }
  if (result.status !== "stored") await env.MESSAGES.delete(key);
}
