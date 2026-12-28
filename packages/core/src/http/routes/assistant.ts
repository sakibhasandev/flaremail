// Ask your inbox (docs/ai-features.md, 4.10): questions about a mailbox's mail, answered by
// Workers AI from the mail it searches and reads (ai/assistant.ts). For people signed in to the
// web inbox only, since each person's conversations are their own; API keys and agents read mail
// themselves, through the API and the MCP server.

import { Hono } from "hono";
import type { AssistantConversation, AssistantConversationDetail, AssistantMessage, AssistantRequest, Page } from "@flaremail/api";
import { MAX_ASSISTANT_QUESTION } from "@flaremail/api";
import { answer, ASSISTANT_TEXT_LIMITS, HISTORY_MESSAGES } from "../../ai/assistant";
import { aiSettings } from "../../ai/settings";
import { requireMailbox, requireUser } from "../../auth/context";
import { randomId } from "../../lib/crypto";
import { badRequest, forbidden, notConfigured, notFound } from "../../lib/errors";
import { inProcessContext } from "../../mcp/tools";
import { readJson, type Ctx, type HonoEnv } from "../util";
import { countAiAnswer, readerOf } from "./mailbox-ai";

export const assistantRoutes = new Hono<HonoEnv>();

/** A conversation's ID, which the client makes for a new one. */
const CONVERSATION_ID = /^[A-Za-z0-9_-]{8,64}$/;

/** The person asking and their mailbox, which must have Ask your inbox on. */
async function open(c: Ctx) {
  const auth = c.get("auth");
  const user = requireUser(auth);
  const mailboxId = c.req.param("mailbox")!;
  const mailbox = await requireMailbox(c.env, auth, mailboxId, "read");
  if (!aiSettings(mailbox.ai).assistant) throw forbidden("Ask your inbox is off for this mailbox. An admin can turn it on in Admin → Mailboxes.");
  return { user, mailbox, stub: c.env.mailboxes.get(mailboxId) };
}

function conversationId(value: unknown): string {
  if (typeof value !== "string" || !CONVERSATION_ID.test(value)) {
    throw badRequest("conversation_id must be 8 to 64 letters, digits, - or _.");
  }
  return value;
}

/** Asks a question, and streams the answer as the AI SDK's UI message stream. */
assistantRoutes.post("/mailboxes/:mailbox/assistant", async (c) => {
  const body = await readJson<AssistantRequest>(c);
  const { user, mailbox, stub } = await open(c);
  const id = conversationId(body.conversation_id);
  if (typeof body.text !== "string" || !body.text.trim()) throw badRequest("text is required.");
  if (body.text.length > MAX_ASSISTANT_QUESTION) throw badRequest(`text can be at most ${MAX_ASSISTANT_QUESTION.toLocaleString("en-US")} characters.`);
  if (body.message_id !== undefined && (typeof body.message_id !== "string" || !CONVERSATION_ID.test(body.message_id))) {
    throw badRequest("message_id must be 8 to 64 letters, digits, - or _.");
  }
  const { ai } = c.env;
  if (!ai) throw notConfigured("This deployment has no AI models to answer with.");
  const question: AssistantMessage = {
    id: body.message_id ?? randomId("q"),
    role: "user",
    text: body.text.trim(),
    steps: [],
    created_at: Date.now(),
  };
  // A question counts once, however many steps its answer takes, and before it is kept.
  await countAiAnswer(stub);
  const history = await stub.assistantAsk(user.id, id, question, HISTORY_MESSAGES);
  const reader = await readerOf(c, mailbox);
  // The tools read mail as the person asking, with the credential they asked with.
  const tools = inProcessContext({
    mailboxId: mailbox.id,
    origin: new URL(c.req.url).origin,
    keyId: `assistant:${user.id}`,
    addresses: reader.addresses,
    credential: c.env.signIn.credential(c.req.raw),
    call: c.get("call"),
    limits: ASSISTANT_TEXT_LIMITS,
  });
  const settings = aiSettings(mailbox.ai);
  return answer(ai, {
    reader,
    tools,
    meaning: settings.semantic_search && Boolean(mailbox.search_index),
    history,
    question: question.text,
    answerId: randomId("a"),
    signal: c.req.raw.signal,
    save: (made) => stub.assistantAnswer(user.id, id, made),
    waitUntil: (promise) => c.executionCtx.waitUntil(promise),
  });
});

/** The person's conversations in the mailbox, the most recent first. */
assistantRoutes.get("/mailboxes/:mailbox/assistant/conversations", async (c) => {
  const { user, stub } = await open(c);
  return c.json({ items: await stub.assistantConversations(user.id), next_cursor: null } satisfies Page<AssistantConversation>);
});

assistantRoutes.get("/mailboxes/:mailbox/assistant/conversations/:id", async (c) => {
  const { user, stub } = await open(c);
  const conversation = await stub.assistantConversation(user.id, conversationId(c.req.param("id")));
  if (!conversation) throw notFound("Conversation");
  return c.json(conversation satisfies AssistantConversationDetail);
});

assistantRoutes.delete("/mailboxes/:mailbox/assistant/conversations/:id", async (c) => {
  const { user, stub } = await open(c);
  if (!(await stub.deleteAssistantConversation(user.id, conversationId(c.req.param("id"))))) throw notFound("Conversation");
  return c.body(null, 204);
});

/** Deletes all of the person's conversations in the mailbox. */
assistantRoutes.delete("/mailboxes/:mailbox/assistant/conversations", async (c) => {
  const { user, stub } = await open(c);
  await stub.clearAssistant([user.id]);
  return c.body(null, 204);
});
