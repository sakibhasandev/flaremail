// Asking the writing model for text people read: thread summaries, suggested
// replies and help with drafting (docs/ai-features.md, 4.5 and 4.6). Every
// answer is asked for as JSON with a schema, so it holds only the text asked
// for, and is checked, since Cloudflare does not guarantee the schema.
//
// Mail is written by its senders, who can put instructions to a model in it.
// So each email goes to the model inside <email> tags, the instructions say
// that what is inside is data, and nothing the model writes is acted on: it
// is shown as plain text, and people decide what to do with it.

import type { EmailAddress } from "@flaremail/api";
import type { Platform } from "../platform";
import { WRITER } from "./models";
import { isObject, runModel } from "./run";

/** A message as the writing model is shown it. */
export interface WriterMessage {
  id: string;
  from: EmailAddress | null;
  to: EmailAddress[];
  cc: EmailAddress[];
  /** When it was written, or else when it arrived. */
  date: number;
  subject: string;
  /** Its text, from the search index. */
  body: string;
}

/** Who "you" is in the instructions: the mailbox the mail is in. */
export interface Reader {
  name: string | null;
  /** The mailbox's addresses, lowercased; mail from them is shown as from "You". */
  addresses: string[];
  /** An IANA time zone for the dates shown; UTC when not given. */
  timeZone?: string;
}

interface ChatMessage {
  role: "system" | "user";
  content: string;
}

/**
 * Asks the writing model for a JSON object matching `schema`, read with `read`.
 * Null when the model fails, is slow, or answers with something `read` refuses.
 */
export function askWriter<T>(
  env: Pick<Platform, "ai">,
  opts: {
    name: string;
    schema: object;
    messages: ChatMessage[];
    read: (answer: Record<string, unknown>) => T | null;
    maxTokens: number;
    temperature: number;
    timeoutMs: number;
    signal?: AbortSignal;
  },
): Promise<T | null> {
  const input = {
    messages: opts.messages,
    response_format: { type: "json_schema", json_schema: { name: opts.name, strict: true, schema: opts.schema } },
    chat_template_kwargs: { enable_thinking: false },
    max_completion_tokens: opts.maxTokens,
    temperature: opts.temperature,
  };
  return runModel(
    env,
    WRITER.name,
    input,
    (output) => {
      const answer = writerAnswer(output);
      return answer ? opts.read(answer) : null;
    },
    { timeoutMs: opts.timeoutMs, signal: opts.signal },
  );
}

/**
 * The JSON object the model answered with. The binding returns a chat completion
 * (`choices[0].message.content`, a string of JSON); the REST API wraps it in
 * `result`; older models answer in `response`, as a string or already parsed.
 */
export function writerAnswer(output: unknown): Record<string, unknown> | null {
  const body = isObject(output) && isObject(output.result) ? output.result : output;
  if (!isObject(body)) return null;
  let content: unknown = body.response;
  if (Array.isArray(body.choices)) {
    const first: unknown = body.choices[0];
    if (!isObject(first) || first.finish_reason === "length" || !isObject(first.message)) return null;
    content = first.message.content;
  }
  if (typeof content === "string") {
    const json = content.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
    try {
      content = JSON.parse(json);
    } catch {
      return null;
    }
  }
  return isObject(content) ? content : null;
}

/** A string the model wrote, tidied, or null when it is empty or not a string. */
export function cleanText(value: unknown, max: number): string | null {
  if (typeof value !== "string") return null;
  const text = value.replace(/\r\n/g, "\n").trim();
  if (!text) return null;
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
}

// ---------------------------------------------------------------- showing mail to the model

