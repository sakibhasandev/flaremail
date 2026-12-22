// Taking a message out of Junk.

import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { MessageDetail } from "@flaremail/api";
import { mbPath, sendersQuery } from "../../lib/queries";
import { api } from "../../lib/api";
import { useToast } from "../ui";

/**
 * Not junk: allows the message's sender, so their mail skips Junk and the spam filter from
 * now on, then runs `move`, which takes the message back to the Inbox.
 */
export function useNotJunk(mailboxId: string, message: MessageDetail): (move: () => void) => void {
  const toast = useToast();
  const qc = useQueryClient();
  const allow = useMutation({
    mutationFn: (pattern: string) => api(`${mbPath(mailboxId)}/senders`, { method: "POST", body: { pattern, action: "allow" } }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: sendersQuery(mailboxId).queryKey }),
    onError: (err) => toast.error(err),
  });
  return (move) => {
    const address = message.from?.address;
    if (address) allow.mutate(address);
    move();
    toast.info(`Moved to Inbox. Mail from ${address ?? "this sender"} will skip Junk.`);
  };
}
