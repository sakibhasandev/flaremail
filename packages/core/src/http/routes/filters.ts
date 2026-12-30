// A mailbox's filters.

import { Hono } from "hono";
import { CATEGORIES, narrowsSearch, searchTerms } from "@flaremail/api";
import type {
  ApplyFilterResult,
  CreateFilterRequest,
  FilterActions,
  FilterConditions,
  FilterMatches,
  FilterMatchesRequest,
  UpdateFilterRequest,
} from "@flaremail/api";
import { normalizeAddress, splitAddress } from "../../lib/address";
import { badRequest, notFound } from "../../lib/errors";
import { buildFtsQuery, ftsPhrase } from "../../mailbox/search-query";
import { readJson, requireString, stringArray, type HonoEnv } from "../util";
import { openMailbox } from "./mailbox-request";

export const filterRoutes = new Hono<HonoEnv>();

/** The most senders, or recipients, one filter names. */
const MAX_PEOPLE = 50;

/** A request's object with only the fields it may have. A misspelled condition would otherwise make a filter match more mail than was meant. */
function readObject(value: unknown, name: string, fields: readonly string[]): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw badRequest(`${name} must be an object.`);
  for (const key of Object.keys(value)) {
    if (!fields.includes(key)) throw badRequest(`${name} has an unknown field, ${key}. Fields: ${fields.join(", ")}.`);
  }
  return value as Record<string, unknown>;
}

function readBoolean(value: unknown, name: string): boolean {
  if (value !== undefined && typeof value !== "boolean") throw badRequest(`${name} must be true or false.`);
  return value === true;
}

/** Senders or recipients: addresses and domains as they are compared, in lower case, and words as written. */
function readPeople(value: unknown, name: string): string[] {
  const people = stringArray(value, name).map((entry) => {
    const text = requireString(entry, name, 320);
    if (text.startsWith("@")) {
      const domain = splitAddress(`x${text}`);
      if (!domain) throw badRequest(`${text} is not a domain. Write one as @example.com.`);
      return `@${domain.domain}`;
    }
    const address = normalizeAddress(text);
    if (address) return address;
    if (ftsPhrase(text, "sender") === null) throw badRequest(`${text} has no words or address to look for.`);
    return text;
  });
  if (people.length > MAX_PEOPLE) throw badRequest(`${name} can hold at most ${MAX_PEOPLE}.`);
  return [...new Set(people)];
}

/** Words to look for, refusing what would read as something other than it means. */
function readWords(value: unknown, name: "subject" | "words"): string {
  const text = requireString(value, name, 500);
  for (const term of searchTerms(text)) {
    // Read as a word, "-statement" would ask for the very word it is meant to leave out.
    if (/^-["\p{L}]/u.test(term.raw)) throw badRequest(`A filter cannot leave out words, as ${term.raw} would.`);
    if (name === "words" && narrowsSearch(term)) throw badRequest(`${term.raw} works in search, but not in a filter.`);
  }
  if (buildFtsQuery(text, { whole: true }) === null) throw badRequest(`${text} has no words to look for.`);
  return text;
}

function readConditions(value: unknown): FilterConditions {
  const v = readObject(value, "conditions", ["from", "to", "subject", "words", "has_attachment"]);
  const from = readPeople(v.from, "from");
  const to = readPeople(v.to, "to");
  const conditions: FilterConditions = {
    ...(from.length && { from }),
    ...(to.length && { to }),
    ...(v.subject !== undefined && { subject: readWords(v.subject, "subject") }),
    ...(v.words !== undefined && { words: readWords(v.words, "words") }),
    ...(readBoolean(v.has_attachment, "has_attachment") && { has_attachment: true }),
  };
  if (Object.keys(conditions).length === 0) throw badRequest("A filter needs at least one condition.");
  return conditions;
}

function readActions(value: unknown): FilterActions {
  const v = readObject(value, "actions", ["folder_id", "category", "mark_read", "star"]);
  if (v.folder_id !== undefined && !Number.isSafeInteger(v.folder_id)) throw badRequest("folder_id must be a folder ID.");
  const category = v.category as FilterActions["category"];
  if (category !== undefined && category !== "primary" && !CATEGORIES.includes(category)) {
    throw badRequest(`category must be one of primary, ${CATEGORIES.join(", ")}.`);
  }
  const actions: FilterActions = {
    ...(v.folder_id !== undefined && { folder_id: v.folder_id as number }),
    ...(category && { category }),
    ...(readBoolean(v.mark_read, "mark_read") && { mark_read: true }),
    ...(readBoolean(v.star, "star") && { star: true }),
  };
  if (Object.keys(actions).length === 0) throw badRequest("A filter needs at least one action.");
  return actions;
}

filterRoutes.get("/mailboxes/:mailbox/filters", async (c) => {
  const { stub } = await openMailbox(c, "read");
  return c.json({ items: await stub.listFilters(), next_cursor: null });
});

filterRoutes.post("/mailboxes/:mailbox/filters", async (c) => {
  const { stub } = await openMailbox(c, "write");
  const body = await readJson<CreateFilterRequest>(c);
  return c.json(await stub.createFilter(readConditions(body.conditions), readActions(body.actions)), 201);
});

filterRoutes.post("/mailboxes/:mailbox/filters/matches", async (c) => {
  const { stub } = await openMailbox(c, "read");
  const body = await readJson<FilterMatchesRequest>(c);
  return c.json({ count: await stub.filterMatches(readConditions(body.conditions)) } satisfies FilterMatches);
});

filterRoutes.patch("/mailboxes/:mailbox/filters/:id", async (c) => {
  const { stub } = await openMailbox(c, "write");
  const body = await readJson<UpdateFilterRequest>(c);
  if (body.position !== undefined && (!Number.isSafeInteger(body.position) || body.position < 0)) {
    throw badRequest("position must be a non-negative integer.");
  }
  const change: UpdateFilterRequest = {
    ...(body.conditions !== undefined && { conditions: readConditions(body.conditions) }),
    ...(body.actions !== undefined && { actions: readActions(body.actions) }),
    ...(body.position !== undefined && { position: body.position }),
  };
  return c.json(await stub.updateFilter(c.req.param("id"), change));
});

filterRoutes.delete("/mailboxes/:mailbox/filters/:id", async (c) => {
  const { stub } = await openMailbox(c, "write");
  if (!(await stub.deleteFilter(c.req.param("id")))) throw notFound("Filter");
  return c.body(null, 204);
});

filterRoutes.post("/mailboxes/:mailbox/filters/:id/apply", async (c) => {
  const { stub } = await openMailbox(c, "write");
  return c.json({ applied: await stub.applyFilter(c.req.param("id")) } satisfies ApplyFilterResult);
});
