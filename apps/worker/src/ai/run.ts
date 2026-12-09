// Every call to Workers AI goes through runModel(). A model that fails, is
// slow, has used up the account's allocation, or answers with something that
// cannot be read never fails what called it: the caller gets null and carries
// on as if the feature were off (docs/ai-features.md, section 1). Mail text is
// never written to the logs.

import type { AppEnv } from "../env";

/**
 * The binding as these calls use it. The generated `Ai` type names only the
 * models it knew of, which leaves out Cloudflare's newer ones.
 */
interface AiBinding {
  run(model: string, input: unknown): Promise<unknown>;
}

export interface RunOptions {
  /** Stops waiting after this long. */
  timeoutMs: number;
  /** Stops waiting when this aborts. */
  signal?: AbortSignal;
}

/**
 * Runs a model and reads its answer with `read`, which returns null for an
 * answer it cannot use. Returns null, with a warning in the logs, on any
 * failure; without the binding, as under `wrangler dev --local`, quietly.
 */
export async function runModel<T>(
  env: Pick<AppEnv, "AI">,
  model: string,
  input: unknown,
  read: (output: unknown) => T | null,
  opts: RunOptions,
): Promise<T | null> {
  const ai = env.AI as unknown as AiBinding | undefined;
  if (!ai || opts.signal?.aborted) return null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  // The call itself cannot be cancelled; the caller stops waiting for it.
  const stop = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer within ${opts.timeoutMs} ms`)), opts.timeoutMs);
    onAbort = () => reject(new Error("aborted"));
    opts.signal?.addEventListener("abort", onAbort);
  });
  try {
    const output = await Promise.race([ai.run(model, input), stop]);
    const answer = read(output);
    if (answer === null) console.warn(`Workers AI: ${model} gave an answer that could not be read`);
    return answer;
  } catch (err) {
    console.warn(`Workers AI: ${model} failed: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (onAbort) opts.signal?.removeEventListener("abort", onAbort);
  }
}

export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The answers of a call to the classifier, by question ID. The binding returns
 * the model's output itself; the REST API wraps it in `result`.
 */
export function classifierAnswers(output: unknown): Record<string, unknown> | null {
  const body = isObject(output) && isObject(output.result) ? output.result : output;
  return isObject(body) && isObject(body.answers) ? body.answers : null;
}
