// Turns raw message bytes into what the mailbox index stores, and writes the
// bytes to R2. Used for incoming mail, imports, drafts and Sent copies.

import type { EmailAddress } from "@flaremail/api";
import type { AppEnv } from "../env";
import { randomId } from "../lib/crypto";
import type { IndexFields, SearchFields } from "../mailbox/types";
import { extractText } from "./content";
import {
  flattenAddresses,
  getHeader,
  hasAttachments,
  parseDate,
  parseMessage,
  parseMessageIds,
  type ParsedMessage,
} from "./mime";

export interface Indexed {
  parsed: ParsedMessage;
  index: IndexFields;
  search: SearchFields;
}

function searchable(list: EmailAddress[]): string {
  return list.map((a) => (a.name ? `${a.name} ${a.address}` : a.address)).join(" ");
}

export async function indexMessage(raw: Uint8Array): Promise<Indexed> {
  const parsed = parseMessage(raw);
  const env = parsed.envelope;
  const from = flattenAddresses(env.from);
  const to = flattenAddresses(env.to);
  const cc = flattenAddresses(env.cc);
  const bcc = flattenAddresses(env.bcc);
  const text = await extractText(raw);
  const subject = env.subject ?? "";
  const index: IndexFields = {
    header: parsed.header,
    structure: parsed.structure,
    envelope: env,
    date: parseDate(env.date),
    message_id: parseMessageIds(env.message_id)[0] ?? env.message_id,
    in_reply_to: parseMessageIds(env.in_reply_to)[0] ?? null,
    references: parseMessageIds(getHeader(parsed.fields, "references")),
    from: from[0] ?? null,
    to,
    cc,
    subject,
    snippet: text.snippet,
    has_attachments: hasAttachments(parsed.structure),
  };
  const search: SearchFields = {
    sender: searchable(from),
    recipients: searchable([...to, ...cc, ...bcc]),
    subject,
    body: text.body,
  };
  return { parsed, index, search };
}

export function newObjectKey(mailboxId: string): string {
  return `mailboxes/${mailboxId}/${randomId("obj", 24)}`;
}

export async function putRaw(env: AppEnv, mailboxId: string, raw: Uint8Array): Promise<string> {
  const key = newObjectKey(mailboxId);
  await env.MESSAGES.put(key, raw, { httpMetadata: { contentType: "message/rfc822" } });
  return key;
}
