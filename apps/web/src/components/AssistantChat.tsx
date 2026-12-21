// Ask your inbox's chat, in its side panel (AssistantPanel.tsx), loaded the first time the panel
// opens. A question goes to the Worker, which streams back what the answer does (searches and
// messages read) and then the answer, in the AI SDK's UI message stream, which `useChat` follows.
//
// Answers are shown as plain text, never as HTML or Markdown (lib/assistant.ts): the only links
// in them are to the messages they cite, and only to messages the conversation found or read.

import { Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent, type ReactNode } from "react";
import { Chat, useChat } from "@ai-sdk/react";
import { DefaultChatTransport, type UIMessage } from "ai";
import { Link } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient, useSuspenseQuery, type QueryClient } from "@tanstack/react-query";
import { MAX_ASSISTANT_QUESTION, type AssistantConversationDetail, type AssistantRequest, type AssistantSource, type Folder } from "@flaremail/api";
import { AlertTriangle, ArrowUp, ChevronDown, Folder as FolderIcon, History, MailOpen, PenSquare, Search, Sparkles, StopCircle, Trash2 } from "./icons";
import { SidePanelHeader } from "./SidePanel";
import { Button, cx, ErrorBox, IconButton, Loading, PlainButton, Spinner, useConfirm, useToast } from "./ui";
import { api, sessionEnded, withQuery } from "../lib/api";
import {
  chatErrorMessage,
  knownSources,
  parseAnswer,
  stepLabel,
  stepsOf,
  textOf,
  toUiMessage,
  type Block,
  type Inline,
  type StepView,
} from "../lib/assistant";
import { folderSlug, listDate, relativeTime } from "../lib/format";
import { assistantConversationQuery, assistantConversationsQuery, foldersQuery, keys, mbPath } from "../lib/queries";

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

// ---------------------------------------------------------------- the conversation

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

function Answer({
  message,
  streaming,
  stopped,
  known,
  mailboxId,
  folders,
  onOpenMessage,
}: {
  message: UIMessage;
  streaming: boolean;
  stopped: boolean;
  known: Map<string, AssistantSource>;
  mailboxId: string;
  folders: Folder[] | undefined;
  onOpenMessage: () => void;
}) {
  const steps = stepsOf(message);
  const text = textOf(message);
  const blocks = parseAnswer(text, streaming);
  const { cited, numbers } = citations(blocks, known);
  const link: SourceLink = (source, children, className, label) => {
    const folder = folders?.find((f) => f.id === source.folder_id);
    return (
      <Link
        to="/$mailboxId/$folder/$messageId"
        params={{ mailboxId, folder: folder ? folderSlug(folder) : "inbox", messageId: source.id }}
        search={{}}
        onClick={onOpenMessage}
        aria-label={label}
        className={className}
      >
        {children}
      </Link>
    );
  };
  const inline = (part: Inline, i: number) => {
    if (part.kind === "text") return part.text;
    const source = known.get(part.id);
    const n = numbers.get(part.id);
    if (!source || n === undefined) return null;
    return (
      <span key={i}>
        {link(
          source,
          n,
          "ml-1 inline-grid h-4 min-w-4 place-items-center rounded-full bg-subtle px-1 align-baseline text-[10px] leading-none font-medium text-muted no-underline transition-colors hover:bg-accent-soft hover:text-accent",
          `Source ${n}: ${source.subject || "(no subject)"}`,
        )}
      </span>
    );
  };
  const block = (b: Block, i: number) =>
    b.kind === "list" ? (
      <ul key={i} className="list-disc space-y-1 pl-5">
        {b.items.map((item, j) => (
          <li key={j}>{item.map(inline)}</li>
        ))}
      </ul>
    ) : (
      <p key={i}>
        {b.lines.map((line, j) => (
          <span key={j}>
            {j > 0 && <br />}
            {line.map(inline)}
          </span>
        ))}
      </p>
    );
  // Between steps, and while the model reads what they found, nothing else shows it is at work.
  const thinking = streaming && !text && !steps.some((s) => s.state === "running");
  return (
    <div className="flex flex-col gap-2">
      {steps.length > 0 && <Steps steps={steps} answering={streaming && !text} />}
      {thinking && <Working />}
      {text ? (
        <div className="space-y-3 text-sm leading-6 [overflow-wrap:anywhere]">{blocks.map(block)}</div>
      ) : (
        !streaming && <p className="text-sm text-muted">{stopped ? "Stopped before it answered." : "No answer was written. Try asking again."}</p>
      )}
      {stopped && text && <p className="text-xs text-muted">Stopped</p>}
      {cited.length > 0 && !streaming && <Sources sources={cited} link={link} />}
      {!streaming && text && <p className="text-xs text-muted">Written by AI from your mail. It can be wrong, so check the messages it links to.</p>}
    </div>
  );
}

