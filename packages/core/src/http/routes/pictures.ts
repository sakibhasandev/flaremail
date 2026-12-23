// Mailboxes' pictures: setting, removing and showing them.

import { Hono } from "hono";
import { MAX_PICTURE_BYTES } from "@flaremail/api";
import { canManageMailbox, requireMailbox, requireUser } from "../../auth/context";
import { getMailbox, listMailboxes, type MailboxRow } from "../../directory/directory";
import { ApiError, badRequest, notFound } from "../../lib/errors";
import { readPicture, removePicture, setPicture } from "../../pictures";
import type { Ctx, HonoEnv } from "../util";

export const pictureRoutes = new Hono<HonoEnv>();

/** The mailbox in the path, for the people who can open it, as in Gmail, and for the admins who manage it. */
async function picturedMailbox(c: Ctx): Promise<MailboxRow> {
  const auth = c.get("auth");
  const id = c.req.param("mailbox")!;
  if (!(await canManageMailbox(c.env, auth, id))) return requireMailbox(c.env, auth, id, "write");
  const mailbox = await getMailbox(c.env.db, id);
  if (!mailbox) throw notFound("Mailbox");
  return mailbox;
}

async function readPictureBody(c: Ctx): Promise<Uint8Array> {
  const tooLarge = () => new ApiError(413, "payload_too_large", "Pictures are limited to 1 MiB.");
  if (Number(c.req.header("Content-Length") ?? 0) > MAX_PICTURE_BYTES) throw tooLarge();
  const bytes = new Uint8Array(await c.req.arrayBuffer());
  if (bytes.length === 0) throw badRequest("The request body must be an image.");
  if (bytes.length > MAX_PICTURE_BYTES) throw tooLarge();
  return bytes;
}

pictureRoutes.put("/mailboxes/:mailbox/picture", async (c) => {
  const mailbox = await picturedMailbox(c);
  await setPicture(c.env, mailbox, await readPictureBody(c));
  return c.json((await listMailboxes(c.env.db, [mailbox.id]))[0]);
});

pictureRoutes.delete("/mailboxes/:mailbox/picture", async (c) => {
  await removePicture(c.env, await picturedMailbox(c));
  return c.body(null, 204);
});

/**
 * A picture, for anyone on this deployment who was given its ID: with a mailbox of theirs, or
 * with mail from it. IDs are random, so no one finds the picture of a mailbox they know nothing of.
 */
pictureRoutes.get("/pictures/:picture", async (c) => {
  const auth = c.get("auth");
  if (auth.kind === "access") requireUser(auth);
  const picture = await readPicture(c.env, c.req.param("picture"));
  if (!picture) throw notFound("Picture");
  return new Response(picture.bytes, {
    headers: {
      "Content-Type": picture.type,
      "Content-Security-Policy": "sandbox; default-src 'none'",
      "X-Content-Type-Options": "nosniff",
      // A changed picture has another ID, so a copy of this one is never out of date.
      "Cache-Control": "private, max-age=604800, immutable",
    },
  });
});
