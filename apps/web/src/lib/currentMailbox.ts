import { useParams } from "@tanstack/react-router";
import { useSuspenseQuery } from "@tanstack/react-query";
import type { Mailbox } from "@flaremail/api";
import { meQuery } from "./queries";
import { lastMailbox } from "./prefs";

/** The mailbox open, or away from its pages (admin) the one last opened. None for people without one. */
export function useCurrentMailbox(): Mailbox | undefined {
  const { data: me } = useSuspenseQuery(meQuery);
  const routeMailbox = useParams({ strict: false }).mailboxId;
  return me.mailboxes.find((m) => m.id === (routeMailbox ?? lastMailbox.get())) ?? me.mailboxes[0];
}
