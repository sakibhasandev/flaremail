// Sorts mail into Gmail-style categories, so the inbox can show social
// networks, promotions, automated updates, mailing lists and receipts apart
// from personal mail. It reads only the header, once, when a message is
// stored. Mail that fits no category, such as a message from a person, has
// none, and the web inbox shows it under Primary.

import type { Category } from "@flaremail/api";
import { parseHeaderFields, type HeaderField } from "./mime";

/** Social networks, matched against the sender's domain and its parents. */
const SOCIAL_DOMAINS = new Set([
  "facebook.com",
  "facebookmail.com",
  "instagram.com",
  "linkedin.com",
  "twitter.com",
  "x.com",
  "pinterest.com",
  "reddit.com",
  "redditmail.com",
  "tiktok.com",
  "youtube.com",
  "discord.com",
  "discordapp.com",
  "meetup.com",
  "nextdoor.com",
  "quora.com",
  "tumblr.com",
  "snapchat.com",
  "threads.net",
  "bsky.app",
  "strava.com",
  "goodreads.com",
]);

/** Senders whose local part says a program, not a person, wrote the message. */
const AUTOMATED_SENDER = /^(no[-_.]?reply|do[-_.]?not[-_.]?reply|notifications?|notify|alerts?|newsletters?|news|digest|updates?|mailer)\b/i;

const PURCHASE_SUBJECT =
  /\b(your order|order (confirmation|confirmed|received|number|#)|order has (shipped|been delivered)|receipt|invoice|payment (received|confirmation)|purchase confirmation|shipping confirmation|has shipped|out for delivery|refund)\b/i;

const PROMOTION_SUBJECT =
  /(\d+\s?% off|\bsale\b|\bdeals?\b|\bdiscount|\bcoupon|\bpromo|free shipping|limited time|black friday|cyber monday|new arrivals|\bsave \$?\d+|\boffer\b|last chance)/i;

/** Headers that bulk-mail services add to marketing campaigns. */
const CAMPAIGN_HEADER = /^(x-mc-user|x-mailchimp-|x-campaign|x-campaignid|x-csa-complaints|x-klaviyo-|x-hs-|x-marketo-|x-sfmc-)/i;
const CAMPAIGN_MAILER = /(mailchimp|klaviyo|sendinblue|brevo|hubspot|marketo|exacttarget|salesforce marketing|constant contact|campaign monitor|mailerlite|convertkit)/i;

interface CategoryInput {
  /** The message's header block, as stored. */
  header: string;
  /** The From address. */
  from: string | null;
  subject: string;
}

/** A header field's trimmed value by its lowercase name, or null. */
type HeaderLookup = (name: string) => string | null;

export function categorize(input: CategoryInput): Category | null {
  const fields = parseHeaderFields(input.header);
  const get: HeaderLookup = (name) => fields.find((f) => f.name.toLowerCase() === name)?.value.trim() ?? null;
  const { local, domain } = splitSender(input.from);

  if (isSocial(domain)) return "social";
  if (isDiscussionList(get)) return "forums";

  const autoSubmitted = (get("auto-submitted") ?? "no").toLowerCase();
  // Out-of-office replies and bounce reports come from programs, but they are about mail you sent.
  if (autoSubmitted.startsWith("auto-replied") || local === "mailer-daemon" || local === "postmaster") return null;
  const campaign = isCampaign(fields, get);
  if (!isAutomated(local, autoSubmitted, get) && !campaign) return null;

  if (PURCHASE_SUBJECT.test(input.subject)) return "purchases";
  if (campaign || PROMOTION_SUBJECT.test(input.subject)) return "promotions";
  return "updates";
}

/** The From address's local part and domain, lowercased. An address without a domain is all local part. */
function splitSender(address: string | null): { local: string; domain: string } {
  const from = (address ?? "").toLowerCase();
  const at = from.lastIndexOf("@");
  return at > 0 ? { local: from.slice(0, at), domain: from.slice(at + 1) } : { local: from, domain: "" };
}

/** A discussion list lets members post to it; a newsletter only sends. */
function isDiscussionList(get: HeaderLookup): boolean {
  const listPost = get("list-post");
  return Boolean((listPost && !/^no\b/i.test(listPost)) || get("x-google-group-id") || get("mailing-list"));
}

/** Whether a bulk-mail service sent the message as part of a marketing campaign. */
function isCampaign(fields: HeaderField[], get: HeaderLookup): boolean {
  return fields.some((f) => CAMPAIGN_HEADER.test(f.name)) || CAMPAIGN_MAILER.test(get("x-mailer") ?? "");
}

/** Whether a program sent the message, by its sender's local part, its Auto-Submitted or Precedence, or an unsubscribe link. */
function isAutomated(local: string, autoSubmitted: string, get: HeaderLookup): boolean {
  const precedence = (get("precedence") ?? "").toLowerCase();
  const unsubscribe = get("list-unsubscribe");
  return AUTOMATED_SENDER.test(local) || autoSubmitted.startsWith("auto-generated") || precedence === "bulk" || precedence === "list" || Boolean(unsubscribe);
}

function isSocial(domain: string): boolean {
  for (let d = domain; d.includes("."); d = d.slice(d.indexOf(".") + 1)) {
    if (SOCIAL_DOMAINS.has(d)) return true;
  }
  return false;
}
