// Mail coming in: deliveries, which go to Junk, or to the Inbox and wherever the filters send
// them from there, and what is appended to a folder.

import { and, eq, inArray, lt, sql } from "drizzle-orm";
import type { AppendResult, MessageAi, SenderAction } from "@flaremail/api";
import { ApiError } from "../lib/errors";
import type { FilterRules } from "./filter-rules";
import { applyFlagChange } from "./flags";
import type { Folders } from "./folders";
import { deliveries, messages, outboundRecipients, outboundRefs } from "./schema";
import { search } from "./search";
import type { SearchIndexFeed } from "./search-index";
import type { SenderRules } from "./sender-rules";
import { DAY, type MailboxStore } from "./store";
import type { AppendInput, ArrivalCheckInput, ArrivalQuestions, DeliverInput, DeliverResult } from "./types";
import type { MessageWriter } from "./writer";

const DELIVERY_KEY_TTL = 14 * DAY;

/** Whether a sender rule or failed authentication sends a delivery to Junk, whatever the spam filter says. */
function decidedJunk(rule: SenderAction | null, junk: DeliverInput["junk"]): boolean {
  // An allow rule trusts a sender, not mail forged in its name: a DMARC failure stays in Junk.
  return rule === "block" || (junk.junk && (rule !== "allow" || junk.dmarc_failed));
}

/** Where a delivery goes, Inbox or Junk, with which flags, and what it keeps of the AI features' answers. */
function deliveryPlacement(rule: SenderAction | null, input: DeliverInput): { junk: boolean; flags: string[]; ai: MessageAi | null } {
  const decided = decidedJunk(rule, input.junk);
  // The spam filter only adds caution where neither a sender list nor authentication decided.
  const spam = rule === null && !input.junk.junk ? input.spam : undefined;
  const tab = decided ? undefined : input.tab;
  const junk = decided || spam?.action === "junk";
  // Key details make mail easier to act on, so mail that is junk or doubted gets none.
  const details = junk || spam?.action === "warning" ? undefined : input.details;
  const flags = junk ? ["$Junk"] : [];
  if (spam?.action === "junk" && spam.verdict === "phishing") flags.push("$Phishing");
  return { junk, flags, ai: keptAi({ spam, tab, details }) };
}

/** The AI features' answers that a message keeps, or null when there are none. */
function keptAi({ spam, tab, details }: Pick<MessageAi, "spam" | "tab" | "details">): MessageAi | null {
  return spam || tab || details ? { ...(spam && { spam }), ...(tab && { tab }), ...(details && { details }) } : null;
}

/**
 * Mail providers whose addresses anyone can have. Sharing such a domain with someone the
 * mailbox wrote to says nothing about who is writing.
 */
const PUBLIC_MAIL_DOMAINS = new Set([
  "gmail.com", "googlemail.com", "outlook.com", "hotmail.com", "live.com", "msn.com", "yahoo.com", "ymail.com", "aol.com", "icloud.com",
  "me.com", "mac.com", "proton.me", "protonmail.com", "gmx.com", "gmx.net", "gmx.de", "web.de", "mail.com", "yandex.com", "yandex.ru",
  "mail.ru", "qq.com", "163.com", "zoho.com", "fastmail.com",
]);

/** The addresses in a search entry's "name address" words, in lower case. */
function addressesIn(words: string): string[] {
  return words
    .toLowerCase()
    .split(/\s+/)
    .filter((w) => w.includes("@"));
}

/**
 * Whether mail sent to `recipients` was written to `sender`, or to someone at the sender's
 * domain when that is an organization's own. True when the recipients are not known, since
 * then it cannot be told.
 */
function wroteTo(sender: string | null, recipients: string[]): boolean {
  if (recipients.length === 0) return true;
  if (!sender) return false;
  if (recipients.includes(sender)) return true;
  const domain = sender.slice(sender.lastIndexOf("@") + 1);
  return !PUBLIC_MAIL_DOMAINS.has(domain) && recipients.some((r) => r.endsWith(`@${domain}`));
}

