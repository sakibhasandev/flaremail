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

export interface CategoryInput {
  /** The message's header block, as stored. */
  header: string;
  /** The From address. */
  from: string | null;
  subject: string;
}

export function categorize(input: CategoryInput): Category | null {
  const fields = parseHeaderFields(input.header);
  const get = (name: string) => fields.find((f) => f.name.toLowerCase() === name)?.value.trim() ?? null;
  const from = (input.from ?? "").toLowerCase();
  const at = from.lastIndexOf("@");
  const local = at > 0 ? from.slice(0, at) : from;
  const domain = at > 0 ? from.slice(at + 1) : "";

  if (isSocial(domain)) return "social";

  // A discussion list lets members post to it; a newsletter only sends.
  const listPost = get("list-post");
  if ((listPost && !/^no\b/i.test(listPost)) || get("x-google-group-id") || get("mailing-list")) return "forums";

  const autoSubmitted = (get("auto-submitted") ?? "no").toLowerCase();
  const precedence = (get("precedence") ?? "").toLowerCase();
  const unsubscribe = get("list-unsubscribe");
  const campaign = fields.some((f: HeaderField) => CAMPAIGN_HEADER.test(f.name)) || CAMPAIGN_MAILER.test(get("x-mailer") ?? "");
  // Out-of-office replies and bounce reports come from programs, but they are about mail you sent.
  if (autoSubmitted.startsWith("auto-replied") || local === "mailer-daemon" || local === "postmaster") return null;
  const automated =
    AUTOMATED_SENDER.test(local) || autoSubmitted.startsWith("auto-generated") || precedence === "bulk" || precedence === "list" || Boolean(unsubscribe) || campaign;
  if (!automated) return null;

  if (PURCHASE_SUBJECT.test(input.subject)) return "purchases";
  if (campaign || PROMOTION_SUBJECT.test(input.subject)) return "promotions";
  return "updates";
}

function isSocial(domain: string): boolean {
  for (let d = domain; d.includes("."); d = d.slice(d.indexOf(".") + 1)) {
    if (SOCIAL_DOMAINS.has(d)) return true;
  }
  return false;
}
