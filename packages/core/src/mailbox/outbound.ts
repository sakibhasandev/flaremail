// Mail sent from the mailbox: the daily limit, retries, and what became of each recipient.

import { and, asc, desc, eq, lt } from "drizzle-orm";
import type { DeliveryStatus, OutboundMessage, Page, SendResult } from "@flaremail/api";
import { failureNoticeKey } from "../mail/notice";
import type { Arrivals } from "./arrivals";
import { decodeCursor, DEFAULT_PAGE, encodeCursor, MAX_PAGE } from "./paging";
import { outbound, outboundRecipients, outboundRefs } from "./schema";
import type { MailboxStore } from "./store";
import type { BeginSendInput, BeginSendResult, DeliveryEventInput, DeliveryEventResult } from "./types";

/** A send with no result after this long was stopped part way, and its idempotency key is let go. */
const STALE_SEND_MS = 15 * 60 * 1000;

/** Records sends and their delivery. */
export class Outbound {
  private readonly db: MailboxStore["db"];

  constructor(
    private readonly store: MailboxStore,
    private readonly arrivals: Arrivals,
  ) {
    this.db = store.db;
  }

  sendsToday(): number {
    const today = new Date().toISOString().slice(0, 10);
    return this.store.meta("sends_day") === today ? this.store.metaNumber("sends_count") : 0;
  }

  /**
   * Starts a send: checks the idempotency key and the daily limit, and counts
   * the recipients against the limit.
   */
  begin(input: BeginSendInput): BeginSendResult {
    return this.store.transaction((): BeginSendResult => {
      if (input.idempotency_key) {
        const existing = this.db
          .select({ id: outbound.id, result: outbound.result, updated_at: outbound.updated_at })
          .from(outbound)
          .where(eq(outbound.idempotency_key, input.idempotency_key))
          .get();
        if (existing?.result) return { status: "replay", result: JSON.parse(existing.result) as SendResult };
        if (existing && Date.now() - existing.updated_at < STALE_SEND_MS) return { status: "in_progress" };
        if (existing) {
          // The attempt holding this key never finished, as when its Worker was stopped
          // mid-send. Its key is let go so the send can be tried again, rather than
          // being "in progress" for good; its recipients stay counted for the day.
          this.db.delete(outboundRecipients).where(eq(outboundRecipients.outbound_id, existing.id)).run();
          this.db.delete(outbound).where(eq(outbound.id, existing.id)).run();
        }
      }
      const today = new Date().toISOString().slice(0, 10);
      const used = this.sendsToday();
      if (used + input.recipients.length > input.limit) {
        return { status: "limit", sends_today: used, limit: input.limit };
      }
      this.store.setMeta("sends_day", today);
      this.store.setMeta("sends_count", used + input.recipients.length);
      const now = Date.now();
      const { id } = this.db
        .insert(outbound)
        .values({
          idempotency_key: input.idempotency_key,
          subject: input.subject,
          state: "sending",
          original_message_id: input.original_message_id,
          created_at: now,
          updated_at: now,
        })
        .returning({ id: outbound.id })
        .get();
      for (const address of new Set(input.recipients.map((r) => r.toLowerCase()))) {
        this.db.insert(outboundRecipients).values({ outbound_id: id, address, status: "sending" }).run();
      }
      return { status: "started", outbound_id: id };
    });
  }

  /** Records a send. `failed` lists recipients Email Sending refused, with why. */
  complete(outboundId: number, result: SendResult, failed: { address: string; detail: string }[] = []): void {
    this.store.transaction(() => {
      this.db
        .update(outbound)
        .set({ state: "sent", result: JSON.stringify(result), sent_message_id: result.sent_copy?.id ?? null, updated_at: Date.now() })
        .where(eq(outbound.id, outboundId))
        .run();
      for (const id of result.cloudflare_message_ids) {
        this.db
          .insert(outboundRefs)
          .values({ cloudflare_message_id: id, outbound_id: outboundId })
          .onConflictDoUpdate({ target: outboundRefs.cloudflare_message_id, set: { outbound_id: outboundId } })
          .run();
      }
      this.db
        .update(outboundRecipients)
        .set({ status: "sent" })
        .where(and(eq(outboundRecipients.outbound_id, outboundId), eq(outboundRecipients.status, "sending")))
        .run();
      const refused = new Map(failed.map((f) => [f.address.toLowerCase(), f.detail]));
      for (const address of result.dropped) {
        const detail = refused.get(address.toLowerCase());
        this.db
          .update(outboundRecipients)
          .set(detail === undefined ? { status: "rejected", detail: "suppressed" } : { status: "failed", detail })
          .where(and(eq(outboundRecipients.outbound_id, outboundId), eq(outboundRecipients.address, address.toLowerCase())))
          .run();
      }
    });
  }