/** Renders a link that opens a message an answer cites. */
type SourceLink = (source: AssistantSource, children: ReactNode, className: string, label?: string) => ReactNode;

/** The messages an answer cites, numbered in the order it first cites them. */
function citations(blocks: Block[], known: Map<string, AssistantSource>) {
  const cited: AssistantSource[] = [];
  const numbers = new Map<string, number>();
  for (const inline of blocks.flatMap((b) => (b.kind === "list" ? b.items : b.lines)).flat()) {
    if (inline.kind !== "cite" || numbers.has(inline.id)) continue;
    const source = known.get(inline.id);
    if (!source) continue;
    cited.push(source);
    numbers.set(inline.id, cited.length);
  }
  return { cited, numbers };
}

/** The list of cited messages under a finished answer, by number. */
function Sources({ sources, link }: { sources: AssistantSource[]; link: SourceLink }) {
  return (
    <ol className="mt-1 flex flex-col gap-1">
      {sources.map((s, i) => (
        <li key={s.id}>
          {link(
            s,
            <>
              <span className="mt-0.5 grid size-[18px] shrink-0 place-items-center rounded-full bg-subtle text-[11px] font-medium text-muted">{i + 1}</span>
              <span className="min-w-0 flex-1">
                <span className="block truncate text-fg">{s.subject || "(no subject)"}</span>
                <span className="block truncate text-xs text-muted">
                  {[senderName(s.from), s.date ? listDate(s.date) : ""].filter(Boolean).join(" · ")}
                </span>
              </span>
            </>,
            "flex items-start gap-2 rounded-lg px-2 py-1.5 text-sm transition-colors hover:bg-hover",
          )}
        </li>
      ))}
    </ol>
  );
}

function Working() {
  return (
    <p className="flex animate-fade-in items-center gap-2 text-sm text-muted">
      <Spinner /> Looking through your mail…
    </p>
  );
}

/** "Name <address>" as its name, or the address when it has none. */
function senderName(from: string | null): string {
  if (!from) return "";
  const name = from.replace(/\s*<[^>]*>\s*$/, "").replace(/^"|"$/g, "").trim();
  return name || from.replace(/^<|>$/g, "");
}

/** What an answer did: each step while it works, then folded into a line that opens them again. */
function Steps({ steps, answering }: { steps: StepView[]; answering: boolean }) {
  const working = answering || steps.some((s) => s.state === "running");
  const [open, setOpen] = useState(false);
  const list = (
    <ol className="flex flex-col gap-1">
      {steps.map((s) => (
        <li key={s.key} className="flex min-w-0 items-center gap-2 text-xs text-muted">
          <StepIcon step={s} />
          <span className="truncate">{stepLabel(s)}</span>
          {s.state === "done" && (s.tool === "search_messages" || s.tool === "list_messages") && (
            <span className="shrink-0">· {s.sources.length === 1 ? "1 message" : `${s.sources.length} messages`}</span>
          )}
        </li>
      ))}
    </ol>
  );
  if (working) return list;
  const searches = steps.filter((s) => s.tool === "search_messages" || s.tool === "list_messages").length;
  const reads = steps.filter((s) => s.tool === "get_message" || s.tool === "get_thread").length;
  const summary = [
    searches && `Searched ${searches === 1 ? "once" : `${searches} times`}`,
    reads && `read ${reads === 1 ? "1 message" : `${reads} messages`}`,
  ]
    .filter(Boolean)
    .join(", ");
  return (
    <div>
      <PlainButton
        onClick={() => setOpen(!open)}
        aria-expanded={open}
        className="flex items-center gap-1 rounded-md py-0.5 text-xs text-muted transition-colors hover:text-fg"
      >
        {summary ? summary.charAt(0).toUpperCase() + summary.slice(1) : "Looked at your folders"}
        <ChevronDown className={cx("size-3.5 transition-transform duration-150", open && "rotate-180")} />
      </PlainButton>
      {open && <div className="mt-1.5 animate-fade-in">{list}</div>}
    </div>
  );
}

function StepIcon({ step }: { step: StepView }) {
  if (step.state === "running") return <Spinner className="size-3.5 shrink-0" />;
  if (step.state === "failed") return <AlertTriangle className="size-3.5 shrink-0" aria-label="Failed" />;
  const Icon = step.tool === "get_message" || step.tool === "get_thread" ? MailOpen : step.tool === "list_folders" ? FolderIcon : Search;
  return <Icon className="size-3.5 shrink-0" aria-hidden />;
}

