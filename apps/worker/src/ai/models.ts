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
