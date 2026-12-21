// Key details (docs/ai-features.md, 4.4): a sign-in code, a parcel's tracking number or
// an amount that the mailbox's key details found in a message as it arrived. A new code
// gets a copy button in the message list; the reading pane shows a card above the
// message, as Gmail does for a bill, and asks whether it is right.

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState, type ReactNode } from "react";
import {
  trackingUrl,
  type AmountDetail,
  type DetailsFeedback,
  type EmailAddress,
  type FolderRole,
  type KeyDetails,
  type MessageDetail,
  type MessageSummary,
} from "@flaremail/api";
import { api } from "../lib/api";
import { useArrival } from "../lib/motion";
import { keys, mbPath } from "../lib/queries";
import { Copy, ExternalLink, ThumbsDown, ThumbsUp } from "./icons";
import { IconButton, PlainButton, cx, useToast } from "./ui";

/** How long after it arrives a code is offered in the message list, since codes expire. */
const FRESH_CODE_MS = 15 * 60 * 1000;

/** Mail in Junk or Trash shows no details, even when it had some as it arrived. */
export function showsDetails(role: FolderRole | null | undefined): boolean {
  return role !== "junk" && role !== "trash";
}

/** A message's code, while it is new enough to offer in the list. */
export function freshCode(m: MessageSummary, now = Date.now()): string | null {
  const code = m.details?.code;
  return code && now - m.received_at < FRESH_CODE_MS ? code.value : null;
}

const CARRIER_NAMES = { ups: "UPS", usps: "USPS", fedex: "FedEx", dhl: "DHL", royal_mail: "Royal Mail" } as const;

/** The carrier's own page for a message's tracking number, when flaremail knows the carrier. */
export function trackingLink(details: KeyDetails | undefined): { url: string; carrier: string } | null {
  const t = details?.tracking;
  return t?.carrier ? { url: trackingUrl(t.carrier, t.number), carrier: CARRIER_NAMES[t.carrier] } : null;
}

/** Copies text, and says so. */
export function useCopy(): (text: string, what: string) => void {
  const toast = useToast();
  return (text, what) =>
    void navigator.clipboard.writeText(text).then(
      () => toast.info(`${what} copied`),
      (err: unknown) => toast.error(err),
    );
}

const AMOUNT_TITLES: Record<NonNullable<AmountDetail["kind"]> | "total", string> = {
  paid: "Receipt",
  due: "Bill",
  refund: "Refund",
  total: "Amount",
};

/** Who a detail is from, for the card's titles: the sender's name, or its domain. */
function senderName(from: EmailAddress | null): string {
  return from?.name?.trim() || from?.address.split("@")[1] || "the sender";
}

const PILL =
  "inline-flex h-9 items-center gap-1.5 rounded-full px-5 text-sm font-medium whitespace-nowrap transition-[background-color,scale] duration-150 ease-smooth active:scale-[0.97]";
const PILL_PRIMARY = cx(PILL, "bg-accent text-accent-fg hover:bg-accent-hover");
const PILL_SECONDARY = cx(PILL, "border border-line-strong text-accent hover:bg-hover");

/**
 * The card above a message, as Gmail shows one for a bill: what each detail is, the detail
 * in large type, and a way to copy or follow it. Under it, thumbs up and down for whether
 * it is right; down removes it. Details the model found say so there too.
 */
export function KeyDetailsCard({ mailboxId, message: m, details }: { mailboxId: string; message: MessageDetail; details: KeyDetails }) {
  const copy = useCopy();
  const toast = useToast();
  const qc = useQueryClient();
  const [said, setSaid] = useState<DetailsFeedback | null>(null);
  const fade = useArrival();
  const feedback = useMutation({
    mutationFn: (value: DetailsFeedback) =>
      api(`${mbPath(mailboxId)}/messages/${encodeURIComponent(m.id)}`, { method: "PATCH", body: { details_feedback: value } }),
    onSuccess: (_d, value) => {
      setSaid(value);
      qc.setQueryData<MessageDetail>(keys.message(mailboxId, m.id), (d) =>
        d && (value === "wrong" ? { ...d, details: undefined, details_feedback: value } : { ...d, details_feedback: value }),
      );
      if (value === "wrong") toast.info("Removed. This message won't show it again.");
      void qc.invalidateQueries({ queryKey: keys.messages(mailboxId) });
    },
    onError: (err) => toast.error(err),
  });

  const { code, tracking, amount } = details;
  const sender = senderName(m.from);
  const link = trackingLink(details);
  const byModel = [code, tracking, amount].some((d) => d?.source === "model");
  return (
    <section aria-label="Key details" className={cx("mb-4 w-fit max-w-full print:hidden", fade && "animate-fade-in")}>
      <div className="flex flex-wrap gap-x-14 gap-y-6 rounded-2xl bg-accent-soft/50 px-5 py-4">
        {code && (
          <Detail title={`Code from ${sender}`} value={<span className="font-mono text-2xl tracking-[0.12em]">{code.value}</span>}>
            <PlainButton className={PILL_PRIMARY} onClick={() => copy(code.value, "Code")}>
              <Copy className="size-4" />
              Copy code
            </PlainButton>
          </Detail>
        )}
        {tracking && (
          <Detail title={link ? `${link.carrier} package` : `Package from ${sender}`} value={<span className="font-mono text-lg break-all">{tracking.number}</span>}>
            {link && (
              <a href={link.url} target="_blank" rel="noopener noreferrer" className={PILL_PRIMARY}>
                Track package
                <ExternalLink className="size-4" />
              </a>
            )}
            <PlainButton className={link ? PILL_SECONDARY : PILL_PRIMARY} onClick={() => copy(tracking.number, "Tracking number")}>
              <Copy className="size-4" />
              Copy number
            </PlainButton>
          </Detail>
        )}
        {amount && <Detail title={`${AMOUNT_TITLES[amount.kind ?? "total"]} from ${sender}`} value={<span className="text-xl">{amount.text}</span>} />}
      </div>
      {(byModel || said === "right" || !m.details_feedback) && (
        // w-0 min-w-full: the card alone sets the width, so it holds when Thanks replaces the thumbs.
        <div className="mt-1 flex min-h-9 w-0 min-w-full items-center gap-x-4 pl-1 text-xs text-muted">
          {byModel && <span className="min-w-0 flex-1">Found by AI in this email. AI can be wrong, so check before you act on it.</span>}
          {said === "right" ? (
            <span className="ml-auto pr-1">Thanks</span>
          ) : (
            !m.details_feedback && (
              <span className="ml-auto flex shrink-0 items-center gap-0.5">
                <IconButton round label="Yes, it's right" disabled={feedback.isPending} onClick={() => feedback.mutate("right")}>
                  <ThumbsUp className="size-4" />
                </IconButton>
                <IconButton round label="No, remove it" disabled={feedback.isPending} onClick={() => feedback.mutate("wrong")}>
                  <ThumbsDown className="size-4" />
                </IconButton>
              </span>
            )
          )}
        </div>
      )}
    </section>
  );
}

function Detail({ title, value, children }: { title: string; value: ReactNode; children?: ReactNode }) {
  return (
    <div className="min-w-0">
      <h3 className="text-sm font-semibold break-words">{title}</h3>
      <p className="mt-2.5 leading-tight font-medium">{value}</p>
      {children && <div className="mt-4 flex flex-wrap gap-2">{children}</div>}
    </div>
  );
}
