// Importing mail from other providers: IMAP imports that run on their own
// in a MailImport object, and single messages uploaded from export files.

import { Hono } from "hono";
import { and, desc, eq, inArray } from "drizzle-orm";
import {
  IMPORT_PROVIDERS,
  MAX_MESSAGE_BYTES,
  type CreateImportRequest,
  type ImportJob,
  type ImportMessageResult,
  type ImportSecurity,
} from "@flaremail/api";
import { mailboxStub, type AppEnv } from "../../env";
import { requireMailbox } from "../../auth/context";
import { db } from "../../directory/db";
import { imports } from "../../directory/schema";
import { randomId, sha256Hex } from "../../lib/crypto";
import { ApiError, badRequest, conflict, notFound } from "../../lib/errors";
import { filePlacement, toCrlf } from "../../import/file";
import { STALE_MS } from "../../import/job";
import { cleanFolderName, roleByName } from "../../import/mapping";
import { deleteUnreferenced, indexMessage, putRaw } from "../../mail/ingest";
import type { ImportFolder } from "../../mailbox/types";
import { folderRef, readRaw } from "./mail";
import { optionalInt, readJson, requireString, type Ctx, type HonoEnv } from "../util";

export const importRoutes = new Hono<HonoEnv>();

/** Imports running or waiting at once, per mailbox. */
const MAX_ACTIVE = 3;
const HOSTNAME = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/i;
const IPV4 = /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;
/** Providers whose app passwords never contain spaces; they show them in groups with spaces. */
const SPACELESS_PASSWORDS = new Set(["gmail", "yahoo", "aol", "icloud", "fastmail"]);

/** What the API reads of an import's row. */
const IMPORT_ROW = { id: imports.id, status: imports.status, job: imports.job, updated_at: imports.updated_at };
type ImportRow = Pick<typeof imports.$inferSelect, keyof typeof IMPORT_ROW>;

async function open(c: Ctx) {
  const mailboxId = c.req.param("mailbox")!;
  return requireMailbox(c.env, c.get("auth"), mailboxId, "write");
}

/** Reads jobs, and restarts any whose runs stopped without a trace (a lost alarm). */
async function toJobs(env: AppEnv, rows: ImportRow[]): Promise<ImportJob[]> {
  const now = Date.now();
  const stale = rows.filter((r) => (r.status === "running" || r.status === "waiting") && now - r.updated_at > STALE_MS);
  await Promise.all(stale.map((r) => env.IMPORTS.getByName(r.id).ensureScheduled()));
  return rows.map((r) => r.job);
}

async function getRow(c: Ctx, mailboxId: string): Promise<ImportRow> {
  const row = await db(c.env)
    .select(IMPORT_ROW)
    .from(imports)
    .where(and(eq(imports.id, c.req.param("id")!), eq(imports.mailbox_id, mailboxId)))
    .get();
  if (!row) throw notFound("Import");
  return row;
}

importRoutes.get("/mailboxes/:mailbox/imports", async (c) => {
  const mailbox = await open(c);
  const rows = await db(c.env)
    .select(IMPORT_ROW)
    .from(imports)
    .where(eq(imports.mailbox_id, mailbox.id))
    .orderBy(desc(imports.created_at))
    .limit(50);
  return c.json({ items: await toJobs(c.env, rows), next_cursor: null });
});

importRoutes.post("/mailboxes/:mailbox/imports", async (c) => {
  const mailbox = await open(c);
  const body = await readJson<CreateImportRequest>(c);
  const provider = IMPORT_PROVIDERS.find((p) => p.id === body.provider);
  if (!provider) throw badRequest(`provider must be one of ${IMPORT_PROVIDERS.map((p) => p.id).join(", ")}.`);
  const host = (body.host?.trim() || provider.host).toLowerCase();
  if (!host) throw badRequest("host is required for another IMAP server.");
  if (!HOSTNAME.test(host) && !IPV4.test(host)) throw badRequest("host must be a hostname such as imap.example.com.");
  const port = body.port ?? provider.port;
  if (!Number.isInteger(port) || port < 1 || port > 65535 || port === 25) throw badRequest("port must be an IMAP port, such as 993.");
  const security: ImportSecurity = body.security ?? provider.security;
  if (security !== "tls" && security !== "starttls") throw badRequest("security must be tls or starttls.");
  const username = requireString(body.username, "username", 320);
  if (typeof body.password !== "string" || body.password === "") throw badRequest("password is required.");
  if (body.password.length > 1000) throw badRequest("password is too long.");
  const password = SPACELESS_PASSWORDS.has(provider.id) ? body.password.replace(/\s+/g, "") : body.password;
  if (body.include_trash_and_junk !== undefined && typeof body.include_trash_and_junk !== "boolean") {
    throw badRequest("include_trash_and_junk must be true or false.");
  }

  const active = await db(c.env)
    .select({ account: imports.account, host: imports.host })
    .from(imports)
    .where(and(eq(imports.mailbox_id, mailbox.id), inArray(imports.status, ["running", "waiting"])));
  if (active.some((r) => r.account === username.toLowerCase() && r.host === host)) {
    throw conflict(`${username} is already being imported into this mailbox.`);
  }
  if (active.length >= MAX_ACTIVE) throw conflict(`At most ${MAX_ACTIVE} imports can run at once in one mailbox.`);

  const id = randomId("imp");
  const job = await c.env.IMPORTS.getByName(id).start({
    id,
    mailbox_id: mailbox.id,
    provider: provider.id,
    config: {
      host,
      port,
      security,
      username,
      password,
      include_trash_and_junk: body.include_trash_and_junk ?? false,
    },
  });
  return c.json(job, 201);
});