/** Stores deliveries and appended messages. */
export class Arrivals {
  private readonly db: MailboxStore["db"];

  constructor(
    private readonly store: MailboxStore,
    private readonly folders: Folders,
    private readonly senders: SenderRules,
    private readonly filters: FilterRules,
    private readonly writer: MessageWriter,
    private readonly meaning: SearchIndexFeed,
  ) {
    this.db = store.db;
  }

  /** Whether a delivery with this key was already stored. */
  hasDelivery(key: string): boolean {
    return this.db.select({ one: sql`1` }).from(deliveries).where(eq(deliveries.key, key)).get() !== undefined;
  }

  /** Whether the mailbox has sent mail to an address: through flaremail, or as mail in Sent, such as a mail app's copy or imported mail. */
  private hasWrittenTo(address: string): boolean {
    const sent = this.db
      .select({ one: sql`1` })
      .from(outboundRecipients)
      .where(eq(outboundRecipients.address, address))
      .limit(1)
      .get();
    if (sent) return true;
    // The search index's recipients column holds each message's To, Cc and Bcc, as "name address" words.
    const words = address.split(/[^\p{L}\p{N}_]+/u).filter(Boolean);
    if (words.length === 0) return false;
    const phrase = `recipients : (${words.map((w) => `"${w.replace(/"/g, '""')}"`).join(" + ")})`;
    const hit = this.db
      .select({ one: sql`1` })
      .from(search)
      .innerJoin(messages, eq(messages.seq, search.rowid))
      .where(
        and(
          sql`${search} MATCH ${phrase}`,
          inArray(messages.folder_id, this.folders.withRoles(["sent"])),
          sql`instr(' ' || lower(${search.recipients}) || ' ', ${` ${address} `}) > 0`,
        ),
      )
      .limit(1)
      .get();
    return hit !== undefined;
  }

  /**
   * Whether In-Reply-To or References names a message the mailbox sent to the sender, or to
   * someone at the sender's own domain, as when a colleague of the person written to answers.
   * Naming the message is not enough: its Message-ID is in every copy of it, so anyone who has
   * seen one, in a forward or a list's archive, could cite it to pass as a reply. A message
   * whose recipients the mailbox does not keep counts as before.
   */
  private repliesToOwnMail(sender: string | null, refs: string[]): boolean {
    const ids = [...new Set(refs.filter(Boolean))].slice(-21);
    if (ids.length === 0) return false;
    // The search index's recipients column holds each message's To, Cc and Bcc, as "name address" words.
    const inSent = this.db
      .select({ recipients: search.recipients })
      .from(messages)
      .leftJoin(search, eq(search.rowid, messages.seq))
      .where(and(inArray(messages.message_id, ids), inArray(messages.folder_id, this.folders.withRoles(["sent"]))))
      .limit(ids.length)
      .all();
    if (inSent.some((m) => wroteTo(sender, addressesIn(m.recipients ?? "")))) return true;
    // Email Sending gives what it sends a Message-ID of its own.
    const sends = this.db
      .select({ id: outboundRefs.outbound_id })
      .from(outboundRefs)
      .where(inArray(outboundRefs.cloudflare_message_id, ids))
      .limit(ids.length)
      .all();
    return sends.some(({ id }) => {
      const to = this.db.select({ address: outboundRecipients.address }).from(outboundRecipients).where(eq(outboundRecipients.outbound_id, id)).all();
      return wroteTo(sender, to.map((r) => r.address.toLowerCase()));
    });
  }

  /**
   * Which of the classifier's questions to ask about a delivery, and how to look for key
   * details, for the features that `input` says are on. Nothing is asked or looked for in a
   * retry of a delivery already stored, or in mail that a block rule or failed authentication
   * sends to Junk. Neither question is asked about mail from an address the mailbox has
   * written to, or replies to mail the mailbox sent them or their organization: people's mail
   * stays in Primary, and key details in it come from patterns, never the model. The spam
   * filter also skips allowed senders, and mail that failed authentication but that an allow
   * rule lets in.
   */
  questions(input: ArrivalCheckInput): ArrivalQuestions {
    const none: ArrivalQuestions = { spam: false, tab: false, details: "none" };
    if ((!input.spam_filter && !input.smart_tabs && !input.key_details) || this.hasDelivery(input.dedupe_key)) return none;
    const rule = this.senders.ruleFor(input.sender);
    if (decidedJunk(rule, input.junk)) return none;
    const spam = input.spam_filter && rule === null && !input.junk.junk;
    if (!spam && !input.smart_tabs && !input.key_details) return none;
    // People's mail: no question, and key details from patterns alone.
    if (this.isPeoplesMail(input.sender, input.refs)) return { ...none, details: input.key_details ? "patterns" : "none" };
    return { spam, tab: input.smart_tabs, details: input.key_details ? "model" : "none" };
  }

  /** Whether mail is from an address the mailbox has written to, or replies to mail the mailbox sent the sender or the sender's organization. */
  private isPeoplesMail(sender: string | null, refs: string[]): boolean {
    const from = sender ? sender.toLowerCase() : null;
    return (!!from && this.hasWrittenTo(from)) || this.repliesToOwnMail(from, refs);
  }

  /**
   * Stores an incoming message in Junk, or in the Inbox unless a filter files it elsewhere.
   * Called once per mailbox for each delivery.
   */
  async deliver(input: DeliverInput): Promise<DeliverResult> {
    const result = this.store.transaction((): DeliverResult => {
      if (this.hasDelivery(input.dedupe_key)) return { status: "duplicate" };
      if (input.quota_bytes !== null && this.store.metaNumber("storage_bytes") + input.size > input.quota_bytes) {
        return { status: "full" };
      }
      const { junk, flags, ai } = deliveryPlacement(this.senders.ruleFor(input.sender), input);
      const folder = this.folders.row(junk ? "junk" : "inbox");
      const modseq = this.store.nextModseq();
      const { id, uid, seq } = this.writer.insert(folder, input, flags, modseq, ai);
      // Junk is decided first: a filter never takes mail out of it.
      const placed = junk ? { folder_id: folder.id, uid } : this.filters.place({ seq, uid }, folder, modseq);
      this.db.insert(deliveries).values({ key: input.dedupe_key, message_id: id, created_at: Date.now() }).run();
      return { status: "stored", id, ...placed, junk, ...(ai && { ai }) };
    });
    if (result.status === "stored") {
      this.store.notify([result.folder_id]);
      await this.meaning.queue();
    }
    return result;
  }

  /** Stores a message in a folder: imports, drafts, IMAP APPEND, Sent copies and notices. */
  async append(input: AppendInput): Promise<AppendResult> {
    const result = this.store.transaction((): AppendResult => {
      if (
        input.quota_bytes !== undefined &&
        input.quota_bytes !== null &&
        this.store.metaNumber("storage_bytes") + input.size > input.quota_bytes
      ) {
        throw new ApiError(507, "mailbox_full", "The mailbox is over its quota.");
      }
      const flags = applyFlagChange([], { set: input.flags });
      const folder = this.folders.row(input.folder);
      const modseq = this.store.nextModseq();
      const { id, uid } = this.writer.insert(folder, input, flags, modseq);
      return { id, folder_id: folder.id, uid, uid_validity: folder.uid_validity, modseq };
    });
    this.store.notify([result.folder_id]);
    await this.meaning.queue();
    return result;
  }

  /** Forgets the keys of deliveries too old to come again. */
  prune(now: number): void {
    this.db.delete(deliveries).where(lt(deliveries.created_at, now - DELIVERY_KEY_TTL)).run();
  }
}
