// Ask your inbox, in the web inbox (docs/ai-features.md, 4.10): what the chat shows of a question
// or answer, kept (`AssistantMessage`) or streaming (the AI SDK's `UIMessage`).
//
// An answer is plain text that the model wrote after reading mail, which strangers write. It is
// shown as text, never as HTML or Markdown: no links or images, so a message cannot get the model
// to write one that carries mail out. The only links are to the messages it cites by ID, and only
// to messages that one of its steps (or an earlier answer's) found or read.

import type { AssistantMessage, AssistantSource, AssistantTool } from "@flaremail/api";
import type { UIMessage } from "ai";

/** A stored question or answer, as the chat holds it while streaming. */
export function toUiMessage(m: AssistantMessage): UIMessage {
  return {
    id: m.id,
    role: m.role,
    parts: [
      ...m.steps.map((s, i) => ({
        type: `tool-${s.tool}` as const,
        toolCallId: `${m.id}-${i}`,
        input: s.input,
        ...(s.error
          ? { state: "output-error" as const, errorText: s.error }
          : { state: "output-available" as const, output: { sources: s.sources } }),
      })),
      ...(m.text ? [{ type: "text" as const, text: m.text }] : []),
    ],
  } as UIMessage;
}

/** One thing an answer did: a search, or a folder, message or conversation read. */
export interface StepView {
  key: string;
  tool: AssistantTool | string;
  input: Record<string, unknown>;
  sources: AssistantSource[];
  state: "running" | "done" | "failed";
  error?: string;
}

interface ToolPartLike {
  type: string;
  toolCallId: string;
  state: string;
  input?: unknown;
  output?: unknown;
  errorText?: string;
  toolName?: string;
}

function isToolPart(part: { type: string }): boolean {
  return part.type.startsWith("tool-") || part.type === "dynamic-tool";
}

function sourcesOf(output: unknown): { sources: AssistantSource[]; error?: string } {
  if (typeof output !== "object" || output === null) return { sources: [] };
  const o = output as { sources?: unknown; error?: unknown };
  const sources = Array.isArray(o.sources) ? (o.sources as AssistantSource[]).filter((s) => typeof s?.id === "string") : [];
  return { sources, ...(typeof o.error === "string" && { error: o.error }) };
}

/** A tool part as a step: running until it has an output or an error. */
function stepOf(part: ToolPartLike): StepView {
  const tool = part.type === "dynamic-tool" ? (part.toolName ?? "") : part.type.slice("tool-".length);
  const input = typeof part.input === "object" && part.input !== null ? (part.input as Record<string, unknown>) : {};
  if (part.state === "output-available") {
    const { sources, error } = sourcesOf(part.output);
    return { key: part.toolCallId, tool, input, sources, state: error ? "failed" : "done", ...(error && { error }) };
  }
  if (part.state === "output-error" || part.state === "output-denied") {
    return { key: part.toolCallId, tool, input, sources: [], state: "failed", error: part.errorText };
  }
  return { key: part.toolCallId, tool, input, sources: [], state: "running" };
}

/** An answer's steps, in order. */
export function stepsOf(message: UIMessage): StepView[] {
  return message.parts.filter(isToolPart).map((part) => stepOf(part as unknown as ToolPartLike));
}

/** What an answer says, as one text. */
export function textOf(message: UIMessage): string {
  return message.parts
    .filter((p): p is { type: "text"; text: string } => p.type === "text")
    .map((p) => p.text.trim())
    .filter(Boolean)
    .join("\n\n");
}

/** The messages a conversation's steps found or read, by ID: the ones its answers may cite. */
export function knownSources(messages: UIMessage[]): Map<string, AssistantSource> {
  const known = new Map<string, AssistantSource>();
  for (const m of messages) for (const s of stepsOf(m)) for (const src of s.sources) if (!known.has(src.id)) known.set(src.id, src);
  return known;
}

/** A piece of a line: text, or a message cited by ID. */
export type Inline = { kind: "text"; text: string } | { kind: "cite"; id: string };
/** A paragraph of lines, or a list of items. */
export type Block = { kind: "paragraph"; lines: Inline[][] } | { kind: "list"; items: Inline[][] };

