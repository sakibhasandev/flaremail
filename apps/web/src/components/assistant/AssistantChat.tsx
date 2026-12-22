// Ask your inbox's chat, in its side panel (AssistantPanel.tsx), loaded the first time the panel
// opens. A question goes to the Worker, which streams back what the answer does (searches and
// messages read) and then the answer, in the AI SDK's UI message stream, which `useChat` follows.
//
// Answers are shown as plain text, never as HTML or Markdown (lib/assistant.ts): the only links
// in them are to the messages they cite, and only to messages the conversation found or read.

import { Suspense, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Chat, useChat } from "@ai-sdk/react";
import { DefaultChatTransport, type UIMessage } from "ai";
import { useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import type { AssistantConversationDetail, AssistantRequest } from "@flaremail/api";
import { History, PenSquare, Sparkles } from "../icons";
import { SidePanelHeader } from "../SidePanel";
import { ErrorBox, IconButton, Loading, PlainButton } from "../ui";
import { sessionEnded, withQuery } from "../../lib/api";
import { chatErrorMessage, knownSources, textOf, toUiMessage } from "../../lib/assistant";
import { foldersQuery, keys, mbPath } from "../../lib/queries";
import { Answer, Working } from "./Answer";
import { Composer } from "./Composer";
import { Conversations } from "./Conversations";

/** Questions to start with, when a conversation is empty. */
const SUGGESTIONS = ["What bills do I have to pay soon?", "When is my next trip?", "Who wrote to me today?"];

/** The conversation the panel shows, kept for each mailbox while the page is open, so closing the panel or changing pages keeps it. */
interface Session {
  id: string;
  chat: Chat<UIMessage>;
}

const sessions = new Map<string, Session>();

function startSession(qc: QueryClient, mailboxId: string, conversation?: AssistantConversationDetail): Session {
  sessions.get(mailboxId)?.chat.stop();
  const id = conversation?.id ?? crypto.randomUUID();
  const chat = new Chat<UIMessage>({
    id,
    messages: conversation?.messages.map(toUiMessage) ?? [],
    generateId: () => crypto.randomUUID(),
    transport: new DefaultChatTransport<UIMessage>({
      api: `${mbPath(mailboxId)}/assistant`,
      prepareSendMessagesRequest: ({ id: conversationId, messages, api: path }) => {
        const question = messages.findLast((m) => m.role === "user");
        const body: AssistantRequest = { conversation_id: conversationId, text: question ? textOf(question) : "", message_id: question?.id };
        return { api: withQuery(path, { tz: Intl.DateTimeFormat().resolvedOptions().timeZone }), body };
      },
      fetch: chatFetch,
    }),
    // The new conversation, or its newer time, shows in the history.
    onFinish: () => void qc.invalidateQueries({ queryKey: keys.assistant(mailboxId) }),
  });
  const session = { id, chat };
  sessions.set(mailboxId, session);
  return session;
}

/** Calls the API as the rest of the web inbox does (lib/api.ts): an Access session that ended loads the page again. */
const chatFetch: typeof fetch = async (input, init) => {
  const res = await fetch(input, { ...init, credentials: "same-origin", redirect: "manual" });
  if (res.type === "opaqueredirect" || res.status === 401) sessionEnded();
  return res;
};

export default function AssistantChat({
  title,
  mailboxId,
  onClose,
  onOpenMessage,
}: {
  /** The panel's title, for the header above the conversation. */
  title: string;
  mailboxId: string;
  onClose: () => void;
  /** A message cited in an answer was opened. */
  onOpenMessage: () => void;
}) {
  const qc = useQueryClient();
  const [session, setSession] = useState(() => sessions.get(mailboxId) ?? startSession(qc, mailboxId));
  const [view, setView] = useState<"chat" | "history">("chat");
  const open = (conversation?: AssistantConversationDetail) => {
    setSession(startSession(qc, mailboxId, conversation));
    setView("chat");
  };
  return (
    <>
      <SidePanelHeader
        id="assistant-title"
        title={
          <>
            <Sparkles className="size-5 shrink-0 text-accent" aria-hidden />
            {view === "history" ? "Your conversations" : title}
          </>
        }
        actions={
          <>
            <IconButton
              label={view === "history" ? "Back to the conversation" : "Your conversations"}
              round
              aria-pressed={view === "history"}
              active={view === "history"}
              onClick={() => setView(view === "history" ? "chat" : "history")}
            >
              <History className="size-[18px]" />
            </IconButton>
            <IconButton label="New conversation" round onClick={() => open()}>
              <PenSquare className="size-[18px]" />
            </IconButton>
          </>
        }
        onClose={onClose}
      />
      {view === "history" ? (
        <Suspense fallback={<Loading />}>
          <Conversations
            mailboxId={mailboxId}
            current={session.id}
            onOpen={(detail) => (detail.id === session.id ? setView("chat") : open(detail))}
            onGone={(id) => {
              if (id === undefined || id === session.id) setSession(startSession(qc, mailboxId));
            }}
          />
        </Suspense>
      ) : (
        <Conversation key={session.id} mailboxId={mailboxId} chat={session.chat} onOpenMessage={onOpenMessage} />
      )}
    </>
  );
}

function Conversation({ mailboxId, chat, onOpenMessage }: { mailboxId: string; chat: Chat<UIMessage>; onOpenMessage: () => void }) {
  const { messages, sendMessage, status, error, stop, regenerate } = useChat({ chat, throttle: 50 });
  const busy = status === "submitted" || status === "streaming";
  const known = useMemo(() => knownSources(messages), [messages]);
  const { data: folders } = useQuery(foldersQuery(mailboxId));
  // Answers the person stopped, which say so.
  const [stopped, setStopped] = useState<ReadonlySet<string>>(new Set());

  // Follows the answer as it grows, unless the person scrolled up to read.
  const pane = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  useLayoutEffect(() => {
    if (following.current && pane.current) pane.current.scrollTop = pane.current.scrollHeight;
  }, [messages, status, error]);

  const ask = (text: string) => {
    following.current = true;
    void sendMessage({ text });
  };
  const last = messages.at(-1);
  const waiting = status === "submitted" && last?.role === "user";
  const announcement = busy
    ? "Looking through your mail…"
    : status === "ready" && last?.role === "assistant"
      ? stopped.has(last.id)
        ? "Stopped."
        : "Answered."
      : "";

  return (
    <>
      <div
        ref={pane}
        onScroll={(e) => {
          const el = e.currentTarget;
          following.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
        }}
        className="scroll-pane min-h-0 flex-1 px-4 pb-4"
      >
        {messages.length === 0 ? (
          <Greeting onAsk={ask} />
        ) : (
          <ol className="flex flex-col gap-5 pt-1">
            {messages.map((m, i) => (
              <li key={m.id}>
                {m.role === "user" ? (
                  <Question text={textOf(m)} />
                ) : (
                  <Answer
                    message={m}
                    streaming={busy && i === messages.length - 1}
                    stopped={stopped.has(m.id)}
                    known={known}
                    mailboxId={mailboxId}
                    folders={folders}
                    onOpenMessage={onOpenMessage}
                  />
                )}
              </li>
            ))}
            {waiting && (
              <li>
                <Working />
              </li>
            )}
          </ol>
        )}
        {error && !busy && (
          <div className="mt-4">
            <ErrorBox error={new Error(chatErrorMessage(error))} title="No answer this time." onRetry={() => void regenerate()} />
          </div>
        )}
      </div>
      <p className="sr-only" aria-live="polite">
        {announcement}
      </p>
      <Composer
        busy={busy}
        onAsk={ask}
        onStop={() => {
          if (last?.role === "assistant") setStopped(new Set(stopped).add(last.id));
          void stop();
        }}
      />
    </>
  );
}

function Greeting({ onAsk }: { onAsk: (text: string) => void }) {
  return (
    <div className="flex flex-col items-center gap-3 px-2 pt-8 text-center">
      <Sparkles className="size-8 text-accent" aria-hidden />
      <p className="text-lg font-medium">Ask about your mail</p>
      <p className="text-sm text-muted">
        It searches and reads this mailbox to answer, and links to the messages it used. It can only read mail, not send or change it.
      </p>
      <div className="mt-2 flex w-full flex-col items-stretch gap-2">
        {SUGGESTIONS.map((s) => (
          <PlainButton
            key={s}
            onClick={() => onAsk(s)}
            className="rounded-2xl border border-line px-4 py-2.5 text-left text-sm text-fg transition-colors duration-150 ease-smooth hover:bg-hover"
          >
            {s}
          </PlainButton>
        ))}
      </div>
    </div>
  );
}

function Question({ text }: { text: string }) {
  return (
    <div className="flex justify-end">
      <p className="max-w-[85%] rounded-2xl rounded-br-md bg-accent-soft px-3.5 py-2 text-sm whitespace-pre-wrap text-fg [overflow-wrap:anywhere]">
        {text}
      </p>
    </div>
  );
}
