// Gmail's Unsubscribe, shared by the reader and the hover button on list rows.
// flaremail asks the sender itself when it can (one-click, or an email); otherwise
// the sender only has a page, which opens in a new tab.

import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { MessageDetail, UnsubscribeOption, UnsubscribeResult } from "@flaremail/api";
import { api } from "../lib/api";
import { keys, mbPath } from "../lib/queries";
import { useConfirm, useToast } from "./ui";

/** The reader's fuller view, as the option a list row gets from the header: in the order the server tries. */
export function detailOption(info: MessageDetail["unsubscribe"]): UnsubscribeOption | undefined {
  if (!info) return undefined;
  if (info.one_click) return { method: "one_click" };
  if (info.mailto) return { method: "email" };
  return info.url ? { method: "website", url: info.url } : undefined;
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return url;
  }
}

export function useUnsubscribe(mailboxId: string) {
  const confirm = useConfirm();
  const toast = useToast();
  const qc = useQueryClient();
  const mutation = useMutation({
    mutationFn: (id: string) => api<UnsubscribeResult>(`${mbPath(mailboxId)}/messages/${id}/unsubscribe`, { method: "POST" }),
  });
  const openPage = (url: string) => window.open(url, "_blank", "noopener,noreferrer");

  const run = async (id: string, sender: string, option: UnsubscribeOption) => {
    const pageOnly = option.method === "website";
    const ok = await confirm({
      title: `Unsubscribe from ${sender}?`,
      description: pageOnly
        ? `${sender} handles this on its website, ${hostOf(option.url ?? "")}, which opens in a new tab.`
        : `flaremail will ask ${sender} to stop sending mail to this address. It can take a few days for the messages to stop.`,
      confirmLabel: pageOnly ? "Go to website" : "Unsubscribe",
    });
    if (!ok) return;
    if (pageOnly && option.url) {
      openPage(option.url);
      return;
    }
    try {
      const result = await mutation.mutateAsync(id);
      if (result.method === "website" && result.url) {
        const url = result.url;
        toast.info(`${sender} did not take the request. Finish on its website.`, { label: "Open website", run: () => openPage(url) });
        return;
      }
      toast.info(`Unsubscribed from ${sender}.`);
      void qc.invalidateQueries({ queryKey: keys.message(mailboxId, id) });
      void qc.invalidateQueries({ queryKey: keys.messages(mailboxId) });
    } catch (err) {
      toast.error(err);
    }
  };

  return { run, pendingId: mutation.isPending ? mutation.variables : undefined };
}
