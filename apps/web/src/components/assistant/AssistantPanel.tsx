// Ask your inbox (docs/ai-features.md, 4.10): the button in the top bar and the side panel it
// opens, when the mailbox has it turned on. The chat itself, with the AI SDK, loads the first
// time the panel opens (AssistantChat.tsx), so the inbox does not carry it until then.

import { Component, createContext, lazy, Suspense, useContext, type ReactNode, type RefObject } from "react";
import { Sparkles } from "../icons";
import { NewBuild } from "../NewBuild";
import { SidePanel, SidePanelHeader } from "../SidePanel";
import { cx, ErrorBox, PlainButton, Spinner, Tip } from "../ui";
import { useCurrentMailbox } from "../../lib/currentMailbox";
import { isNewBuildError } from "../../lib/newBuild";

const AssistantChat = lazy(() => import("./AssistantChat"));

const ASSISTANT_TITLE = "Ask your inbox";

interface AssistantState {
  open: boolean;
  setOpen: (open: boolean) => void;
  button: RefObject<HTMLButtonElement | null>;
}

export const AssistantContext = createContext<AssistantState>({ open: false, setOpen: () => {}, button: { current: null } });

/** The button in the top bar, for a mailbox with Ask your inbox turned on. */
export function AssistantButton({ className }: { className: string }) {
  const { open, setOpen, button } = useContext(AssistantContext);
  const mailbox = useCurrentMailbox();
  if (!mailbox?.ai.assistant) return null;
  return (
    <Tip label={ASSISTANT_TITLE}>
      <PlainButton
        ref={button}
        aria-label={ASSISTANT_TITLE}
        aria-expanded={open}
        aria-controls="assistant"
        onClick={() => setOpen(!open)}
        className={cx(className, open && "bg-hover text-fg")}
      >
        <Sparkles className="size-5" />
      </PlainButton>
    </Tip>
  );
}

export function AssistantPanel({ wide }: { wide: boolean }) {
  const { open, setOpen, button } = useContext(AssistantContext);
  const mailbox = useCurrentMailbox();
  const on = Boolean(mailbox?.ai.assistant);
  const close = (returnFocus = true) => {
    setOpen(false);
    if (returnFocus) button.current?.focus();
  };
  const header = <SidePanelHeader id="assistant-title" title={ASSISTANT_TITLE} onClose={() => close()} />;
  return (
    <SidePanel id="assistant" labelledBy="assistant-title" open={open && on} wide={wide} size="md" onClose={() => close()}>
      {mailbox && (
        <ChatBoundary header={header}>
          <Suspense
            fallback={
              <>
                {header}
                <div className="grid flex-1 place-items-center">
                  <Spinner />
                </div>
              </>
            }
          >
            <AssistantChat
              key={mailbox.id}
              title={ASSISTANT_TITLE}
              mailboxId={mailbox.id}
              onClose={() => close()}
              // On small screens the panel covers the page: a message opened from it shows once it closes.
              onOpenMessage={() => {
                if (!wide) close(false);
              }}
            />
          </Suspense>
        </ChatBoundary>
      )}
    </SidePanel>
  );
}

/** The chat's code failing to load, as after a deploy, or the chat failing in some other way. */
class ChatBoundary extends Component<{ header: ReactNode; children: ReactNode }, { error: { value: unknown } | null }> {
  state: { error: { value: unknown } | null } = { error: null };
  static getDerivedStateFromError(value: unknown) {
    return { error: { value } };
  }
  render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    return (
      <>
        {this.props.header}
        {isNewBuildError(error.value) ? (
          <NewBuild />
        ) : (
          <div className="p-4">
            <ErrorBox error={error.value} title="Ask your inbox could not open." onRetry={() => this.setState({ error: null })} />
          </div>
        )}
      </>
    );
  }
}
