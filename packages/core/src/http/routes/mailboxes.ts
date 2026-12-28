// Mailboxes, their limits, and who can open them.

import { Hono } from "hono";
import { and, eq, inArray } from "drizzle-orm";
import type { CreateMailboxRequest, MailboxAiSettings, MailboxDetail, UpdateMailboxRequest } from "@flaremail/api";
import type { Platform } from "../../platform";
import { adminDomainIds, canManageMailbox, isOwner, openableMailboxIds, type AuthContext } from "../../auth/context";
import {
  deleteAddress,
  getDomain,
  getMailbox,
  getUser,
  insertAddress,
  listAddresses,
  listMailboxes,
  mailboxIdsOnDomains,
  mailboxUserIds,
  setMailboxUsers,
  type MailboxRow,
} from "../../directory/directory";
import { imports, mailboxes } from "../../directory/schema";
import { getConfig } from "../../config";
import { randomId } from "../../lib/crypto";
import { badRequest, forbidden, notFound } from "../../lib/errors";
import { readAiChange, readJson, requireString, stringArray, type Ctx, type HonoEnv } from "../util";
import { aiSettings } from "../../ai/settings";
import { createSearchIndex, queueIndexDrop, searchIndexChanged } from "../../ai/meaning";
import { newAddress } from "./admin-request";

export const mailboxRoutes = new Hono<HonoEnv>();

/** How long a deleted mailbox's purge waits, so that it runs after the mailbox has left the directory. */
const PURGE_DELAY_SECONDS = 60;

/** The mailbox in the path, when the signed-in person manages it. Others get a 404. */
async function managedMailbox(c: Ctx): Promise<MailboxRow> {
  const mailbox = await getMailbox(c.env.db, c.req.param("mailbox")!);
  if (!mailbox || !(await canManageMailbox(c.env, c.get("auth"), mailbox.id))) throw notFound("Mailbox");
  return mailbox;
}

/**
 * The most storage someone other than the owner may give a mailbox: the larger of its quota now
 * and the deployment's default, or null for no limit when either has none.
 */
function quotaCeiling(current: number | null, byDefault: number | null): number | null {
  return current === null || byDefault === null ? null : Math.max(current, byDefault);
}

/**
 * A mailbox's storage quota from a request: a positive whole number of bytes, or null for none.
 * Only the owner may go past `ceiling` (see quotaCeiling). Undefined when left out.
 */
function quotaParam(auth: AuthContext, value: unknown, ceiling: number | null): number | null | undefined {
  if (value === undefined) return undefined;
  if (value !== null && (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0)) {
    throw badRequest("quota_bytes must be a positive whole number of bytes, or null.");
  }
  if (ceiling !== null && !isOwner(auth)) {
    if (value === null) throw forbidden("Only the owner can give a mailbox unlimited storage.");
    if (value > ceiling) throw forbidden(`Only the owner can give a mailbox more than ${ceiling} bytes of storage.`);
  }
  return value;
}

/** A mailbox's daily sending limit from a request: 0, for a mailbox that only receives, to 100000. Undefined when left out. */
function sendLimitParam(value: unknown): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > 100_000) {
    throw badRequest("daily_send_limit must be a whole number from 0 (receive only) to 100000.");
  }
  return value;
}

/** Deletes the conversations with Ask your inbox of people who can no longer open these mailboxes. */
export async function forgetConversations(env: Platform, mailboxIds: string[], userIds: string[]): Promise<void> {
  if (!userIds.length) return;
  await Promise.all(mailboxIds.map((m) => env.mailboxes.get(m).clearAssistant(userIds)));
}

/** Refuses a list of user IDs that names someone who does not exist. */
async function checkUsers(env: Platform, userIds: string[]): Promise<void> {
  for (const u of userIds) if (!(await getUser(env.db, u))) throw badRequest(`User ${u} does not exist.`);
}

function statusParam(value: unknown): "active" | "disabled" {
  if (value !== "active" && value !== "disabled") throw badRequest("status must be active or disabled.");
  return value;
}

