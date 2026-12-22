// A mailbox's AI features and their answers (docs/ai-features.md).

import type { Id, Millis } from "./common";
import type { DetailsFeedback, KeyDetails } from "./details";
import { CATEGORIES, type Category } from "./folders";

/**
 * A mailbox's AI features, each off until an admin turns it on. They run on
 * Workers AI in the deployment's own Cloudflare account, which pays for them;
 * a mailbox with none on is never sent to a model.
 */
export interface MailboxAiSettings {
  /**
   * Checks arriving mail from senders the mailbox does not know for spam,
   * phishing and scams, and moves what is clearly junk to Junk. While it is on, mail
   * that people move into or out of Junk is kept as examples for it to learn from.
   */
  spam_filter: boolean;
  /**
   * Sorts arriving mail that the header rules leave in Primary, from senders the
   * mailbox does not know, into an inbox tab when the model is sure of one.
   */
  smart_tabs: boolean;
  /**
   * Finds one-time codes, parcel tracking numbers and the amount paid or owed in arriving
   * mail, for a copy button and a card above the message. Codes and tracking numbers come
   * from patterns first; Workers AI reads only mail from senders the mailbox does not know
   * that looks like it has one the patterns missed, or an amount.
   */
  key_details: boolean;
  /**
   * Summarizes a conversation in a few bullets when someone asks, with
   * `POST /v1/mailboxes/{mailbox}/threads/{thread}/summary`. Nothing is sent to a
   * model until then.
   */
  summaries: boolean;
  /**
   * Suggests short replies to a message, and drafts or rewrites what someone is
   * writing, when they ask. Nothing it writes is sent or saved without them.
   */
  writing_help: boolean;
  /**
   * Finds mail by what it is about as well as by its words, when a search asks for the most
   * relevant results (`sort=relevance`). Workers AI turns each message's sender, subject and
   * start of its text into numbers that stand for its meaning, kept in a Vectorize index of the
   * mailbox's own in the deployment's account. Turning it on needs Vectorize: Edit on
   * flaremail's API token; turning it off deletes the index.
   */
  semantic_search: boolean;
  /**
   * Ask your inbox: a chat in the web inbox that answers questions about the mailbox's mail,
   * such as "when is the plumber coming?", and links to the messages it used. Workers AI searches
   * and reads the mail it needs (with search by meaning too, when that is on), and can neither
   * change nor send mail. Each person's conversations are kept with the mailbox for 30 days.
   */
  assistant: boolean;
}

/** `GET …/ai/search-index`: how far search by meaning has got through the mailbox's mail. */
export interface SearchIndexStatus {
  /** `off`: search by meaning is off. `indexing`: some mail is not in the index yet. `ready`: all of it is. */
  state: "off" | "indexing" | "ready";
  /** Messages in the index, Drafts left out. */
  indexed: number;
  /** Messages that search by meaning covers: all but drafts. */
  total: number;
}

/** Turns features on or off; those left out keep their setting. */
export type UpdateMailboxAiRequest = Partial<MailboxAiSettings>;

/** The spam filter's answers. `legitimate` covers marketing the person signed up for. */
export type SpamVerdict = "legitimate" | "spam" | "phishing" | "scam";
export const SPAM_VERDICTS: readonly SpamVerdict[] = ["legitimate", "spam", "phishing", "scam"];

export interface SpamFilterResult {
  /** The most likely answer. */
  verdict: SpamVerdict;
  /** The probability of each answer; together they make 1. */
  probabilities: Record<SpamVerdict, number>;
  /**
   * What the filter did. `junk`: `legitimate` was below 0.2, and the message went to Junk with
   * `$Junk` (and `$Phishing` when phishing was the most likely answer). `warning`: `legitimate`
   * was from 0.2 to 0.5, and the message stayed in the Inbox with a warning. `none`: left alone.
   */
  action: "junk" | "warning" | "none";
}

/** The tabs smart tabs choose from: Primary, or a category. */
export type TabVerdict = "primary" | Category;
export const TAB_VERDICTS: readonly TabVerdict[] = ["primary", ...CATEGORIES];

export interface SmartTabsResult {
  /** The most likely tab. */
  verdict: TabVerdict;
  /** The probability of each tab; together they make 1. */
  probabilities: Record<TabVerdict, number>;
  /**
   * Whether the message was put in `verdict`'s tab: only when it is a category with a
   * probability of 0.8 or more. Otherwise the message stayed in Primary.
   */
  applied: boolean;
}

/**
 * `POST …/threads/{thread}/summary`: a conversation in a few bullets, made by Workers AI from the
 * text of its messages outside Junk, Trash and Drafts. Kept until the conversation changes, so
 * asking again returns the same summary without calling the model.
 */
export interface ThreadSummary {
  thread_id: string;
  /** Two to four sentences: what the conversation is about, what was decided, and what is left to do and by when. Plain text. */
  bullets: string[];
  /** The messages it covers, oldest first. */
  message_ids: Id[];
  created_at: Millis;
}

/** `POST …/messages/{id}/replies`: short replies to a message, for someone to start a reply with. */
export interface SuggestedReplies {
  /** Up to three, each a sentence or two of plain text. Empty when the message does not call for a reply. */
  replies: string[];
}

/** What `POST /v1/mailboxes/{mailbox}/assist` does with the text. */
export type AssistAction = "draft" | "shorter" | "formal" | "friendly" | "proofread";
export const ASSIST_ACTIONS: readonly AssistAction[] = ["draft", "shorter", "formal", "friendly", "proofread"];

export interface AssistRequest {
  /**
   * `draft` turns notes into a whole message; `shorter`, `formal` and `friendly` rewrite it;
   * `proofread` fixes spelling, grammar and punctuation and changes nothing else.
   */
  action: AssistAction;
  /** What the person wrote, as plain text. Up to 20,000 characters. */
  text: string;
  /** The message being answered, which the model reads for context. */
  reply_to?: Id;
}

export interface AssistResult {
  /** The new text, plain. Nothing is sent or saved. */
  text: string;
}

/** What a mailbox's AI features worked out about a message when it arrived. Only the features that ran are present. */
export interface MessageAi {
  spam?: SpamFilterResult;
  tab?: SmartTabsResult;
  /** Present only when key details found something, and not after the reader said it was wrong. */
  details?: KeyDetails;
  details_feedback?: DetailsFeedback;
}
