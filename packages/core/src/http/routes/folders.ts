// A mailbox's folders.

import { Hono } from "hono";
import type { CreateFolderRequest, EmptyFolderResult, UpdateFolderRequest } from "@flaremail/api";
import { badRequest } from "../../lib/errors";
import { optionalInt, readJson, requireString, type HonoEnv } from "../util";
import { folderRef, openMailbox } from "./mailbox-request";

export const folderRoutes = new Hono<HonoEnv>();

folderRoutes.get("/mailboxes/:mailbox/folders", async (c) => {
  const { stub } = await openMailbox(c, "read");
  return c.json({ items: await stub.listFolders(), next_cursor: null });
});

folderRoutes.post("/mailboxes/:mailbox/folders", async (c) => {
  const { stub } = await openMailbox(c, "write");
  const body = await readJson<CreateFolderRequest>(c);
  return c.json(await stub.createFolder(requireString(body.name, "name", 255)), 201);
});

folderRoutes.get("/mailboxes/:mailbox/folders/:folder", async (c) => {
  const { stub } = await openMailbox(c, "read");
  return c.json(await stub.getFolder(folderRef(c.req.param("folder"))));
});

folderRoutes.patch("/mailboxes/:mailbox/folders/:folder", async (c) => {
  const { stub } = await openMailbox(c, "write");
  const body = await readJson<UpdateFolderRequest>(c);
  if (body.name !== undefined && typeof body.name !== "string") throw badRequest("name must be text.");
  if (body.subscribed !== undefined && typeof body.subscribed !== "boolean") throw badRequest("subscribed must be true or false.");
  return c.json(await stub.updateFolder(folderRef(c.req.param("folder")), body));
});

folderRoutes.delete("/mailboxes/:mailbox/folders/:folder", async (c) => {
  const { stub } = await openMailbox(c, "write");
  await stub.deleteFolder(folderRef(c.req.param("folder")));
  return c.body(null, 204);
});

folderRoutes.post("/mailboxes/:mailbox/folders/:folder/empty", async (c) => {
  const { stub } = await openMailbox(c, "write");
  const result: EmptyFolderResult = { deleted: await stub.emptyFolder(folderRef(c.req.param("folder"))) };
  return c.json(result);
});

folderRoutes.get("/mailboxes/:mailbox/folders/:folder/uids", async (c) => {
  const { stub } = await openMailbox(c, "read");
  const removedSince = optionalInt(c.req.query("removed_since"), "removed_since");
  return c.json(await stub.folderUids(folderRef(c.req.param("folder")), removedSince));
});
