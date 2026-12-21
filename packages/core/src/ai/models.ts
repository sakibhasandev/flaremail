// Every Workers AI model flaremail uses, named once, so that one Cloudflare
// removes from its catalog can be replaced here (docs/ai-features.md, 3.1).

/**
 * Answers yes/no and pick-one questions about a piece of content with a
 * probability for each answer, instead of text, so it has no output tokens
 * to pay for. One call can ask up to 64 questions.
 */
export const CLASSIFIER = {
  name: "@cf/cloudflare/clef-flash",
  /** The model's input names it again, as `model`. */
  selector: "clef-flash",
} as const;

/**
 * Pulls typed values out of text: each field asked for comes back with a
 * confidence, and text answers with where in the text they were found. Used
 * for key details (docs/ai-features.md, 4.4). Its own normalizing of printed
 * numbers failed on "1.234,49 €" on 2026-12-12, so amounts are asked for as
 * text and read here.
 */
export const EXTRACTOR = {
  name: "@cf/cloudflare/clairic-flash",
  /** The model's input names it again, as `model`. */
  selector: "clairic-flash",
} as const;

/**
 * Turns text into a vector of 1,024 numbers, for comparing messages by
 * meaning. Vectors from different models cannot be compared, so each stored
 * vector names the model that made it.
 */
export const EMBEDDER = {
  name: "@cf/baai/bge-m3",
  dimensions: 1024,
} as const;

/**
 * Turns a message, or a search, into 512 numbers that stand for its meaning, for search by
 * meaning (docs/ai-features.md, 4.9). It takes an instruction before the text: a message is
 * written as `title: <subject> | text: <the rest>`, a search as `task: search result | query:
 * <words>`. On 2026-12-15 it ranked mail for twelve searches that share no words with it as well
 * as `bge-m3` did, with a wider gap between the right message and the next, at 7 times less per
 * token. 512 of its 768 numbers (Matryoshka truncation) ranked the same, and halve what
 * Vectorize stores and bills against 1,024. An index's dimensions are fixed when it is made.
 */
export const SEARCH_EMBEDDER = {
  name: "@cf/google/embeddinggemma-2",
  dimensions: 512,
} as const;

/**
 * Writes text for people to read: summaries, suggested replies, drafts. Asked
 * with reasoning off. On 2026-12-11 it summarized a three-message thread and
 * suggested replies right in about two seconds, and unlike `glm-4.7-flash` it
 * did not obey an instruction planted in an email (docs/ai-features.md, 2).
 */
export const WRITER = {
  name: "@cf/google/gemma-4-26b-a4b-it",
} as const;

/**
 * Answers questions about a mailbox in Ask your inbox (docs/ai-features.md, 4.10), calling tools
 * to search and read its mail. Reasoning off, which the provider sends as
 * `chat_template_kwargs.enable_thinking: false`.
 */
export const ASSISTANT = {
  name: "@cf/google/gemma-4-26b-a4b-it",
  options: { reasoningEffort: null },
} as const;
