// A settings page about one of the signed-in person's mailboxes, chosen by
// ?mailbox= and otherwise their first, with a menu to switch when they have
// several. Sender lists and Import mail are such pages.

import type { ReactNode } from "react";
import { useSuspenseQuery } from "@tanstack/react-query";
import { meQuery } from "../lib/queries";
import { EmptyState, PageHeader, Select } from "./ui";

export const mailboxSearch = (s: Record<string, unknown>): { mailbox?: string } => ({
  mailbox: typeof s.mailbox === "string" ? s.mailbox : undefined,
});

export function MailboxPage({
  title,
  description,
  none,
  mailbox,
  onPick,
  children,
}: {
  title: string;
  description: ReactNode;
  /** What the page says to someone with no mailboxes. */
  none: string;
  /** The ?mailbox= ID. */
  mailbox: string | undefined;
  onPick: (mailboxId: string) => void;
  children: (mailboxId: string) => ReactNode;
}) {
  const { data: me } = useSuspenseQuery(meQuery);
  const mailboxId = me.mailboxes.find((m) => m.id === mailbox)?.id ?? me.mailboxes[0]?.id;
  if (!mailboxId) {
    return (
      <>
        <PageHeader title={title} />
        <EmptyState title="No mailboxes">{none}</EmptyState>
      </>
    );
  }
  return (
    <>
      <PageHeader
        title={title}
        description={description}
        actions={
          me.mailboxes.length > 1 && (
            <Select
              aria-label="Mailbox"
              className="w-64"
              value={mailboxId}
              onValueChange={onPick}
              items={me.mailboxes.map((m) => ({ value: m.id, label: m.addresses[0] ?? m.display_name }))}
            />
          )
        }
      />
      {children(mailboxId)}
    </>
  );
}
