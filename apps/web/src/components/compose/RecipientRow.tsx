// A To, Cc or Bcc row of the compose window. As someone types a recipient it
// suggests people the mailbox wrote to or heard from (GET …/contacts), as Gmail
// does: Enter, Tab or a click puts the highlighted one in the field.

import { useContext, useLayoutEffect, useRef, useState, type ReactNode, type Ref } from "react";
import { useQuery } from "@tanstack/react-query";
import { Autocomplete } from "@base-ui/react/autocomplete";
import { contactWords, MAX_CONTACTS, type Contact } from "@flaremail/api";
import { useDebounced } from "../../lib/debounce";
import { parseAddressInput } from "../../lib/format";
import { fold } from "../../lib/highlight";
import { contactSearchQuery, contactsQuery } from "../../lib/queries";
import { insertRecipient, recipientAt, recipientQuery, suggestRecipients } from "../../lib/recipients";
import { Avatar, cx, popupClass, PopupTheme } from "../ui";

/** How many suggestions show at once, as in Gmail. */
const SHOWN = 8;

export function RecipientRow({
  mailboxId,
  label,
  value,
  onChange,
  inputRef,
  children,
}: {
  mailboxId: string;
  label: string;
  value: string;
  onChange: (v: string) => void;
  inputRef?: Ref<HTMLInputElement>;
  children?: ReactNode;
}) {
  const theme = useContext(PopupTheme);
  const [touched, setTouched] = useState(false);
  const [open, setOpen] = useState(false);
  // Where the caret is, which says which recipient is being typed; null means the end.
  const [caret, setCaret] = useState<number | null>(null);
  const [highlighted, setHighlighted] = useState<Contact | undefined>(undefined);
  const input = useRef<HTMLInputElement | null>(null);
  /** Where the caret goes once a picked recipient is in the field. */
  const caretAfterPick = useRef<number | null>(null);
  const invalid = touched ? parseAddressInput(value).invalid : [];

  const span = recipientAt(value, caret ?? value.length);
  const query = recipientQuery(span);
  const best = useQuery(contactsQuery(mailboxId));
  const fromBest = suggestRecipients(query, best.data ?? [], [], value, span, SHOWN);
  // The best contacts are read once. When there are more than that and too few of them
  // match, or they are not read yet, the server looks through the rest once typing pauses.
  const askServer = query !== "" && (!best.data || (best.data.length >= MAX_CONTACTS && fromBest.length < SHOWN));
  const asked = useDebounced(query, 150);
  const more = useQuery({ ...contactSearchQuery(mailboxId, asked, SHOWN), enabled: askServer && asked === query });
  const items = askServer && more.data ? suggestRecipients(query, best.data ?? [], more.data, value, span, SHOWN) : fromBest;
  const shown = open && items.length > 0;

  useLayoutEffect(() => {
    if (caretAfterPick.current === null) return;
    input.current?.setSelectionRange(caretAfterPick.current, caretAfterPick.current);
    caretAfterPick.current = null;
  }, [value]);

  const pick = (c: Contact) => {
    const next = insertRecipient(value, span, c);
    caretAfterPick.current = next.caret;
    setCaret(next.caret);
    setOpen(false);
    onChange(next.value);
  };

  const setInput = (el: HTMLInputElement | null) => {
    input.current = el;
    if (typeof inputRef === "function") inputRef(el);
    else if (inputRef) inputRef.current = el;
  };

  return (
    <div className="flex items-center gap-2 border-b border-line px-4">
      <span className="shrink-0 text-[13px] text-muted">{label}</span>
      <Autocomplete.Root
        items={items}
        filter={null}
        itemToStringValue={(c: Contact) => c.address}
        value={value}
        onValueChange={(next, details) => {
          if (details.reason === "item-press") {
            const c = items.find((i) => i.address === next);
            if (c) pick(c);
          } else if (details.reason === "input-change") {
            setCaret(input.current?.selectionStart ?? next.length);
            setOpen(true);
            onChange(next);
          }
          // Nothing else changes the field: Escape with the list closed would empty it.
        }}
        open={shown}
        onOpenChange={setOpen}
        onItemHighlighted={(c) => setHighlighted(c)}
        autoHighlight
      >
        <Autocomplete.Input
          ref={setInput}
          className={cx("h-10 min-w-0 flex-1 bg-transparent text-sm focus:outline-none", invalid.length > 0 && "text-danger")}
          onSelect={(e) => setCaret(e.currentTarget.selectionStart)}
          onKeyDown={(e) => {
            // Tab takes the highlighted suggestion too, as in Gmail.
            if (e.key === "Tab" && !e.shiftKey && shown && highlighted && items.includes(highlighted)) {
              e.preventDefault();
              pick(highlighted);
            }
          }}
          onBlur={() => setTouched(true)}
          onFocus={() => setTouched(false)}
          aria-label={label}
          aria-invalid={invalid.length > 0}
          autoComplete="off"
          spellCheck={false}
        />
        <Autocomplete.Portal>
          <Autocomplete.Positioner className="z-50 outline-none" align="start" sideOffset={2}>
            <Autocomplete.Popup className={cx(popupClass, "w-[min(26rem,var(--available-width))]", theme)}>
              <Autocomplete.List className="scroll-pane max-h-[min(var(--available-height),26rem)]">
                {(c: Contact) => (
                  <Autocomplete.Item
                    key={c.address}
                    value={c}
                    className="flex cursor-default items-center gap-3 px-3 py-1.5 outline-none select-none data-highlighted:bg-hover"
                  >
                    <Avatar name={c.name ?? c.address} size="sm" />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-sm">
                        <Marked text={c.name ?? c.address} query={query} />
                      </span>
                      {c.name && (
                        <span className="block truncate text-xs text-muted">
                          <Marked text={c.address} query={query} />
                        </span>
                      )}
                    </span>
                  </Autocomplete.Item>
                )}
              </Autocomplete.List>
            </Autocomplete.Popup>
          </Autocomplete.Positioner>
        </Autocomplete.Portal>
      </Autocomplete.Root>
      {invalid.length > 0 && <span className="text-xs text-danger">Check {invalid[0]}</span>}
      {children}
    </div>
  );
}

/** How much of `text` folds to `n` characters, as "Zoë" folds to "zoe". */
function foldedLength(text: string, n: number): number {
  let i = 0;
  while (i < text.length && fold(text.slice(0, i)).length < n) i++;
  return i;
}

/**
 * `text` with what `query` matched in bold, as Gmail shows it: the start, when the
 * query starts it ("sakib@n", "sakib h"), or else the start of each word a typed word starts.
 */
function Marked({ text, query }: { text: string; query: string }) {
  const q = fold(query.trim());
  if (q && fold(text).startsWith(q)) {
    const end = foldedLength(text, q.length);
    return (
      <>
        <b className="font-semibold">{text.slice(0, end)}</b>
        {text.slice(end)}
      </>
    );
  }
  const typed = contactWords(query);
  const parts: ReactNode[] = [];
  let last = 0;
  for (const m of text.matchAll(/[\p{L}\p{N}]+/gu)) {
    const word = fold(m[0]);
    const n = Math.max(0, ...typed.filter((t) => word.startsWith(t)).map((t) => t.length));
    if (n === 0) continue;
    const start = m.index ?? 0;
    const end = start + foldedLength(m[0], n);
    parts.push(
      text.slice(last, start),
      <b key={start} className="font-semibold">
        {text.slice(start, end)}
      </b>,
    );
    last = end;
  }
  parts.push(text.slice(last));
  return <>{parts}</>;
}
