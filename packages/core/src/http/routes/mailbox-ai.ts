// A mailbox's AI settings, thread summaries and writing help. Ask your inbox is in assistant.ts.

import { Hono } from "hono";
import {
  ASSIST_ACTIONS,
  type AssistRequest,
  type AssistResult,
  type ConnectedAgent,
  type Page,
  type SearchIndexStatus,
  type SuggestedReplies,
  type ThreadSummary,
} from "@flaremail/api";
import { connectedAgents, mailboxAddresses, type MailboxRow } from "../../directory/directory";
import { aiSettings } from "../../ai/settings";
import { summarize } from "../../ai/summary";
import { assist, MAX_ASSIST_TEXT, suggestReplies } from "../../ai/writing";
import type { Reader } from "../../ai/write";
import { ApiError, badRequest, forbidden, notFound } from "../../lib/errors";
import type { AiAnswerContent, AiSourceMessage } from "../../mailbox/types";
import { readJson, requireString, type Ctx, type HonoEnv } from "../util";
import { openMailbox } from "./mailbox-request";
import { timeZoneParam } from "./messages";

export const mailboxAiRoutes = new Hono<HonoEnv>();

// Anyone who can read the mailbox sees which AI features are on. Admins change them with
// the mailbox (PATCH /v1/mailboxes/{mailbox}, in admin.ts), since the deployment pays for them.
mailboxAiRoutes.get("/mailboxes/:mailbox/ai", async (c) => {
  const { mailbox } = await openMailbox(c, "read");
  return c.json(aiSettings(mailbox.ai));
});

/** How far search by meaning has got through the mailbox's mail. */
mailboxAiRoutes.get("/mailboxes/:mailbox/ai/search-index", async (c) => {
  const { mailbox, stub } = await openMailbox(c, "read");
  if (!aiSettings(mailbox.ai).semantic_search || !mailbox.search_index) {
    return c.json({ state: "off", indexed: 0, total: 0 } satisfies SearchIndexStatus);
  }
  return c.json(await stub.searchIndexStatus());
});

// Everyone who can read the mailbox sees the AI agents an admin connected to it, since its
// mail goes to them (mcp/server.ts).
mailboxAiRoutes.get("/mailboxes/:mailbox/agents", async (c) => {
  const { mailbox } = await openMailbox(c, "read");
  return c.json({ items: await connectedAgents(c.env.db, mailbox.id), next_cursor: null } satisfies Page<ConnectedAgent>);
});

const AI_OFF = {
  summaries: "Thread summaries are off for this mailbox. An admin can turn them on in Admin → Mailboxes.",
  writing_help: "Writing help is off for this mailbox. An admin can turn it on in Admin → Mailboxes.",
} as const;

/** Opens the mailbox for an AI feature, which must be on for it. */
async function openAi(c: Ctx, feature: keyof typeof AI_OFF) {
  const opened = await openMailbox(c, "read");
  if (!aiSettings(opened.mailbox.ai)[feature]) throw forbidden(AI_OFF[feature]);
  return opened;
}

/** Who "you" is when the model reads the mailbox's mail, with dates in the `tz` the request names. */
export async function readerOf(c: Ctx, mailbox: MailboxRow): Promise<Reader> {
  const addresses = (await mailboxAddresses(c.env.db, [mailbox.id])).get(mailbox.id) ?? [];
  return { name: mailbox.display_name, addresses: addresses.map((a) => a.toLowerCase()), timeZone: timeZoneParam(c.req.query("tz")) };
}

const aiUnavailable = () => new ApiError(503, "ai_unavailable", "Workers AI did not answer. Try again in a moment.");

/**
 * Answers a mailbox may ask of the writing model in a day: summaries, suggested replies, help
 * with writing and questions to Ask your inbox, counted together. Far more than people reading
 * their mail ask for, and an end to what a script with a reader's sign-in can spend.
 */
export const AI_ANSWERS_PER_DAY = 1000;

/**
 * Counts an answer about to be asked of the writing model, or refuses it once the mailbox has
 * had the day's. Call just before the model runs: an answer that was kept costs nothing.
 */
export async function countAiAnswer(stub: { countAiRun(limit: number): boolean | Promise<boolean> }): Promise<void> {
  if (await stub.countAiRun(AI_ANSWERS_PER_DAY)) return;
  throw new ApiError(
    429,
    "rate_limited",
    `This mailbox has asked for ${AI_ANSWERS_PER_DAY.toLocaleString("en-US")} AI answers today, the most in a day. It can ask again after midnight UTC.`,
  );
}

