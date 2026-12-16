// The AI features a mailbox can have (docs/ai-features.md). Admins turn them on, in
// Admin → Mailboxes and, for new mailboxes, Admin → Defaults, because Workers AI is billed
// to the deployment's Cloudflare account. Settings → AI shows people what is on.

import { useId, type ComponentType } from "react";
import type { MailboxAiSettings } from "@flaremail/api";
import { Inbox, MessagesSquare, Passcode, PenLine, Search, ShieldAlert, Sparkles } from "./icons";
import { cx, Switch } from "./ui";

export interface AiFeature {
  key: keyof MailboxAiSettings;
  title: string;
  icon: ComponentType<{ className?: string }>;
  /** What it does and costs, in a sentence or two, for the admin deciding. */
  summary: string;
}

export const AI_FEATURES: AiFeature[] = [
  {
    key: "spam_filter",
    title: "Spam and phishing filter",
    icon: ShieldAlert,
    summary:
      "Checks new mail from senders the mailbox does not know, moves clear junk to Junk, and warns about doubtful mail. Mail people move into or out of Junk is kept to learn from. About $0.02 to $0.04 per 1,000 messages checked.",
  },
  {
    key: "smart_tabs",
    title: "Smart inbox tabs",
    icon: Inbox,
    summary:
      "Sorts new mail from senders the mailbox does not know into Promotions, Social, Updates, Forums or Purchases when the header alone does not say. About $0.02 per 1,000 messages sorted, or $0.01 with the spam filter on.",
  },
  {
    key: "key_details",
    title: "Key details",
    icon: Passcode,
    summary:
      "Finds sign-in codes, tracking numbers and amounts paid or owed in new mail, for a copy button in the list and a card above the message. Codes and tracking numbers usually need no model; for the rest, about $0.07 to $0.17 per 1,000 messages read.",
  },
  {
    key: "summaries",
    title: "Conversation summaries",
    icon: Sparkles,
    summary:
      "Summarizes a conversation in a few bullets when someone clicks Summarize, and keeps the summary until the conversation changes. About $0.10 to $0.80 per 1,000 summaries, by length.",
  },
  {
    key: "writing_help",
    title: "Writing help",
    icon: PenLine,
    summary:
      "Suggests short replies under messages people open, and drafts or rewrites what they write when they ask. Nothing is sent without them. About $0.05 to $0.20 per 1,000 messages opened, and as much per 1,000 rewrites.",
  },
  {
    key: "semantic_search",
    title: "Search by meaning",
    icon: Search,
    summary:
      "Finds mail by what it is about, such as \u201cthe plumber\u2019s quote\u201d, and lists the best matches first. Keeps a Vectorize index of the mailbox\u2019s own, which needs Vectorize: Edit on the API token. About $0.001 per 1,000 messages added; Vectorize includes about 100,000 messages a month, then about $0.55 a month per 100,000 kept.",
  },
  {
    key: "assistant",
    title: "Ask your inbox",
    icon: MessagesSquare,
    summary:
      "A chat beside the inbox that answers questions about the mailbox\u2019s mail, such as when the plumber is coming, by searching and reading it, with links to the messages it used. It can only read. Works best with search by meaning on. About $0.40 to $1 per 1,000 questions, by how much mail each reads.",
  },
];

/** A switch for each AI feature, with what it does and costs. Callers give the list its frame. */
export function AiSwitches({
  value,
  onChange,
  className,
}: {
  value: MailboxAiSettings;
  onChange: (value: MailboxAiSettings) => void;
  className?: string;
}) {
  return (
    <ul className={cx("flex flex-col divide-y divide-line", className)}>
      {AI_FEATURES.map((f) => (
        <AiSwitch key={f.key} feature={f} checked={value[f.key]} onChange={(on) => onChange({ ...value, [f.key]: on })} />
      ))}
    </ul>
  );
}

function AiSwitch({ feature, checked, onChange }: { feature: AiFeature; checked: boolean; onChange: (on: boolean) => void }) {
  const id = useId();
  return (
    <li className="flex items-start gap-3 px-3 py-2.5">
      <feature.icon className="mt-0.5 size-4 shrink-0 text-muted" />
      <div className="min-w-0 flex-1">
        <p id={id} className="text-sm font-medium">
          {feature.title}
        </p>
        <p className="mt-0.5 text-xs leading-relaxed text-muted">{feature.summary}</p>
      </div>
      <Switch aria-labelledby={id} checked={checked} onCheckedChange={onChange} className="mt-0.5" />
    </li>
  );
}
