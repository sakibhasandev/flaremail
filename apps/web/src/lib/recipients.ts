// Suggesting recipients in a To, Cc or Bcc field, which holds addresses as text
// separated by commas or semicolons (parseAddressInput in format.ts): which one is
// being typed, who matches it, and the field once a suggestion is picked.

import { contactMatches, type Contact, type EmailAddress } from "@flaremail/api";
import { formatAddress, parseAddressInput } from "./format";

/** Where one recipient in a field starts and ends, and its text. */
export interface RecipientSpan {
  start: number;
  end: number;
  text: string;
}

/** The recipient the caret is in: the text between the separators around it, outside quotes and angle brackets. */
export function recipientAt(value: string, caret: number): RecipientSpan {
  let start = 0;
  let end = value.length;
  let quoted = false;
  let angle = false;
  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    if (ch === '"') quoted = !quoted;
    else if (ch === "<" && !quoted) angle = true;
    else if (ch === ">" && !quoted) angle = false;
    else if ((ch === "," || ch === ";" || ch === "\n") && !quoted && !angle) {
      if (i < caret) start = i + 1;
      else {
        end = i;
        break;
      }
    }
  }
  return { start, end, text: value.slice(start, end) };
}

/** What to look up for a recipient being typed; nothing once it is written out as `Name <address>`. */
export function recipientQuery(span: RecipientSpan): string {
  return span.text.includes("<") ? "" : span.text.trim();
}

/**
 * The contacts to suggest for `query`, best first: from `best` (the mailbox's best
 * contacts, in order), then from `more` (the server's answer for the query, if it was
 * asked), leaving out the addresses the field already has.
 */
export function suggestRecipients(query: string, best: Contact[], more: Contact[], field: string, span: RecipientSpan, limit: number): Contact[] {
  if (!query) return [];
  const others = field.slice(0, span.start) + field.slice(span.end);
  const taken = new Set(parseAddressInput(others).addresses.map((a) => a.address.toLowerCase()));
  const out: Contact[] = [];
  for (const c of [...best, ...more]) {
    if (out.length >= limit) break;
    if (taken.has(c.address) || !contactMatches(c, query)) continue;
    taken.add(c.address);
    out.push(c);
  }
  return out;
}

/** The field with the recipient in `span` replaced by `pick`, and where the caret goes: after it, ready for the next. */
export function insertRecipient(field: string, span: RecipientSpan, pick: EmailAddress): { value: string; caret: number } {
  const before = field.slice(0, span.start).trimEnd();
  const lead = before ? `${before} ` : "";
  const text = formatAddress(pick);
  const after = field.slice(span.end);
  // Picked between other recipients, the separator after it is already there.
  if (after.trim()) return { value: `${lead}${text}${after}`, caret: lead.length + text.length };
  const value = `${lead}${text}, `;
  return { value, caret: value.length };
}