/** The most messages of a conversation a summary reads: the newest. */
const SUMMARY_MESSAGES = 30;

/** Earlier messages of the conversation the model reads before the one to reply to. */
const REPLY_CONTEXT = 2;

const covers = (sources: Pick<AiSourceMessage, "seq">[]) => sources.map((m) => m.seq).join(",");

function storedSummary(threadId: string, kept: { content: AiAnswerContent; created_at: number }): ThreadSummary {
  const content = "bullets" in kept.content ? kept.content : { bullets: [], message_ids: [] };
  return { thread_id: threadId, bullets: content.bullets, message_ids: content.message_ids, created_at: kept.created_at };
}

/** The conversation's summary, if one was made since it last changed. */
mailboxAiRoutes.get("/mailboxes/:mailbox/threads/:thread/summary", async (c) => {
  const { stub } = await openAi(c, "summaries");
  const threadId = requireString(c.req.param("thread"), "thread", 64);
  const now = await stub.aiThreadCovers(threadId, SUMMARY_MESSAGES);
  if (!now) throw notFound("Conversation");
  const kept = await stub.aiAnswer("summary", threadId, now);
  if (!kept) throw notFound("Summary");
  return c.json(storedSummary(threadId, kept));
});

/** Summarizes the conversation, or returns the summary made since it last changed. */
mailboxAiRoutes.post("/mailboxes/:mailbox/threads/:thread/summary", async (c) => {
  const { mailbox, stub } = await openAi(c, "summaries");
  const threadId = requireString(c.req.param("thread"), "thread", 64);
  const sources = await stub.aiThread(threadId, SUMMARY_MESSAGES);
  if (!sources.length) throw notFound("Conversation");
  const kept = await stub.aiAnswer("summary", threadId, covers(sources));
  if (kept) return c.json(storedSummary(threadId, kept));
  await countAiAnswer(stub);
  const made = await summarize(c.env, sources, await readerOf(c, mailbox), c.req.raw.signal);
  if (!made) throw aiUnavailable();
  const createdAt = await stub.saveAiAnswer("summary", threadId, covers(sources), made);
  return c.json({ thread_id: threadId, ...made, created_at: createdAt } satisfies ThreadSummary);
});

/** Short replies to a message, made once and kept with it. */
mailboxAiRoutes.post("/mailboxes/:mailbox/messages/:id/replies", async (c) => {
  const { mailbox, stub } = await openAi(c, "writing_help");
  const id = c.req.param("id")!;
  const sources = await stub.aiMessage(id, REPLY_CONTEXT);
  const message = sources.at(-1);
  if (!message) throw notFound("Message");
  const kept = await stub.aiAnswer("replies", id, String(message.seq));
  if (kept && "replies" in kept.content) return c.json({ replies: kept.content.replies } satisfies SuggestedReplies);
  await countAiAnswer(stub);
  const replies = await suggestReplies(c.env, sources, await readerOf(c, mailbox), c.req.raw.signal);
  if (!replies) throw aiUnavailable();
  await stub.saveAiAnswer("replies", id, String(message.seq), { replies });
  return c.json({ replies } satisfies SuggestedReplies);
});

/** Drafts or rewrites what someone is writing. Nothing is sent or saved. */
mailboxAiRoutes.post("/mailboxes/:mailbox/assist", async (c) => {
  const body = await readJson<AssistRequest>(c);
  const { mailbox, stub } = await openAi(c, "writing_help");
  if (!ASSIST_ACTIONS.includes(body.action)) throw badRequest(`action must be one of ${ASSIST_ACTIONS.join(", ")}.`);
  if (typeof body.text !== "string" || !body.text.trim()) throw badRequest("text is required.");
  if (body.text.length > MAX_ASSIST_TEXT) throw badRequest(`text can be at most ${MAX_ASSIST_TEXT.toLocaleString("en-US")} characters.`);
  let answering: AiSourceMessage[] = [];
  if (body.reply_to !== undefined) {
    answering = await stub.aiMessage(requireString(body.reply_to, "reply_to", 64), 0);
    if (!answering.length) throw notFound("Message");
  }
  await countAiAnswer(stub);
  const text = await assist(c.env, { action: body.action, text: body.text, answering }, await readerOf(c, mailbox), c.req.raw.signal);
  if (!text) throw aiUnavailable();
  return c.json({ text } satisfies AssistResult);
});
