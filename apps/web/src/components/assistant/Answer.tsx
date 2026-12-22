// One answer: the steps it took, its text, and the messages it cites.

import { useState, type ReactNode } from "react";
import type { UIMessage } from "ai";
import { Link } from "@tanstack/react-router";
import type { AssistantSource, Folder } from "@flaremail/api";
import { AlertTriangle, ChevronDown, Folder as FolderIcon, MailOpen, Search } from "../icons";
import { cx, PlainButton, Spinner } from "../ui";
import { parseAnswer, stepLabel, stepsOf, textOf, type Block, type Inline, type StepView } from "../../lib/assistant";
import { folderSlug, listDate } from "../../lib/format";

export function Answer({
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

export function Working() {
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