/** The columns a change to a mailbox sets, with each field checked in turn. */
async function mailboxChanges(env: Platform, auth: AuthContext, current: MailboxRow, body: UpdateMailboxRequest) {
  const set: Partial<typeof mailboxes.$inferInsert> = {};
  if (body.display_name !== undefined) set.display_name = requireString(body.display_name, "display_name", 200);
  if (body.status !== undefined) set.status = statusParam(body.status);
  const { defaults } = await getConfig(env);
  const quota = quotaParam(auth, body.quota_bytes, quotaCeiling(current.quota_bytes, defaults.mailbox_quota_bytes));
  if (quota !== undefined) set.quota_bytes = quota;
  const limit = sendLimitParam(body.daily_send_limit);
  if (limit !== undefined) set.daily_send_limit = limit;
  // Only admins turn AI features on: the deployment's Cloudflare account pays for them.
  if (body.ai !== undefined) set.ai = { ...aiSettings(current.ai), ...readAiChange(body.ai, "ai") };
  // Search by meaning gets an index of its own each time it is turned on; it is made first, so a
  // token that may not use Vectorize leaves the setting off.
  if (set.ai?.semantic_search && !current.search_index) set.search_index = await createSearchIndex(env, current.id);
  else if (set.ai && !set.ai.semantic_search && current.search_index) set.search_index = null;
  return set;
}

/** Deletes what each AI feature that is off kept while it was on. */
async function clearAiData(env: Platform, mailboxId: string, ai: Partial<MailboxAiSettings>): Promise<void> {
  const stub = env.mailboxes.get(mailboxId);
  // The spam filter's examples, and what the writing model made, are kept only while their feature is on.
  if (!ai.spam_filter) await stub.clearSpamExamples();
  const off = [...(ai.summaries ? [] : (["summary"] as const)), ...(ai.writing_help ? [] : (["replies"] as const))];
  if (off.length) await stub.clearAiAnswers(off);
  // Everyone's conversations with Ask your inbox go when it is turned off.
  if (!ai.assistant) await stub.clearAssistant();
}

/** Sets who can open a mailbox, and forgets the conversations of those who no longer can. */
async function replaceMailboxUsers(env: Platform, mailboxId: string, userIds: string[]): Promise<void> {
  const before = await mailboxUserIds(env.db, mailboxId);
  await setMailboxUsers(env.db, mailboxId, userIds);
  await forgetConversations(env, [mailboxId], before.filter((u) => !userIds.includes(u)));
}

mailboxRoutes.get("/mailboxes", async (c) => {
  const auth = c.get("auth");
  let ids: string[] | undefined;
  if (c.req.query("scope") === "admin") {
    if (!isOwner(auth)) ids = await mailboxIdsOnDomains(c.env.db, await adminDomainIds(c.env, auth));
  } else ids = await openableMailboxIds(c.env, auth);
  return c.json({ items: await listMailboxes(c.env.db, ids), next_cursor: null });
});

mailboxRoutes.post("/mailboxes", async (c) => {
  const auth = c.get("auth");
  const body = await readJson<CreateMailboxRequest>(c);
  const displayName = requireString(body.display_name, "display_name", 200);
  const { local, domain } = await newAddress(c.env, auth, body.address);
  // What the request leaves out comes from the deployment's defaults.
  const defaults = (await getConfig(c.env)).defaults;
  const givenQuota = quotaParam(auth, body.quota_bytes, defaults.mailbox_quota_bytes);
  const quota = givenQuota === undefined ? defaults.mailbox_quota_bytes : givenQuota;
  const limit = sendLimitParam(body.daily_send_limit) ?? defaults.mailbox_daily_send_limit;
  const ai = { ...defaults.mailbox_ai, ...(body.ai === undefined ? {} : readAiChange(body.ai, "ai")) };
  const userIds = stringArray(body.user_ids, "user_ids");
  await checkUsers(c.env, userIds);

  const mailboxId = randomId("mbx");
  const now = Date.now();
  // Before anything else is made, so a token that may not use Vectorize leaves nothing behind.
  const searchIndex = ai.semantic_search ? await createSearchIndex(c.env, mailboxId) : null;
  let ruleId: string | null;
  try {
    ruleId = await c.env.domains.addRoute(domain, `${local}@${domain.name}`);
  } catch (err) {
    if (searchIndex) await queueIndexDrop(c.env, searchIndex);
    throw err;
  }
  await c.env.db.insert(mailboxes).values({
    id: mailboxId,
    display_name: displayName,
    status: "active",
    quota_bytes: quota,
    daily_send_limit: limit,
    ai,
    search_index: searchIndex,
    created_at: now,
  });
  await searchIndexChanged(c.env, mailboxId, null, searchIndex);
  await insertAddress(
    c.env.db,
    { id: randomId("adr"), local_part: local, domain_id: domain.id, routing_rule_id: ruleId, created_at: now },
    [mailboxId],
  );
  if (userIds.length) await setMailboxUsers(c.env.db, mailboxId, userIds);
  return c.json((await listMailboxes(c.env.db, [mailboxId]))[0], 201);
});