const CITATION = /\[\s*((?:msg)_[A-Za-z0-9]+)\s*\]/g;
const BULLET = /^\s*(?:[-*•]|\d+[.)])\s+/;

/** A line's text and citations, with Markdown's bold and code marks taken out. */
export function parseLine(line: string): Inline[] {
  const out: Inline[] = [];
  let last = 0;
  const plain = line.replace(/\*\*([^*]+)\*\*/g, "$1").replace(/__([^_]+)__/g, "$1").replace(/`([^`]+)`/g, "$1");
  for (const m of plain.matchAll(CITATION)) {
    // The citation sits close to what it cites.
    const before = plain.slice(last, m.index).trimEnd();
    if (before) out.push({ kind: "text", text: before });
    out.push({ kind: "cite", id: m[1]! });
    last = m.index + m[0].length;
  }
  if (last < plain.length) out.push({ kind: "text", text: plain.slice(last) });
  return out;
}

/**
 * An answer in paragraphs and lists. While it streams, a citation still being written, such as
 * `[msg_ab`, is held back until it is complete.
 */
export function parseAnswer(text: string, streaming = false): Block[] {
  let body = text.replace(/\r\n/g, "\n");
  if (streaming) body = body.replace(/\[[^\]\n]{0,40}$/, "");
  const blocks: Block[] = [];
  for (const chunk of body.split(/\n{2,}/)) {
    const lines = chunk
      .split("\n")
      .map((l) => l.replace(/^#{1,6}\s+/, "").trimEnd())
      .filter((l) => l.trim());
    if (!lines.length) continue;
    const bullets = lines.filter((l) => BULLET.test(l));
    if (bullets.length && bullets.length === lines.length) {
      blocks.push({ kind: "list", items: lines.map((l) => parseLine(l.replace(BULLET, ""))) });
    } else if (bullets.length && !BULLET.test(lines[0]!)) {
      // A lead-in line, then the list.
      const first = lines.findIndex((l) => BULLET.test(l));
      blocks.push({ kind: "paragraph", lines: lines.slice(0, first).map(parseLine) });
      blocks.push({ kind: "list", items: lines.slice(first).map((l) => parseLine(l.replace(BULLET, ""))) });
    } else {
      blocks.push({ kind: "paragraph", lines: lines.map(parseLine) });
    }
  }
  return blocks;
}

type StepLabel = (step: StepView, running: boolean, subject: string | undefined) => string;

/** What each tool's step did, while it runs and once it is done. `subject` is the first message it found. */
const STEP_LABELS: Record<AssistantTool, StepLabel> = {
  search_messages: (step, running) => {
    const q = typeof step.input.query === "string" ? step.input.query.trim() : "";
    return `${running ? "Searching" : "Searched"} for “${q}”`;
  },
  list_messages: (step, running) => {
    const folder = typeof step.input.folder === "string" ? step.input.folder : "inbox";
    const name = folder === "all" ? "all mail" : folder.charAt(0).toUpperCase() + folder.slice(1);
    return `${running ? "Looking" : "Looked"} in ${name}`;
  },
  get_message: (_, running, subject) => (subject ? `Read “${subject}”` : running ? "Reading a message" : "Read a message"),
  get_thread: (_, running, subject) => (subject ? `Read the conversation “${subject}”` : running ? "Reading a conversation" : "Read a conversation"),
  list_folders: (_, running) => (running ? "Looking at your folders" : "Looked at your folders"),
};

/** What a step did, in a few words. */
export function stepLabel(step: StepView): string {
  const running = step.state === "running";
  // A tool this version does not know, such as one a newer Worker added.
  if (!Object.hasOwn(STEP_LABELS, step.tool)) return running ? "Working" : "Done";
  return STEP_LABELS[step.tool as AssistantTool](step, running, step.sources[0]?.subject?.trim());
}

/** The message of an error from the chat: the API's own, or the stream's. */
export function chatErrorMessage(error: Error | undefined): string {
  if (!error) return "";
  try {
    const parsed = JSON.parse(error.message) as { error?: { message?: unknown } };
    if (typeof parsed.error?.message === "string") return parsed.error.message;
  } catch {
    // Not the API's JSON.
  }
  if (/failed to fetch|networkerror|load failed/i.test(error.message)) return "Could not reach the server. Check your connection.";
  return error.message || "Something went wrong.";
}
