// Ask your inbox's conversations, each its person's own.

import { and, count, desc, eq, inArray, lt, sql, type SQL } from "drizzle-orm";
import type { AssistantConversation, AssistantConversationDetail, AssistantMessage } from "@flaremail/api";
import { conflict } from "../lib/errors";
import { assistantConversations, assistantMessages } from "./schema";
import { DAY, type MailboxStore } from "./store";

/** Ask your inbox's conversations are kept this long after they were last added to. */
const ASSISTANT_TTL = 30 * DAY;
/** Conversations kept for each person; starting another deletes their oldest. */
const ASSISTANT_CONVERSATIONS_KEPT = 50;
/** Questions and answers in one conversation, after which it takes no more. */
const ASSISTANT_CONVERSATION_MESSAGES = 100;
/** Characters of the first question that name a conversation. */
const ASSISTANT_TITLE = 80;

/** The conversations, by person. */
export class AssistantHistory {
  private readonly db: MailboxStore["db"];

  constructor(private readonly store: MailboxStore) {
    this.db = store.db;
  }

  /** A person's conversations with Ask your inbox, the most recent first. */
  conversations(userId: string): AssistantConversation[] {
    return this.db
      .select({
        id: assistantConversations.id,
        title: assistantConversations.title,
        created_at: assistantConversations.created_at,
        updated_at: assistantConversations.updated_at,
      })
      .from(assistantConversations)
      .where(eq(assistantConversations.user_id, userId))
      .orderBy(desc(assistantConversations.updated_at))
      .all();
  }

  /** One of a person's conversations, with its questions and answers, or null. */
  conversation(userId: string, id: string): AssistantConversationDetail | null {
    const conversation = this.db
      .select({
        id: assistantConversations.id,
        title: assistantConversations.title,
        created_at: assistantConversations.created_at,
        updated_at: assistantConversations.updated_at,
      })
      .from(assistantConversations)
      .where(and(eq(assistantConversations.user_id, userId), eq(assistantConversations.id, id)))
      .get();
    return conversation ? { ...conversation, messages: this.messages(userId, id) } : null;
  }

  private messages(userId: string, conversationId: string, newest?: number): AssistantMessage[] {
    const query = this.db
      .select({
        id: assistantMessages.id,
        role: assistantMessages.role,
        text: assistantMessages.text,
        steps: assistantMessages.steps,
        created_at: assistantMessages.created_at,
      })
      .from(assistantMessages)
      .where(and(eq(assistantMessages.user_id, userId), eq(assistantMessages.conversation_id, conversationId)))
      .orderBy(desc(assistantMessages.seq));
    const rows = newest === undefined ? query.all() : query.limit(newest).all();
    return rows.reverse();
  }

  /**
   * Adds a person's question to their conversation, starting the conversation if it is new, and
   * returns the newest `history` questions and answers that came before it, oldest first, for the
   * model. A person keeps their newest conversations only; a conversation takes a set number of
   * questions and answers, then refuses more.
   */
  ask(userId: string, conversationId: string, question: AssistantMessage, history: number): AssistantMessage[] {
    return this.store.transaction(() => {
      const exists = this.has(userId, conversationId);
      if (exists) {
        const n: number = this.db
          .select({ n: count() })
          .from(assistantMessages)
          .where(and(eq(assistantMessages.user_id, userId), eq(assistantMessages.conversation_id, conversationId)))
          .get()!.n;
        if (n >= ASSISTANT_CONVERSATION_MESSAGES) throw conflict("This conversation is full. Start a new one to ask more.");
      } else {
        const title = question.text.replace(/\s+/g, " ").trim();
        this.db
          .insert(assistantConversations)
          .values({
            user_id: userId,
            id: conversationId,
            title: title.length > ASSISTANT_TITLE ? `${title.slice(0, ASSISTANT_TITLE - 1).trimEnd()}…` : title,
            created_at: question.created_at,
            updated_at: question.created_at,
          })
          .run();
        const oldest = this.db
          .select({ id: assistantConversations.id })
          .from(assistantConversations)
          .where(eq(assistantConversations.user_id, userId))
          .orderBy(desc(assistantConversations.updated_at), desc(assistantConversations.created_at))
          .all()
          .slice(ASSISTANT_CONVERSATIONS_KEPT);
        if (oldest.length) {
          this.deleteWhere(
            and(eq(assistantConversations.user_id, userId), inArray(assistantConversations.id, oldest.map((r) => r.id)))!,
          );
        }
      }
      // The same question again, as after an answer that failed, is not kept twice.
      const newest = exists ? this.messages(userId, conversationId, 1)[0] : undefined;
      if (newest?.role === "user" && newest.id === question.id) return this.messages(userId, conversationId, history + 1).slice(0, -1);
      const before = this.messages(userId, conversationId, history);
      this.addMessage(userId, conversationId, question);
      return before;
    });
  }

  /** Adds an answer to a person's conversation, unless they deleted the conversation meanwhile. */
  answer(userId: string, conversationId: string, answer: AssistantMessage): void {
    this.store.transaction(() => {
      if (this.has(userId, conversationId)) this.addMessage(userId, conversationId, answer);
    });
  }

  private has(userId: string, conversationId: string): boolean {
    return Boolean(
      this.db
        .select({ one: sql`1` })
        .from(assistantConversations)
        .where(and(eq(assistantConversations.user_id, userId), eq(assistantConversations.id, conversationId)))
        .get(),
    );
  }

  private addMessage(userId: string, conversationId: string, m: AssistantMessage): void {
    this.db
      .insert(assistantMessages)
      .values({ user_id: userId, conversation_id: conversationId, id: m.id, role: m.role, text: m.text, steps: m.steps, created_at: m.created_at })
      .run();
    this.db
      .update(assistantConversations)
      .set({ updated_at: m.created_at })
      .where(and(eq(assistantConversations.user_id, userId), eq(assistantConversations.id, conversationId)))
      .run();
  }

  /** Deletes one of a person's conversations. False when they have no such conversation. */
  delete(userId: string, id: string): boolean {
    return this.store.transaction(() =>
      this.deleteWhere(and(eq(assistantConversations.user_id, userId), eq(assistantConversations.id, id))!) > 0,
    );
  }

  /**
   * Deletes the conversations of these people, when they clear them or lose access to the
   * mailbox, or everyone's, when an admin turns the feature off.
   */
  clear(userIds?: string[]): void {
    this.store.transaction(() => {
      if (userIds === undefined) {
        this.db.delete(assistantMessages).run();
        this.db.delete(assistantConversations).run();
      } else if (userIds.length) {
        this.deleteWhere(inArray(assistantConversations.user_id, userIds));
      }
    });
  }

  /** Deletes the conversations that `where` picks, with their messages. Returns how many. */
  private deleteWhere(where: SQL): number {
    const doomed = this.db
      .select({ user_id: assistantConversations.user_id, id: assistantConversations.id })
      .from(assistantConversations)
      .where(where)
      .all();
    for (const c of doomed) {
      this.db
        .delete(assistantMessages)
        .where(and(eq(assistantMessages.user_id, c.user_id), eq(assistantMessages.conversation_id, c.id)))
        .run();
    }
    if (doomed.length) this.db.delete(assistantConversations).where(where).run();
    return doomed.length;
  }

  /** Deletes conversations not added to for `ASSISTANT_TTL`. Call inside a transaction. */
  prune(now: number): void {
    this.deleteWhere(lt(assistantConversations.updated_at, now - ASSISTANT_TTL));
  }
}
