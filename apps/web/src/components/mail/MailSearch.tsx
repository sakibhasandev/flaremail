// The search box, and its form of search options.

import { useEffect, useRef, useState } from "react";
import { useNavigate } from "@tanstack/react-router";
import { Search, SlidersHorizontal, X } from "../icons";
import { Popover } from "@base-ui/react/popover";
import { useHotkeys } from "../../lib/hotkeys";
import { onOpenSearchOptions } from "../../lib/searchQuery";
import { Button, IconButton, Field, Form, Input, PlainInput } from "../ui";

/**
 * The search box in the top bar. It starts with the open view's query, and shows its
 * results in the view's place. Words alone search all mail but Junk and Trash.
 */
export function MailSearch({ mailboxId, slug, q, shown }: { mailboxId: string; slug: string; q?: string; shown: string }) {
  const navigate = useNavigate();
  const searchRef = useRef<HTMLInputElement>(null);
  const [value, setValue] = useState(shown);
  useHotkeys({
    "/": () => {
      const box = searchRef.current;
      if (!box) return;
      box.focus();
      // After the view's query, ready for more words.
      box.setSelectionRange(box.value.length, box.value.length);
    },
  });
  const search = (term: string) => void navigate({
    to: "/$mailboxId/$folder",
    params: { mailboxId, folder: slug },
    search: term.trim() ? { q: term.trim() } : {},
  });
  // The options panel is outside the form: its own form would otherwise submit this one too.
  return (
    <div className="search-box flex h-12 min-w-0 flex-1 items-center rounded-full bg-subtle pr-1 transition-[background-color,box-shadow] duration-200 ease-smooth focus-within:bg-surface focus-within:shadow-md has-data-popup-open:bg-surface has-data-popup-open:shadow-md">
      <Form role="search" onSubmit={() => search(value)} className="flex h-full min-w-0 flex-1 items-center gap-3 pl-4">
        <Search className="size-5 shrink-0 text-muted" />
        <PlainInput ref={searchRef} type="text" aria-label="Search mail" placeholder="Search mail"
          value={value} onChange={(e) => setValue(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Escape") e.currentTarget.blur(); }}
          className="min-w-0 flex-1 bg-transparent text-base outline-none placeholder:text-muted" />
        {value || q ? <IconButton label="Clear search" round className="size-9" onClick={() => { setValue(""); if (q) search(""); searchRef.current?.focus(); }}>
          <X className="size-4" />
        </IconButton> : <kbd aria-hidden="true" className="hidden rounded border border-line-strong px-1.5 text-xs text-muted md:block">/</kbd>}
      </Form>
      <SearchOptions value={value} onSearch={(term) => { setValue(term); search(term); }} />
    </div>
  );
}

interface SearchFields {
  from: string;
  to: string;
  subject: string;
  words: string;
}

const NO_FIELDS: SearchFields = { from: "", to: "", subject: "", words: "" };

/** Splits a query the way the server reads it: `field:word`, `field:"a phrase"`, and the rest. */
function parseQuery(q: string): SearchFields {
  const out = { ...NO_FIELDS };
  const rest: string[] = [];
  for (const m of q.matchAll(/(?:(\w+):)?(?:"([^"]*)"|(\S+))/g)) {
    const field = m[1]?.toLowerCase();
    const text = m[2] ?? m[3] ?? "";
    if (field === "from" || field === "to" || field === "subject") out[field] = out[field] ? `${out[field]} ${text}` : text;
    else rest.push(m[0]);
  }
  out.words = rest.join(" ");
  return out;
}

function buildQuery(f: SearchFields): string {
  const term = (field: string, value: string) => {
    const text = value.replace(/"/g, "").trim();
    if (!text) return "";
    return /\s/.test(text) ? `${field}:"${text}"` : `${field}:${text}`;
  };
  return [term("from", f.from), term("to", f.to), term("subject", f.subject), f.words.trim()].filter(Boolean).join(" ");
}

/** A panel under the search box that writes the search operators for you. The list's Advanced search chip opens it too. */
function SearchOptions({ value, onSearch }: { value: string; onSearch: (term: string) => void }) {
  const [open, setOpen] = useState(false);
  const [fields, setFields] = useState(NO_FIELDS);
  useEffect(
    () =>
      onOpenSearchOptions(() => {
        setFields(parseQuery(value));
        setOpen(true);
      }),
    [value],
  );
  const field = (name: keyof SearchFields) => ({
    value: fields[name],
    onChange: (e: React.ChangeEvent<HTMLInputElement>) => setFields({ ...fields, [name]: e.target.value }),
  });
  return (
    <Popover.Root
      open={open}
      onOpenChange={(next) => {
        if (next) setFields(parseQuery(value));
        setOpen(next);
      }}
    >
      <IconButton label="Show search options" round className="size-10" render={<Popover.Trigger />}>
        <SlidersHorizontal className="size-5" />
      </IconButton>
      <Popover.Portal>
        <Popover.Positioner side="bottom" align="end" sideOffset={10} className="z-50">
          <Popover.Popup className="w-[min(36rem,calc(100vw-1.5rem))] origin-(--transform-origin) rounded-2xl border border-line bg-surface p-5 text-fg shadow-xl outline-none transition-[opacity,scale] duration-100 data-starting-style:scale-95 data-starting-style:opacity-0 data-ending-style:scale-95 data-ending-style:opacity-0">
            <Popover.Title className="mb-4 text-base font-medium">Search options</Popover.Title>
            <Form
              className="grid gap-4 sm:grid-cols-2"
              onSubmit={() => {
                setOpen(false);
                onSearch(buildQuery(fields));
              }}
            >
              <Field label="From">
                <Input {...field("from")} placeholder="Name or address" />
              </Field>
              <Field label="To">
                <Input {...field("to")} placeholder="Name or address" />
              </Field>
              <Field label="Subject" className="sm:col-span-2">
                <Input {...field("subject")} />
              </Field>
              <Field label="Has the words" hint="Words match the start of words, in any part of the message." className="sm:col-span-2">
                <Input {...field("words")} />
              </Field>
              <div className="flex items-center justify-end gap-2 sm:col-span-2">
                <Button variant="ghost" onClick={() => setFields(NO_FIELDS)}>
                  Clear
                </Button>
                <Button variant="primary" type="submit">
                  Search
                </Button>
              </div>
            </Form>
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}
