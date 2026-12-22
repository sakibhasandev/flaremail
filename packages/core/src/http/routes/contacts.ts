// Sender lists, and contacts to suggest as recipients.

import { Hono } from "hono";
import { MAX_CONTACTS, type Contact, type CreateSenderRuleRequest, type Page } from "@flaremail/api";
import { mailboxAddresses } from "../../directory/directory";
import { normalizeAddress, splitAddress } from "../../lib/address";
import { badRequest, notFound } from "../../lib/errors";
import { optionalInt, readJson, requireString, type HonoEnv } from "../util";
import { openMailbox } from "./mailbox-request";

export const contactRoutes = new Hono<HonoEnv>();

function senderPattern(value: string): string {
  const v = value.trim().toLowerCase();
  if (v.startsWith("@")) {
    const domain = splitAddress(`x${v}`);
    if (!domain) throw badRequest("Invalid domain pattern.");
    return `@${domain.domain}`;
  }
  const address = normalizeAddress(v);
  if (!address) throw badRequest("pattern must be an address or @domain.");
  return address;
}

contactRoutes.get("/mailboxes/:mailbox/senders", async (c) => {
  const { stub } = await openMailbox(c, "read");
  return c.json({ items: await stub.listSenderRules(), next_cursor: null });
});

contactRoutes.post("/mailboxes/:mailbox/senders", async (c) => {
  const body = await readJson<CreateSenderRuleRequest>(c);
  const { stub } = await openMailbox(c, "write");
  if (body.action !== "block" && body.action !== "allow") throw badRequest("action must be block or allow.");
  return c.json(await stub.putSenderRule(senderPattern(requireString(body.pattern, "pattern", 320)), body.action), 201);
});

contactRoutes.delete("/mailboxes/:mailbox/senders/:pattern", async (c) => {
  const { stub } = await openMailbox(c, "write");
  // Hono has already decoded the parameter; decoding it again breaks patterns with "%".
  if (!(await stub.deleteSenderRule(senderPattern(c.req.param("pattern"))))) {
    throw notFound("Sender rule");
  }
  return c.body(null, 204);
});

/** Recipients to suggest. The mailbox's own addresses are left out: mail imported from Gmail labels can name them as a sender. */
contactRoutes.get("/mailboxes/:mailbox/contacts", async (c) => {
  const { mailbox, stub } = await openMailbox(c, "read");
  const q = c.req.query("q")?.slice(0, 320);
  const limit = Math.min(Math.max(optionalInt(c.req.query("limit"), "limit") ?? 20, 1), MAX_CONTACTS);
  const own = (await mailboxAddresses(c.env.db, [mailbox.id])).get(mailbox.id) ?? [];
  return c.json({ items: await stub.contacts({ q, limit, exclude: own.map((a) => a.toLowerCase()) }), next_cursor: null } satisfies Page<Contact>);
});
