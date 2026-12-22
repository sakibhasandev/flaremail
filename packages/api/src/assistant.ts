// Ask your inbox.

import type { Id, Millis } from "./common";

/** The longest question Ask your inbox takes, in characters. */
export const MAX_ASSISTANT_QUESTION = 2000;

/** What Ask your inbox did to answer, by the name of the tool the model called. */
export type AssistantTool = "search_messages" | "list_messages" | "get_message" | "get_thread" | "list_folders";

/** A message that one of Ask your inbox's steps found or read, which its answer can cite. */
export interface AssistantSource {
  id: Id;
  thread_id: Id;
  folder_id: number;
  /** The sender, as `Name <address>` or the address alone. */
  from: string | null;
  subject: string;
  /** When it was written, or else when it arrived. */
  date: Millis;
}

/** One step of an answer: a search, a folder listed, or a message or conversation read. */
export interface AssistantStep {
  tool: AssistantTool;
  /** What the model asked the tool for, such as `{"query": "plumber quote", "sort": "relevance"}`. */
  input: Record<string, unknown>;
  /** The messages the step found or read, at most 50. */
  sources: AssistantSource[];
  /** Why the step failed, when it did. */
  error?: string;
}

/** A question, or Ask your inbox's answer. */
export interface AssistantMessage {
  id: string;
  role: "user" | "assistant";
  /**
   * Plain text. An answer cites the messages it used by their IDs in square brackets, such as
   * `[msg_…]`, only ever IDs that one of its steps, or an earlier answer's in the
   * conversation, returned.
   */
  text: string;
  /** What the answer did, in order. Empty for a question. */
  steps: AssistantStep[];
  created_at: Millis;
}

/** A conversation with Ask your inbox. Each belongs to the person who started it. */
export interface AssistantConversation {
  id: string;
  /** The start of its first question. */
  title: string;
  created_at: Millis;
  updated_at: Millis;
}

export interface AssistantConversationDetail extends AssistantConversation {
  /** Oldest first. */
  messages: AssistantMessage[];
}

/** `POST …/assistant`: a question, in a new conversation or one the person already has. */
export interface AssistantRequest {
  /**
   * The conversation: an ID the client makes for a new one (8 to 64 letters, digits, `-` or
   * `_`), or one of the person's own. Its earlier questions and answers are the model's context.
   */
  conversation_id: string;
  /** The question, up to 2,000 characters. */
  text: string;
  /** An ID for the question, made by the client; one is made when it is left out. */
  message_id?: string;
}
