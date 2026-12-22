// Setup: an address at the chosen domain, typed without the domain.

import { isLocalPart } from "../../lib/onboarding";
import { Field, PlainInput } from "../ui";

/** An input inside a bordered box that also holds fixed text, such as "@example.com". */
export const INLINE_INPUT = "h-8.5 min-w-0 flex-1 bg-transparent px-2.5 text-sm text-fg placeholder:text-faint focus:outline-none";

export function AddressField({ label, domain, value, onChange }: { label: string; domain: string; value: string; onChange: (v: string) => void }) {
  return (
    <Field label={label} error={value && !isLocalPart(value) ? "Use letters, digits, dots, hyphens and underscores." : undefined}>
      <div className="flex items-center rounded-md border border-line-strong bg-surface focus-within:border-accent">
        <PlainInput
          value={value}
          onChange={(e) => onChange(e.target.value.trim().toLowerCase())}
          placeholder="name"
          className={INLINE_INPUT}
        />
        <span className="shrink-0 pr-2.5 text-sm text-muted">@{domain}</span>
      </div>
    </Field>
  );
}
