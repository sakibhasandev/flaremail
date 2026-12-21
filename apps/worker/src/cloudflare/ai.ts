// AI models from Workers AI, in this account.

import { createAI, type CloudflareLanguageModelId } from "agents/models/ai-sdk";
import type { AiModels } from "@flaremail/core/platform";
import type { Bindings } from "./bindings";

/**
 * The binding as these calls use it. The generated `Ai` type names only the
 * models it knew of, which leaves out Cloudflare's newer ones.
 */
interface AiBinding {
  run(model: string, input: unknown, options?: Record<string, unknown>): Promise<unknown>;
}

/**
 * The Workers AI binding without AI Gateway. The provider sends every call through a gateway,
 * `default` unless told another, which Cloudflare creates in the account and which logs prompts
 * and answers unless told not to: a second copy of mail in the account (docs/ai-features.md,
 * section 6, question 7). Like every other model call flaremail makes, these go to Workers AI
 * directly.
 */
function withoutGateway(ai: AiBinding): Ai {
  const binding: AiBinding = {
    run(model, input, options) {
      const { gateway: _gateway, ...rest } = options ?? {};
      return ai.run(model, input, rest);
    },
  };
  return binding as unknown as Ai;
}

/** The account's models, or null without the binding, as under `wrangler dev --local`. */
export function workersAi(bindings: Bindings): AiModels | null {
  const ai = bindings.AI as unknown as AiBinding | undefined;
  if (!ai) return null;
  return {
    run: (model, input) => ai.run(model, input),
    languageModel: (model) => createAI({ binding: withoutGateway(ai) })(model as CloudflareLanguageModelId),
  };
}
