// Where questions are typed.

import { useEffect, useLayoutEffect, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { MAX_ASSISTANT_QUESTION } from "@flaremail/api";
import { ArrowUp, StopCircle } from "../icons";
import { IconButton } from "../ui";

export function Composer({ busy, onAsk, onStop }: { busy: boolean; onAsk: (text: string) => void; onStop: () => void }) {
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
