// The pass a mailbox's AI features make over a message as it arrives, before
// it is stored (docs/ai-features.md, 3.3): the spam filter, smart tabs and key
// details.
//
// The email handler runs it once per delivery. Each target mailbox with a
// feature on says which questions it wants asked about the message, and how to
// look for key details (it knows its sender lists and whom it has written to).
// The classifier is then asked at most once, with every question any of them
// wants, and key details are looked for once, beside it; each mailbox gets the
// answers to its own questions, and the details it asked for, to apply.

import type { Category, KeyDetails, MailboxAiSettings, SmartTabsResult, SpamFilterResult } from "@flaremail/api";
import type { Platform } from "../platform";
import type { AuthResults } from "../mail/auth-results";
import { attachmentPreview, flattenAddresses, getHeader, type ParsedMessage } from "../mail/mime";
import type { ArrivalCheckInput, ArrivalQuestions, DetailsSearch, IndexFields, SearchFields } from "../mailbox/types";
import { detailsFor, findDetails } from "./details";
import { CLASSIFIER } from "./models";
import { classifierAnswers, runModel } from "./run";
import { readSpamAnswer, SPAM_QUESTION } from "./spam";
import { readTabAnswer, TAB_QUESTION } from "./tabs";

/** How long a delivery waits for the model before going ahead without it. */
export const ARRIVAL_TIMEOUT_MS = 8000;
/** The most text the model is shown. */
const MAX_TEXT = 3000;
const MAX_ATTACHMENTS = 5;

interface ArrivingMessage {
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

/** The classifier's answers about an arriving message, for the questions that were asked, and its key details. */
interface ArrivalAnswers {
  spam?: SpamFilterResult;
  tab?: SmartTabsResult;
  details?: KeyDetails;
}

/**
 * Asks the classifier the questions in `asking`, in one call. Holds only the answers
 * it could read; null when it could read none, or gave none in time.
 */
export async function classifyArrival(
  env: Pick<Platform, "ai">,
  message: ArrivingMessage,
  asking: Pick<ArrivalQuestions, "spam" | "tab">,
): Promise<ArrivalAnswers | null> {
  if (!asking.spam && !asking.tab) return null;
  const questions = { ...(asking.spam && { spam: SPAM_QUESTION }), ...(asking.tab && { tab: TAB_QUESTION }) };
  const input = { model: CLASSIFIER.selector, state: arrivalState(message), questions };
  const read = (output: unknown): ArrivalAnswers | null => {
    const answers = classifierAnswers(output);
    const spam = asking.spam ? readSpamAnswer(answers?.spam) : null;
    const tab = asking.tab ? readTabAnswer(answers?.tab) : null;
    if (!spam && !tab) return null;
    if ((asking.spam && !spam) || (asking.tab && !tab)) {
      console.warn(`Workers AI: ${CLASSIFIER.name} answered only some of the questions it was asked`);
    }
    return { ...(spam && { spam }), ...(tab && { tab }) };
  };
  return runModel(env, CLASSIFIER.name, input, read, { timeoutMs: ARRIVAL_TIMEOUT_MS });
}

/** A delivery, as the arrival pass decides what to ask about it. */
interface ArrivingDelivery extends Omit<ArrivalCheckInput, "spam_filter" | "smart_tabs" | "key_details"> {
  /** The tab the header rules chose, which smart tabs never overrule. */
  category: Category | null;
}

/** The most thorough way any mailbox wants key details looked for. */
function widestSearch(searches: DetailsSearch[]): DetailsSearch {
  return searches.includes("model") ? "model" : searches.includes("patterns") ? "patterns" : "none";
}

/**
 * The answers for each target mailbox that wants any. Each mailbox with a feature on
 * says what it wants asked about this delivery; the model is then asked once, with
 * every question any of them wants, key details are looked for once beside it, and
 * each mailbox gets the answers and details it asked for. A mailbox that is missing
 * gets the message as if its features were off.
 */
export async function arrivalAnswers(
  env: Platform,
  targets: { id: string; ai: MailboxAiSettings }[],
  delivery: ArrivingDelivery,
  message: () => ArrivingMessage,
): Promise<Map<string, ArrivalAnswers>> {
  const result = new Map<string, ArrivalAnswers>();
  const { category, ...check } = delivery;
  const wanted = (
    await Promise.all(
      targets.map(async ({ id, ai }) => {
        const features = { spam_filter: ai.spam_filter, smart_tabs: ai.smart_tabs && category === null, key_details: ai.key_details };
        if (!features.spam_filter && !features.smart_tabs && !features.key_details) return null;
        try {
          return { id, asking: await env.mailboxes.get(id).arrivalQuestions({ ...check, ...features }) };
        } catch (err) {
          // Delivering to it will fail too, and the sender will retry.
          console.warn("Could not ask a mailbox what to ask about a message", err);
          return null;
        }
      }),
    )
  ).filter((w) => w !== null && (w.asking.spam || w.asking.tab || w.asking.details !== "none")) as {
    id: string;
    asking: ArrivalQuestions;
  }[];
  if (wanted.length === 0) return result;
  const asking = { spam: wanted.some((w) => w.asking.spam), tab: wanted.some((w) => w.asking.tab) };
  const search = widestSearch(wanted.map((w) => w.asking.details));
  const arriving = message();
  const [answers, found] = await Promise.all([
    classifyArrival(env, arriving, asking),
    search === "none"
      ? null
      : findDetails(env, { from: formatAddress(arriving.index.from), subject: arriving.index.subject, body: arriving.search.body }, search === "model").catch(
          (err) => {
            // A delivery never fails because of an AI feature: the message arrives without key details.
            console.warn("Could not look for key details in a message", err);
            return null;
          },
        ),
  ]);
  for (const w of wanted) {
    const details = found ? detailsFor(found, w.asking.details) : undefined;
    const mine: ArrivalAnswers = {
      ...(w.asking.spam && answers?.spam && { spam: answers.spam }),
      ...(w.asking.tab && answers?.tab && { tab: answers.tab }),
      ...(details && { details }),
    };
    if (mine.spam || mine.tab || mine.details) result.set(w.id, mine);
  }
  return result;
}
