// Prepares a message's HTML to be shown (sanitizeBody.ts makes it safe).
//
// Sanitizing, folding the quote and marking search hits each parse the whole
// message, which for a large newsletter or a long thread takes long enough to
// freeze the page if it happens while the click that opened it is rendered. So a
// body is prepared as a query: a small one at once, as it renders; a large one
// only once the message around it is on screen, a step at a time with the page
// free to answer between steps, suspending until it is done. Prepared bodies are
// kept, so going back to a message does not prepare it again.

import { queryOptions } from "@tanstack/react-query";
import { markHtml } from "../lib/highlight";
import { sanitizeSteps, type Sanitized } from "./sanitizeBody";

/** Bodies up to this many characters are prepared as they render; it takes a few tens of milliseconds at most. */
export const PREPARE_AT_ONCE = 150 * 1024;

/** Lets the browser handle input and paint before going on. */
function yieldToPage(): Promise<void> {
  const scheduler = (globalThis as { scheduler?: { yield?: () => Promise<void> } }).scheduler;
  return scheduler?.yield ? scheduler.yield() : new Promise((resolve) => setTimeout(resolve, 0));
}

/** Resolves once the browser has painted, or soon after should it not paint, as in a hidden tab. */
export function afterPaint(): Promise<void> {
  return new Promise((resolve) => {
    const fallback = setTimeout(resolve, 100);
    requestAnimationFrame(() =>
      setTimeout(() => {
        clearTimeout(fallback);
        resolve();
      }, 0),
    );
  });
}

/** A short fingerprint of a body that has no message to name it by, such as a quote in the compose window. */
export function fingerprint(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
  return `${text.length}:${(h >>> 0).toString(36)}`;
}

interface PrepareOptions {
  /** Where remote images load through the Worker, or null while they are hidden (see `SanitizeOptions`). */
  remotePath: string | null;
  noImages: boolean;
  cidUrl: (cid: string) => string | null;
  foldQuote: boolean;
  hits: RegExp | undefined;
}

function* prepareSteps(html: string, { hits, ...opts }: PrepareOptions): Generator<void, Sanitized> {
  const out = yield* sanitizeSteps(html, opts);
  if (!hits) return out;
  yield;
  return { ...out, html: markHtml(out.html, hits) };
}

function prepareNow(html: string, opts: PrepareOptions): Sanitized {
  const steps = prepareSteps(html, opts);
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
  }
}

async function prepareLater(html: string, opts: PrepareOptions): Promise<Sanitized> {
  const steps = prepareSteps(html, opts);
  await afterPaint();
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
    await yieldToPage();
  }
}

export const preparedKey = (key: string, opts: Pick<PrepareOptions, "remotePath" | "noImages" | "foldQuote" | "hits">) =>
  ["prepared-html", key, opts.remotePath, opts.noImages, opts.foldQuote, opts.hits ? `${opts.hits.flags}:${opts.hits.source}` : null] as const;

/** A body made safe to show. `key` names the body: the same key must always mean the same HTML. */
export function preparedQuery(key: string, html: string, opts: PrepareOptions) {
  return queryOptions({
    queryKey: preparedKey(key, opts),
    queryFn: () => prepareLater(html, opts),
    initialData: html.length <= PREPARE_AT_ONCE ? () => prepareNow(html, opts) : undefined,
    staleTime: Infinity,
    gcTime: 2 * 60_000,
    retry: false,
  });
}
