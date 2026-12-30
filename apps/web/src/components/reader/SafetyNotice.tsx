// The notice over a message that is junk, doubtful or from a blocked sender.

import type { ReactNode } from "react";
import { Link } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, Info } from "../icons";
import type { MessageDetail } from "@flaremail/api";
import { mbPath, messageQuery, sendersQuery } from "../../lib/queries";
import { api } from "../../lib/api";
import { cx, IconButton, PlainButton, useToast } from "../ui";
import { junkReason, likeliestThreat, LOOKS_LIKE, senderRuleFor, spamFlagged, spamScores } from "./safety";

/**
 * Gmail's box above a message: in Junk, why it is there and a way out; elsewhere, the spam
 * filter's warning on a doubtful message, until its sender is allowed.
 */
export function SafetyNotice({
  mailboxId,
  message: m,
  inJunk,
  onNotJunk,
  onJunk,
}: {
  mailboxId: string;
  message: MessageDetail;
  inJunk: boolean;
  onNotJunk: () => void;
  onJunk: () => void;
}) {
  const spam = m.spam_filter;
  // Outside Junk: a doubtful message, or one the filter sent to Junk that was moved out by hand.
  const warn = !inJunk && spam !== null && spamFlagged(m);
  const senders = useQuery({ ...sendersQuery(mailboxId), enabled: inJunk || warn });
  const rule = senderRuleFor(senders.data, m.from?.address);
  const qc = useQueryClient();
  const toast = useToast();
  const allow = useMutation({
    mutationFn: async (pattern: string) => {
      await api(`${mbPath(mailboxId)}/senders`, { method: "POST", body: { pattern, action: "allow" } });
      // Tells mail apps (RFC 5788), and the spam filter's examples, that it is good mail.
      await api(`${mbPath(mailboxId)}/messages/batch`, {
        method: "POST",
        body: { ids: [m.id], action: "flags", flags: { add: ["$NotJunk"] } },
      });
    },
    onSuccess: (_d, pattern) => {
      toast.info(`Mail from ${pattern} will skip Junk and the spam filter.`);
      void qc.invalidateQueries({ queryKey: sendersQuery(mailboxId).queryKey });
      void qc.invalidateQueries({ queryKey: messageQuery(mailboxId, m.id).queryKey });
    },
    onError: (err) => toast.error(err),
  });

  if (inJunk) {
    const byFilter = spam?.action === "junk";
    return (
      <Banner
        tone="neutral"
        lead="Why is this message in Junk?"
        text={junkReason(m, rule)}
        info={
          byFilter
            ? { label: `Spam filter: ${spamScores(spam)}. Open AI settings.`, to: "/$mailboxId/settings/ai" }
            : { label: "Sender lists decide whose mail always or never goes to Junk. Open sender lists.", to: "/$mailboxId/settings/filters", hash: "senders" }
        }
        mailboxId={mailboxId}
      >
        <BannerButton onClick={onNotJunk}>Report not junk</BannerButton>
      </Banner>
    );
  }
  if (!warn || rule?.action === "allow") return null;
  const address = m.from?.address;
  return (
    <Banner
      tone="warn"
      lead="Be careful with this message."
      text={`The spam filter thinks ${LOOKS_LIKE[likeliestThreat(spam)]}. Avoid following its links, opening its attachments or replying with personal information unless you know the sender.`}
      info={{ label: `Spam filter: ${spamScores(spam)}. Open AI settings.`, to: "/$mailboxId/settings/ai" }}
      mailboxId={mailboxId}
    >
      <BannerButton onClick={onJunk}>Report spam</BannerButton>
      {address && (
        <BannerButton busy={allow.isPending} onClick={() => allow.mutate(address.toLowerCase())}>
          Looks safe
        </BannerButton>
      )}
    </Banner>
  );
}

const BANNER_TONES = {
  neutral: "bg-hover text-fg",
  warn: "bg-warn-soft text-fg",
};

/** A box above a message, as Gmail shows on spam: a bold lead-in, what it means, buttons, and an (i) that opens the settings behind it. */
function Banner({
  tone,
  lead,
  text,
  info,
  mailboxId,
  children,
}: {
  tone: keyof typeof BANNER_TONES;
  lead: string;
  text: string;
  info: { label: string; to: "/$mailboxId/settings/ai" | "/$mailboxId/settings/filters"; hash?: string };
  mailboxId: string;
  children: ReactNode;
}) {
  return (
    <div role="note" className={cx("mb-4 rounded-lg px-4 pt-3.5 pb-3 text-sm leading-relaxed sm:px-6 print:hidden", BANNER_TONES[tone])}>
      <p>
        <span className="font-semibold">{lead}</span> {text}
      </p>
      <div className="mt-3 flex items-center gap-2">
        {children}
        <IconButton
          round
          label={info.label}
          className="ml-auto text-fg"
          render={<Link to={info.to} params={{ mailboxId }} hash={info.hash} />}
        >
          <Info className="size-5" />
        </IconButton>
      </div>
    </div>
  );
}

function BannerButton({ busy, onClick, children }: { busy?: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <PlainButton
      onClick={onClick}
      disabled={busy}
      className="inline-flex h-9 items-center rounded border border-fg/70 px-4 text-sm font-medium transition-[background-color,scale] duration-150 ease-smooth hover:bg-fg/5 active:scale-[0.97] disabled:opacity-60"
    >
      {children}
    </PlainButton>
  );
}

/** The warning on a message that failed sender checks: it may not be from who it says. */
export function FailedChecksWarning({ message: m }: { message: MessageDetail }) {
  const auth = m.authentication;
  return (
    <div className="mb-3 flex items-start gap-2 rounded-md border border-danger/30 bg-danger-soft px-3 py-2 text-sm text-danger">
      <AlertTriangle className="mt-0.5 size-4 shrink-0" />
      <span>
        This message failed sender checks (SPF {auth?.spf ?? "none"}, DMARC {auth?.dmarc ?? "none"}). It may not be from{" "}
        {m.from?.address ?? "the sender it shows"}.
      </span>
    </div>
  );
}