  /** Undoes beginSend after Email Sending refused the message, so a retry can try again. */
  fail(outboundId: number, recipientCount: number): void {
    this.store.transaction(() => {
      this.db.delete(outboundRecipients).where(eq(outboundRecipients.outbound_id, outboundId)).run();
      this.db.delete(outbound).where(eq(outbound.id, outboundId)).run();
      if (this.store.meta("sends_day") === new Date().toISOString().slice(0, 10)) {
        this.store.setMeta("sends_count", Math.max(0, this.store.metaNumber("sends_count") - recipientCount));
      }
    });
  }

  applyEvent(input: DeliveryEventInput): DeliveryEventResult {
    return this.store.transaction((): DeliveryEventResult => {
      const ref = this.db
        .select({ outbound_id: outboundRefs.outbound_id })
        .from(outboundRefs)
        .where(eq(outboundRefs.cloudflare_message_id, input.cloudflare_message_id))
        .get();
      if (!ref) return { matched: false };
      const sent = this.db
        .select({ subject: outbound.subject, sent_message_id: outbound.sent_message_id, original_message_id: outbound.original_message_id })
        .from(outbound)
        .where(eq(outbound.id, ref.outbound_id))
        .get();
      if (!sent) return { matched: false };
      const address = input.recipient.toLowerCase();
      const current = this.db
        .select({ status: outboundRecipients.status })
        .from(outboundRecipients)
        .where(and(eq(outboundRecipients.outbound_id, ref.outbound_id), eq(outboundRecipients.address, address)))
        .get()?.status;
      const rank: Record<DeliveryStatus, number> = {
        sending: 0,
        sent: 1,
        deferred: 2,
        delivered: 3,
        bounced: 3,
        failed: 3,
        rejected: 3,
        complained: 4,
      };
      const final = (s: DeliveryStatus | undefined) => s === "bounced" || s === "failed" || s === "rejected";
      if (current === undefined || rank[input.status] >= rank[current]) {
        this.db
          .insert(outboundRecipients)
          .values({ outbound_id: ref.outbound_id, address, status: input.status, detail: input.detail })
          .onConflictDoUpdate({
            target: [outboundRecipients.outbound_id, outboundRecipients.address],
            set: { status: input.status, detail: input.detail },
          })
          .run();
        this.db.update(outbound).set({ updated_at: Date.now() }).where(eq(outbound.id, ref.outbound_id)).run();
      }
      return {
        matched: true,
        outbound_id: ref.outbound_id,
        subject: sent.subject,
        sent_message_id: sent.sent_message_id,
        original_message_id: sent.original_message_id,
        // True until the notice is stored, so handling the event again after storing it failed still sends it.
        notify_failure: final(input.status) && !this.arrivals.hasDelivery(failureNoticeKey(ref.outbound_id, address)),
      };
    });
  }

  list(opts: { limit?: number; cursor?: string }): Page<OutboundMessage> {
    const limit = Math.min(Math.max(opts.limit ?? DEFAULT_PAGE, 1), MAX_PAGE);
    const before = Number(decodeCursor(opts.cursor)?.[0] ?? Number.MAX_SAFE_INTEGER);
    const rows = this.db
      .select({
        id: outbound.id,
        subject: outbound.subject,
        created_at: outbound.created_at,
        updated_at: outbound.updated_at,
        sent_message_id: outbound.sent_message_id,
      })
      .from(outbound)
      .where(and(lt(outbound.id, before), eq(outbound.state, "sent")))
      .orderBy(desc(outbound.id))
      .limit(limit + 1)
      .all();
    const page = rows.slice(0, limit);
    const items = page.map(
      (r): OutboundMessage => ({
        ...r,
        cloudflare_message_ids: this.db
          .select({ id: outboundRefs.cloudflare_message_id })
          .from(outboundRefs)
          .where(eq(outboundRefs.outbound_id, r.id))
          .all()
          .map((x) => x.id),
        recipients: this.db
          .select({ address: outboundRecipients.address, status: outboundRecipients.status, detail: outboundRecipients.detail })
          .from(outboundRecipients)
          .where(eq(outboundRecipients.outbound_id, r.id))
          .orderBy(asc(outboundRecipients.address))
          .all(),
      }),
    );
    const last = page[page.length - 1];
    return { items, next_cursor: rows.length > limit && last ? encodeCursor([last.id]) : null };
  }
}