mailboxRoutes.get("/mailboxes/:mailbox", async (c) => {
  const auth = c.get("auth");
  const id = c.req.param("mailbox");
  const allowed = (await openableMailboxIds(c.env, auth)).includes(id) || (await canManageMailbox(c.env, auth, id));
  const mailbox = allowed ? (await listMailboxes(c.env.db, [id]))[0] : undefined;
  if (!mailbox) throw notFound("Mailbox");
  const detail: MailboxDetail = {
    ...mailbox,
    usage: await c.env.mailboxes.get(id).usage(),
    user_ids: await mailboxUserIds(c.env.db, id),
  };
  return c.json(detail);
});

mailboxRoutes.patch("/mailboxes/:mailbox", async (c) => {
  const current = await managedMailbox(c);
  const id = current.id;
  const body = await readJson<UpdateMailboxRequest>(c);
  // Checked before anything changes, so a request that is refused changes nothing: turning an
  // AI feature off deletes what it kept.
  const userIds = body.user_ids === undefined ? undefined : stringArray(body.user_ids, "user_ids");
  if (userIds) await checkUsers(c.env, userIds);
  const set = await mailboxChanges(c.env, c.get("auth"), current, body);
  if (Object.keys(set).length) await c.env.db.update(mailboxes).set(set).where(eq(mailboxes.id, id));
  if (set.search_index !== undefined) await searchIndexChanged(c.env, id, current.search_index, set.search_index);
  if (set.ai) await clearAiData(c.env, id, set.ai);
  if (userIds) await replaceMailboxUsers(c.env, id, userIds);
  return c.json((await listMailboxes(c.env.db, [id]))[0]);
});

mailboxRoutes.delete("/mailboxes/:mailbox", async (c) => {
  const { id, search_index: searchIndex } = await managedMailbox(c);
  // Addresses that pointed only at this mailbox go with it.
  const addresses = await listAddresses(c.env.db, { mailboxId: id });
  for (const a of addresses) {
    if (a.mailbox_ids.length > 1) continue;
    const domain = await getDomain(c.env.db, a.domain_id);
    if (domain && a.routing_rule_id) await c.env.domains.removeRoute(domain, a.routing_rule_id);
    await deleteAddress(c.env.db, a.id);
  }
  // Stop its imports now, so their provider passwords are deleted with it.
  const active = await c.env.db
    .select({ id: imports.id })
    .from(imports)
    .where(and(eq(imports.mailbox_id, id), inArray(imports.status, ["running", "waiting"])));
  await Promise.all(active.map((r) => c.env.imports.get(r.id).cancel()));
  // The purge is queued first, to run once the mailbox is gone from the directory. It also
  // destroys the mailbox object, so if this request stops after the directory row is
  // deleted, nothing is left that no one can reach.
  await c.env.jobs.send({ kind: "purge_mailbox", mailbox_id: id }, { delaySeconds: PURGE_DELAY_SECONDS });
  if (searchIndex) await queueIndexDrop(c.env, searchIndex);
  await c.env.db.delete(mailboxes).where(eq(mailboxes.id, id));
  try {
    await c.env.mailboxes.get(id).destroy();
  } catch (err) {
    console.warn("Could not destroy a deleted mailbox's object now; its purge will", id, err);
  }
  return c.body(null, 204);
});
