// Gmail's filter chips over a list (From, Any time, Has attachment, To, Is unread,
// Advanced search). Each one rewrites its own part of the view's search query.

import { useState } from "react";
import { Popover } from "@base-ui/react/popover";
import type { EmailAddress, MessageSummary, SearchSort } from "@flaremail/api";
import { CaretDown, Check } from "../icons";
import { Avatar, Button, cx, Dialog, Field, Form, Input, Menu, MenuItem, MenuRadioGroup, MenuRadioItem, MenuTrigger, PlainButton, PlainInput, popupClass } from "../ui";
import { displayName } from "../../lib/format";
import {
  DATE_OPS,
  DATE_PRESETS,
  dateFilter,
  editQuery,
  FROM_OPS,
  hasTerm,
  openSearchOptions,
  term,
  termValues,
  TO_OPS,
  withDateRange,
  withOps,
  type DateFilter,
} from "../../lib/searchQuery";

const chipClass = (active: boolean) =>
  cx(
    "inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg border px-3 text-sm whitespace-nowrap outline-none transition-colors duration-150 ease-smooth focus-visible:ring-2 focus-visible:ring-accent",
    active ? "border-transparent bg-accent-soft text-fg hover:bg-selected data-popup-open:bg-selected" : "border-line-strong text-fg hover:bg-hover data-popup-open:bg-hover",
  );

/** The order of search results, and changing it, where there is a choice. */
interface SortChoice {
  value: SearchSort;
  onChange: (sort: SearchSort) => void;
}

/**
 * The chips for a list whose search query is `query`: the one typed, or else the view's own,
 * such as `in:trash`. `apply` shows the list for a changed query. `sort`, with search by
 * meaning on, chooses between the best matches first and newest first.
 */
export function SearchChips({
  query,
  apply,
  messages,
  sort,
}: {
  query: string;
  apply: (q: string) => void;
  messages: MessageSummary[];
  sort?: SortChoice;
}) {
  const attachment = hasTerm(query, "has", "attachment") || hasTerm(query, "has", "attachments");
  const unread = hasTerm(query, "is", "unread");
  return (
    <div role="toolbar" aria-label="Search filters" className="flex items-center gap-2 overflow-x-auto px-2 pt-3 pb-1 [scrollbar-width:none]">
      <PeopleChip label="From" placeholder="Search for a sender" ops={FROM_OPS} query={query} apply={apply} people={senders(messages)} />
      <DateChip query={query} apply={apply} />
      <ToggleChip
        label="Has attachment"
        on={attachment}
        onChange={(on) => apply(editQuery(query, (t) => t.op === "has" && /^attachments?$/i.test(t.value), on ? ["has:attachment"] : []))}
      />
      <PeopleChip label="To" placeholder="Search for a recipient" ops={TO_OPS} query={query} apply={apply} people={recipients(messages)} />
      <ToggleChip
        label="Is unread"
        on={unread}
        // Unread takes the place of `is:read` too; turned off, it leaves any other `is:` alone.
        onChange={(on) => apply(editQuery(query, (t) => t.op === "is" && (on ? /^(un)?read$/i : /^unread$/i).test(t.value), on ? ["is:unread"] : []))}
      />
      <PlainButton
        // After this click is over, or the panel would take it for a click outside itself and close.
        onClick={() => window.setTimeout(openSearchOptions)}
        className="h-8 shrink-0 rounded-lg px-2 text-sm font-medium whitespace-nowrap text-accent transition-colors duration-150 ease-smooth hover:bg-hover"
      >
        Advanced search
      </PlainButton>
      {sort && <SortChip sort={sort} />}
    </div>
  );
}

/** Most relevant or Most recent, as Gmail offers over search results. */
function SortChip({ sort }: { sort: SortChoice }) {
  return (
    <div className="ml-auto shrink-0">
      <Menu
        align="end"
        trigger={
          <MenuTrigger className={chipClass(false)}>
            {sort.value === "relevance" ? "Most relevant" : "Most recent"}
            <CaretDown className="-mr-1.5 size-5 text-muted" />
          </MenuTrigger>
        }
      >
        <MenuRadioGroup value={sort.value} onValueChange={(v) => sort.onChange(v as SearchSort)}>
          <MenuRadioItem value="relevance">Most relevant</MenuRadioItem>
          <MenuRadioItem value="newest">Most recent</MenuRadioItem>
        </MenuRadioGroup>
      </Menu>
    </div>
  );
}

