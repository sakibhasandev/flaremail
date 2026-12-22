// The message a reply or forward quotes.

import { Collapsible } from "@base-ui/react/collapsible";
import { PlainButton, Tip } from "../ui";
import { HtmlBody } from "../MessageBody";

/** The quoted original under a reply or forward, folded away behind a button, with a way to remove it. */
export function QuotedText({
  quote,
  forwarded,
  open,
  setOpen,
  image,
  onRemove,
}: {
  quote: string;
  forwarded: boolean;
  open: boolean;
  setOpen: (open: boolean) => void;
  image: (cid: string) => string | null;
  onRemove: () => void;
}) {
  const toggleLabel = open ? "Hide quoted text" : "Show quoted text";
  return (
    <Collapsible.Root open={open} onOpenChange={setOpen} className="px-4 pb-3">
      <div className="flex items-center gap-2">
        <Tip label={toggleLabel}>
          <Collapsible.Trigger
            className="rounded bg-subtle px-2 py-0.5 text-xs font-medium text-muted hover:bg-hover"
            aria-label={toggleLabel}
          >
            •••
          </Collapsible.Trigger>
        </Tip>
        {open && (
          <PlainButton className="text-xs text-muted hover:text-fg" onClick={onRemove}>
            {forwarded ? "Remove forwarded message" : "Remove quoted text"}
          </PlainButton>
        )}
      </div>
      <Collapsible.Panel className="mt-2 rounded-md border border-line p-2">
        <HtmlBody html={quote} allowRemote={false} cidUrl={image} foldQuote={false} />
      </Collapsible.Panel>
    </Collapsible.Root>
  );
}