importRoutes.get("/mailboxes/:mailbox/imports/:id", async (c) => {
  const mailbox = await open(c);
  const [job] = await toJobs(c.env, [await getRow(c, mailbox.id)]);
  return c.json(job);
});

/** Stops an import if it is running, and removes it from the list. Mail it imported stays. */
importRoutes.delete("/mailboxes/:mailbox/imports/:id", async (c) => {
  const mailbox = await open(c);
  const row = await getRow(c, mailbox.id);
  await c.env.IMPORTS.getByName(row.id).cancel();
  await db(c.env).delete(imports).where(eq(imports.id, row.id));
  return c.body(null, 204);
});

/**
 * Stores one message from an export file. `folder` (an ID or role) or
 * `folder_name` (created when missing) says where it goes, unless the
 * message carries Google Takeout's labels. The same message uploaded again
 * is recognized and not stored twice.
 */
importRoutes.post("/mailboxes/:mailbox/imports/messages", async (c) => {
  const mailbox = await open(c);
  const q = c.req.query();
  let chosen: ImportFolder;
  if (q.folder_name !== undefined && q.folder_name !== "") {
    const name = cleanFolderName(q.folder_name, "/");
    if (!name) throw badRequest("folder_name is not a usable folder name.");
    // A file named after a role folder, such as Thunderbird's Inbox or Sent, goes to that folder.
    const role = roleByName(name);
    chosen = role ? { role } : { name };
  } else {
    const ref = q.folder ? folderRef(q.folder) : "inbox";
    if (typeof ref === "number") {
      const folder = await mailboxStub(c.env, mailbox.id).getFolder(ref);
      chosen = folder.role ? { role: folder.role } : { name: folder.name };
    } else {
      chosen = { role: ref };
    }
  }
  const raw = toCrlf(await readRaw(c));
  if (raw.length > MAX_MESSAGE_BYTES) throw new ApiError(413, "payload_too_large", "Messages are limited to 25 MiB.");
  const { parsed, index, search } = await indexMessage(raw);
  const { folder, flags } = filePlacement(parsed.fields, chosen);
  const key = `file:${await sha256Hex(raw)}`;
  const stub = mailboxStub(c.env, mailbox.id);
  const duplicate: ImportMessageResult = { status: "duplicate", id: null, folder_id: null };
  if ((await stub.importExisting([{ key, folder, message_id: index.message_id }]))[0]) return c.json(duplicate);

  const r2Key = await putRaw(c.env, mailbox.id, raw);
  let result;
  try {
    [result] = await stub.importMessages(
      [
        {
          r2_key: r2Key,
          size: raw.length,
          received_at: optionalInt(q.received_at, "received_at") ?? index.date ?? Date.now(),
          index,
          search,
          key,
          folder,
          flags,
        },
      ],
      mailbox.quota_bytes,
    );
  } catch (err) {
    // The mailbox may have stored it and only its answer been lost: keep the body then.
    await deleteUnreferenced(c.env, mailbox.id, [r2Key]);
    throw err;
  }
  if (result?.status !== "stored") {
    await c.env.MESSAGES.delete(r2Key);
    if (result?.status === "full") throw new ApiError(507, "mailbox_full", "The mailbox is over its quota.");
    return c.json(duplicate);
  }
  const stored: ImportMessageResult = { status: "stored", id: result.id, folder_id: result.folder_id };
  return c.json(stored, 201);
});