function ToggleChip({ label, on, onChange }: { label: string; on: boolean; onChange: (on: boolean) => void }) {
  return (
    <PlainButton aria-pressed={on} onClick={() => onChange(!on)} className={chipClass(on)}>
      {on && <Check className="-ml-1 size-4 animate-fade-in" />}
      {label}
    </PlainButton>
  );
}

/** From or To: the people in the list to pick from, or a name or address typed in. */
function PeopleChip({
  label,
  placeholder,
  ops,
  query,
  apply,
  people,
}: {
  label: string;
  placeholder: string;
  ops: readonly string[];
  query: string;
  apply: (q: string) => void;
  people: EmailAddress[];
}) {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState("");
  const current = termValues(query, ops)[0];
  const known = current && people.find((p) => p.address.toLowerCase() === current.toLowerCase());
  const typed = text.trim().toLowerCase();
  const shown = people.filter((p) => !typed || p.address.toLowerCase().includes(typed) || p.name?.toLowerCase().includes(typed)).slice(0, 8);
  const pick = (value: string | null) => {
    setOpen(false);
    apply(editQuery(query, withOps(ops), value ? [term(ops[0]!, value)] : []));
  };
  return (
    <Popover.Root
      open={open}
      onOpenChange={(next) => {
        if (next) setText("");
        setOpen(next);
      }}
    >
      <Popover.Trigger className={chipClass(Boolean(current))}>
        <span className="max-w-56 truncate">{current ? `${label}: ${known ? displayName(known) : current}` : label}</span>
        <CaretDown className="-mr-1.5 size-5 text-muted" />
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Positioner side="bottom" align="start" sideOffset={4} className="z-50">
          <Popover.Popup className={cx(popupClass, "w-80 max-w-[calc(100vw-1.5rem)] py-0")}>
            <Form onSubmit={() => typed && pick(text.trim())}>
              <PlainInput
                aria-label={placeholder}
                placeholder={placeholder}
                value={text}
                onChange={(e) => setText(e.target.value)}
                className="h-11 w-full border-b border-line bg-transparent px-4 text-sm outline-none placeholder:text-muted"
              />
            </Form>
            <div className="scroll-pane max-h-72 py-1">
              {shown.map((p) => (
                <PlainButton
                  key={p.address}
                  onClick={() => pick(p.address)}
                  className="flex w-full items-center gap-3 px-4 py-1.5 text-left outline-none hover:bg-hover focus-visible:bg-hover"
                >
                  <Avatar name={displayName(p)} size="sm" />
                  <span className="min-w-0">
                    <span className="block truncate text-sm">{displayName(p)}</span>
                    <span className="block truncate text-xs text-muted">{p.address}</span>
                  </span>
                  {current?.toLowerCase() === p.address.toLowerCase() && <Check className="ml-auto size-4 shrink-0 text-accent" />}
                </PlainButton>
              ))}
              {shown.length === 0 && (
                <p className="px-4 py-2 text-sm text-muted">{typed ? `Press Enter to search for “${text.trim()}”.` : "Type a name or address."}</p>
              )}
            </div>
            {current && (
              <div className="flex justify-end border-t border-line px-2 py-1.5">
                <Button variant="ghost" size="sm" onClick={() => pick(null)}>
                  Clear
                </Button>
              </div>
            )}
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}

/** Any time: Gmail's Older than choices, or a range of days. */
function DateChip({ query, apply }: { query: string; apply: (q: string) => void }) {
  const filter = dateFilter(query);
  const [custom, setCustom] = useState(false);
  const current = filter.kind === "preset" ? filter.value : filter.kind === "any" ? "any" : "custom";
  return (
    <>
      <Menu
        trigger={
          <MenuTrigger className={chipClass(filter.kind !== "any")}>
            <span className="max-w-64 truncate">{dateLabel(filter)}</span>
            <CaretDown className="-mr-1.5 size-5 text-muted" />
          </MenuTrigger>
        }
      >
        <MenuRadioGroup value={current} onValueChange={(v) => apply(editQuery(query, withOps(DATE_OPS), v === "any" ? [] : [v]))}>
          <MenuRadioItem value="any">Any time</MenuRadioItem>
          {DATE_PRESETS.map((p) => (
            <MenuRadioItem key={p.value} value={p.value}>
              {p.label}
            </MenuRadioItem>
          ))}
        </MenuRadioGroup>
        {/* An item rather than a choice, so it opens the range again while one is set. */}
        <MenuItem onClick={() => setCustom(true)}>
          <span className="flex w-4 shrink-0">{current === "custom" && <Check className="size-4" />}</span>
          Custom range…
        </MenuItem>
      </Menu>
      <DateRangeDialog
        open={custom}
        onClose={() => setCustom(false)}
        initial={filter.kind === "range" ? filter : {}}
        onApply={(from, to) => {
          setCustom(false);
          apply(withDateRange(query, from, to));
        }}
      />
    </>
  );
}

const dayFormat = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", year: "numeric" });
const showDay = (iso: string) => dayFormat.format(new Date(`${iso}T00:00:00`));

function dateLabel(filter: DateFilter): string {
  switch (filter.kind) {
    case "any":
      return "Any time";
    case "preset":
      return filter.label;
    case "range":
      if (filter.from && filter.to) return filter.from === filter.to ? showDay(filter.from) : `${showDay(filter.from)} – ${showDay(filter.to)}`;
      return filter.from ? `Since ${showDay(filter.from)}` : `Until ${showDay(filter.to!)}`;
    default:
      return "Custom range";
  }
}

function DateRangeDialog({
  open,
  onClose,
  initial,
  onApply,
}: {
  open: boolean;
  onClose: () => void;
  initial: { from?: string; to?: string };
  onApply: (from: string | undefined, to: string | undefined) => void;
}) {
  const [range, setRange] = useState(initial);
  const [shownFor, setShownFor] = useState(false);
  // Each time it opens, it starts from the range the query has.
  if (open !== shownFor) {
    setShownFor(open);
    if (open) setRange(initial);
  }
  const from = range.from || undefined;
  const to = range.to || undefined;
  const submit = () => (from && to && from > to ? onApply(to, from) : onApply(from, to));
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="Custom range"
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" disabled={!from && !to} onClick={submit}>
            Search
          </Button>
        </>
      }
    >
      <Form className="grid gap-4 sm:grid-cols-2" onSubmit={() => (from || to) && submit()}>
        <Field label="From" hint="Leave empty for no start.">
          <Input type="date" value={range.from ?? ""} max={to} onChange={(e) => setRange({ ...range, from: e.target.value })} />
        </Field>
        <Field label="To" hint="This day is included.">
          <Input type="date" value={range.to ?? ""} min={from} onChange={(e) => setRange({ ...range, to: e.target.value })} />
        </Field>
      </Form>
    </Dialog>
  );
}

/** The addresses in `list`, each once, those seen most first. */
function rank(list: (EmailAddress | null | undefined)[]): EmailAddress[] {
  const seen = new Map<string, { person: EmailAddress; count: number }>();
  for (const a of list) {
    if (!a?.address) continue;
    const key = a.address.toLowerCase();
    const had = seen.get(key);
    if (had) {
      had.count++;
      if (!had.person.name && a.name) had.person = { name: a.name, address: a.address };
    } else seen.set(key, { person: { name: a.name, address: a.address }, count: 1 });
  }
  return [...seen.values()].sort((a, b) => b.count - a.count).map((s) => s.person);
}

const senders = (messages: MessageSummary[]) => rank(messages.flatMap((m) => m.conversation?.senders ?? [m.from]));
const recipients = (messages: MessageSummary[]) => rank(messages.flatMap((m) => m.to));
