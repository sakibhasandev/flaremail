// The pass a mailbox's AI features make over a message as it arrives, before
// it is stored (docs/ai-features.md, 3.3). Today that is the spam filter.
//
// The email handler runs it once per delivery. Each target mailbox with the
// filter on says whether its mail needs checking (it knows its sender lists
// and whom it has written to); the model is then asked at most once, however
// many of them want an answer, and each gets the same answer to apply.

import type { SpamFilterResult } from "@flaremail/api";
import { mailboxStub, type AppEnv } from "../env";
import type { AuthResults } from "../mail/auth-results";
import { attachmentPreview, flattenAddresses, getHeader, type ParsedMessage } from "../mail/mime";
import type { IndexFields, SearchFields, SpamCheckInput } from "../mailbox/types";
import { CLASSIFIER } from "./models";
import { classifierAnswers, runModel } from "./run";
import { readSpamAnswer, SPAM_QUESTION } from "./spam";

/** How long a delivery waits for the model before going ahead without it. */
export const ARRIVAL_TIMEOUT_MS = 8000;
/** The most text the model is shown. */
const MAX_TEXT = 3000;
const MAX_ATTACHMENTS = 5;

export interface ArrivingMessage {
  parsed: ParsedMessage;
  index: IndexFields;
  search: SearchFields;
  /** The hosts its links go to. */
  links: string[];
  auth: AuthResults | null;
}

function formatAddress(a: { name: string | null; address: string } | null | undefined): string | null {
  if (!a) return null;
  return a.name ? `${a.name} <${a.address}>` : a.address;
}

/** What the model is shown of a message. Everything but the authentication results was written by its sender. */
export function arrivalState(m: ArrivingMessage) {
  return {
    from: formatAddress(m.index.from),
    reply_to: flattenAddresses(m.parsed.envelope.reply_to).map(formatAddress).join(", ") || null,
    subject: m.index.subject,
    authentication: m.auth && { spf: m.auth.spf, dkim: m.auth.dkim, dmarc: m.auth.dmarc },
    list_unsubscribe: getHeader(m.parsed.fields, "list-unsubscribe") !== null,
    link_hosts: m.links,
    attachments: m.index.has_attachments ? attachmentPreview(m.index.structure, MAX_ATTACHMENTS).map((a) => a.filename) : [],
    text: m.search.body.slice(0, MAX_TEXT),
  };
}

/** Asks the classifier the spam question about a message. Null when it gives no usable answer in time. */
export async function classifySpam(env: Pick<AppEnv, "AI">, message: ArrivingMessage): Promise<SpamFilterResult | null> {
  const input = { model: CLASSIFIER.selector, state: arrivalState(message), questions: { spam: SPAM_QUESTION } };
  return runModel(env, CLASSIFIER.name, input, (output) => readSpamAnswer(classifierAnswers(output)?.spam), {
    timeoutMs: ARRIVAL_TIMEOUT_MS,
  });
}

/**
 * The spam filter's answer for each of `mailboxIds` (those with the filter on) that
 * wants one for this delivery. A mailbox that is missing gets the message as if
 * its filter were off.
 */
export async function spamAnswers(
  env: AppEnv,
  mailboxIds: string[],
  check: SpamCheckInput,
  message: () => ArrivingMessage,
): Promise<Map<string, SpamFilterResult>> {
  const answers = new Map<string, SpamFilterResult>();
  if (mailboxIds.length === 0) return answers;
  const asking = (
    await Promise.all(
      mailboxIds.map(async (id) => {
        try {
          return (await mailboxStub(env, id).needsSpamCheck(check)) ? id : null;
        } catch (err) {
          // Delivering to it will fail too, and the sender will retry.
          console.warn("Could not ask a mailbox whether to check a message for spam", err);
          return null;
        }
      }),
    )
  ).filter((id): id is string => id !== null);
  if (asking.length === 0) return answers;
  const answer = await classifySpam(env, message());
  if (answer) for (const id of asking) answers.set(id, answer);
  return answers;
}
