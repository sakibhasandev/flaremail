// What is doubtful about a message, and how the reader says so.

import type { MessageDetail, SenderRule, SpamFilterResult, SpamVerdict } from "@flaremail/api";
import { hasFlag } from "../../lib/format";

/** What the spam filter thought a message is, in a sentence: "it looks like phishing". */
export const LOOKS_LIKE: Record<Exclude<SpamVerdict, "legitimate">, string> = {
  spam: "it looks like spam",
  phishing: "it looks like phishing, an attempt to get passwords, codes or payment details",
  scam: "it looks like a scam",
};

/** The most likely of the spam filter's answers other than legitimate. */
export function likeliestThreat(spam: SpamFilterResult): Exclude<SpamVerdict, "legitimate"> {
  const kinds = ["phishing", "scam", "spam"] as const;
  return kinds.reduce((best, k) => (spam.probabilities[k] > spam.probabilities[best] ? k : best));
}

/** Whether a message failed the checks of the domain it claims to be from: DMARC, or SPF without a passing DKIM signature. */
export function failedSenderChecks(m: MessageDetail): boolean {
  const auth = m.authentication;
  return !!auth && (auth.dmarc === "fail" || (auth.spf === "fail" && auth.dkim !== "pass"));
}

/** Whether the spam filter doubted a message or sent it to Junk, and the reader has not since reported it not junk. */
export function spamFlagged(m: MessageDetail): boolean {
  const action = m.spam_filter?.action;
  return (action === "junk" || action === "warning") && !hasFlag(m.flags, "$NotJunk");
}

/** The sender list's rule for an address: one for the address itself wins over one for its domain. */
export function senderRuleFor(rules: SenderRule[] | undefined, address: string | undefined): SenderRule | undefined {
  if (!rules || !address) return undefined;
  const a = address.toLowerCase();
  return rules.find((r) => r.pattern === a) ?? rules.find((r) => r.pattern === a.slice(a.lastIndexOf("@")));
}

/** The spam filter's answers, most likely first, as "82% phishing, 7% scam, …". */
export function spamScores(spam: SpamFilterResult): string {
  return (Object.entries(spam.probabilities) as [SpamVerdict, number][])
    .sort((a, b) => b[1] - a[1])
    .map(([v, p]) => `${Math.round(p * 100)}% ${v}`)
    .join(", ");
}

/** Why a message is in Junk, as far as flaremail can tell, in the order delivery decides. */
export function junkReason(m: MessageDetail, rule: SenderRule | undefined): string {
  if (m.spam_filter?.action === "junk") return `The spam filter found that ${LOOKS_LIKE[likeliestThreat(m.spam_filter)]}.`;
  if (rule?.action === "block") return `You sent mail from ${rule.pattern} to Junk.`;
  const auth = m.authentication;
  if (auth?.dmarc === "fail") return "It failed the DMARC check of the domain it claims to be from, so it may be forged.";
  if ((auth?.spf === "fail" || auth?.spf === "softfail") && auth.dkim !== "pass") {
    return "Its sender could not be verified: it failed SPF and has no valid DKIM signature.";
  }
  return "It was moved here, or imported from another provider's spam folder.";
}