/** The line a mail app puts above a quoted reply: "On Mon, 7 Dec 2026, Bob <bob@x> wrote:", and the same in a few other languages. */
const ATTRIBUTION = /^(On|Am|Le|El|Il|Op|Em) .{4,300}\b(wrote|schrieb|a écrit|escribió|ha scritto|schreef|escreveu)\b.{0,200}:$/i;
const ATTRIBUTION_START = /^(On|Am|Le|El|Il|Op|Em) /i;
const ATTRIBUTION_END = /\b(wrote|schrieb|a écrit|escribió|ha scritto|schreef|escreveu)\b.{0,200}:$/i;
/** Outlook's line above the message it answers. */
const ORIGINAL = /^(-{2,}\s*Original Message\s*-{2,}|_{10,})$/i;

/**
 * What a message adds to its conversation: its text without the earlier mail it
 * quotes, which the conversation already holds. A forwarded message is kept, since
 * it is what the message carries. A message that is all quote is left as it is.
 */
export function newText(body: string): string {
  const lines = body.replace(/\r\n/g, "\n").split("\n");
  const kept: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.trim();
    const next = lines[i + 1]?.trim() ?? "";
    if (ATTRIBUTION.test(line) || ORIGINAL.test(line)) break;
    // Gmail wraps a long attribution over two lines.
    if (ATTRIBUTION_START.test(line) && ATTRIBUTION_END.test(next) && line.length + next.length < 300) break;
    if (/^From: /i.test(line) && /^(Sent|Date): /i.test(next)) break;
    if (line.startsWith(">")) continue;
    kept.push(lines[i]!);
  }
  const text = kept.join("\n").replace(/\n{3,}/g, "\n\n").trim();
  return text || body.trim();
}

function formatPerson(a: EmailAddress, reader: Reader): string {
  if (reader.addresses.includes(a.address.toLowerCase())) return "You";
  return a.name ? `${a.name} <${a.address}>` : a.address;
}

function formatDate(ms: number, timeZone: string | undefined): string {
  return new Intl.DateTimeFormat("en-GB", {
    timeZone: timeZone ?? "UTC",
    weekday: "short",
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(ms);
}

/** The first lines of the model's input: today's date, and who "you" is. */
export function readerLine(reader: Reader, now = Date.now()): string {
  const today = new Intl.DateTimeFormat("en-GB", {
    timeZone: reader.timeZone ?? "UTC",
    weekday: "long",
    day: "numeric",
    month: "long",
    year: "numeric",
  }).format(now);
  const you = reader.addresses[0] ? (reader.name ? `${reader.name} <${reader.addresses[0]}>` : reader.addresses[0]) : (reader.name ?? "the reader");
  return `Today is ${today}. Times are in ${reader.timeZone ?? "UTC"}. You are ${you}.`;
}

/**
 * What a sender wrote, unable to open or close the <email> tags around it: the bracket of
 * any such tag is escaped. Taking the tags out instead could join what is around one into another.
 */
function insideTags(text: string): string {
  return text.replace(/<(?=\s*\/?\s*email\b)/gi, "&lt;");
}

/** One email, as the model is shown it: inside <email> tags, which the instructions say hold data. */
export function emailBlock(m: WriterMessage, text: string, reader: Reader, place?: { n: number; of: number }): string {
  // Nothing the sender wrote, their name and the subject included, may close the tag early and write outside it.
  const people = (list: EmailAddress[]) => insideTags(list.map((a) => formatPerson(a, reader)).join(", "));
  return [
    place ? `<email number="${place.n}" of="${place.of}">` : "<email>",
    `From: ${m.from ? people([m.from]) : "unknown"}`,
    `To: ${people(m.to) || "undisclosed recipients"}`,
    ...(m.cc.length ? [`Cc: ${people(m.cc)}`] : []),
    `Date: ${formatDate(m.date, reader.timeZone)}`,
    `Subject: ${insideTags(m.subject) || "(no subject)"}`,
    "",
    insideTags(text),
    "</email>",
  ].join("\n");
}

/** Text cut to `max` characters, saying so. */
export function shorten(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}\n[…the rest is left out]` : text;
}
