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
 * Turns text into a vector of 1,024 numbers, for comparing messages by
 * meaning. Vectors from different models cannot be compared, so each stored
 * vector names the model that made it.
 */
export const EMBEDDER = {
  name: "@cf/baai/bge-m3",
  dimensions: 1024,
} as const;