function Composer({ busy, onAsk, onStop }: { busy: boolean; onAsk: (text: string) => void; onStop: () => void }) {
  const [text, setText] = useState("");
  const box = useRef<HTMLTextAreaElement>(null);
  useEffect(() => box.current?.focus(), []);
  // Grows with what is typed, up to a few lines.
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 160)}px`;
  }, [text]);
  const submit = (e?: FormEvent) => {
    e?.preventDefault();
    if (busy || !text.trim()) return;
    onAsk(text.trim());
    setText("");
  };
  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      submit();
    }
  };
  return (
    <form onSubmit={submit} className="shrink-0 px-3 pb-3">
      <div className="flex items-end gap-1 rounded-3xl border border-line-strong bg-bg py-1.5 pr-1.5 pl-4 transition-colors focus-within:border-accent">
        <textarea
          ref={box}
          rows={1}
          value={text}
          maxLength={MAX_ASSISTANT_QUESTION}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={onKeyDown}
          placeholder="Ask about your mail"
          aria-label="Your question"
          className="max-h-40 min-h-8 flex-1 resize-none bg-transparent py-1.5 text-sm text-fg outline-none placeholder:text-muted"
        />
        {busy ? (
          <IconButton
            label="Stop"
            round
            onClick={() => {
              onStop();
              // The button goes away with the answer: the question box keeps the focus.
              box.current?.focus();
            }}
            className="size-8 text-fg"
          >
            <StopCircle className="size-5" />
          </IconButton>
        ) : (
          <IconButton
            label="Ask"
            round
            type="submit"
            disabled={!text.trim()}
            className="size-8 bg-accent text-accent-fg hover:bg-accent-hover hover:text-accent-fg data-disabled:bg-subtle data-disabled:text-muted"
          >
            <ArrowUp className="size-[18px]" />
          </IconButton>
        )}
      </div>
    </form>
  );
}

// ---------------------------------------------------------------- earlier conversations

function Conversations({
  mailboxId,
  current,
  onOpen,
  onGone,
}: {
  mailboxId: string;
  current: string;
  onOpen: (detail: AssistantConversationDetail) => void;
  /** A conversation was deleted, or all of them when `id` is undefined. */
  onGone: (id?: string) => void;
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const confirm = useConfirm();
  const { data: conversations } = useSuspenseQuery(assistantConversationsQuery(mailboxId));
  const [opening, setOpening] = useState<string | null>(null);
  const refresh = () => void qc.invalidateQueries({ queryKey: keys.assistant(mailboxId) });
  const remove = useMutation({
    mutationFn: (id?: string) =>
      api<void>(`${mbPath(mailboxId)}/assistant/conversations${id ? `/${encodeURIComponent(id)}` : ""}`, { method: "DELETE" }),
    onSuccess: (_, id) => {
      onGone(id);
      refresh();
    },
    onError: (err) => toast.error(err),
  });
  const openOne = async (id: string) => {
    setOpening(id);
    try {
      onOpen(await qc.fetchQuery(assistantConversationQuery(mailboxId, id)));
    } catch (err) {
      toast.error(err);
      refresh();
    } finally {
      setOpening(null);
    }
  };
  if (!conversations.length) {
    return (
      <div className="flex flex-col items-center gap-2 px-6 pt-10 text-center text-sm text-muted">
        <History className="size-8" aria-hidden />
        <p>No conversations yet. They are kept for 30 days.</p>
      </div>
    );
  }
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <ul className="scroll-pane min-h-0 flex-1 px-2">
        {conversations.map((c) => (
          <li key={c.id} className="group flex items-center rounded-lg transition-colors hover:bg-hover">
            <PlainButton
              onClick={() => void openOne(c.id)}
              disabled={opening !== null}
              className="flex min-w-0 flex-1 items-center gap-2 py-2 pr-1 pl-3 text-left"
            >
              <span className="min-w-0 flex-1">
                <span className={cx("block truncate text-sm", c.id === current ? "font-medium text-accent" : "text-fg")}>{c.title}</span>
                <span className="block text-xs text-muted">{relativeTime(c.updated_at)}</span>
              </span>
              {opening === c.id && <Spinner />}
            </PlainButton>
            <IconButton
              label="Delete"
              round
              onClick={() => remove.mutate(c.id)}
              disabled={remove.isPending}
              className="mr-1 opacity-0 group-focus-within:opacity-100 group-hover:opacity-100 focus-visible:opacity-100 max-md:opacity-100"
            >
              <Trash2 className="size-4" />
            </IconButton>
          </li>
        ))}
      </ul>
      <div className="flex shrink-0 items-center justify-between gap-2 border-t border-line px-4 py-3">
        <p className="text-xs text-muted">Kept for 30 days.</p>
        <Button
          size="sm"
          variant="ghost"
          busy={remove.isPending && remove.variables === undefined}
          onClick={async () => {
            const ok = await confirm({
              title: "Delete all your conversations?",
              description: "Your questions and answers in this mailbox are deleted. The mail they found is not.",
              confirmLabel: "Delete all",
              danger: true,
            });
            if (ok) remove.mutate(undefined);
          }}
        >
          Delete all
        </Button>
      </div>
    </div>
  );
}
