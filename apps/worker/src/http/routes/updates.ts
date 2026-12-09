// /v1/updates: which release this deployment runs, the latest release, and the
// workflow that keeps the owner's copy up to date (updates.ts). Owner only.

import { Hono } from "hono";
import type { UpdateSettings, UpdateStatus } from "@flaremail/api";
import { requireOwner } from "../../auth/context";
import { setGithubCopy, updateStatus } from "../../updates";
import { badRequest } from "../../lib/errors";
import { readJson, type HonoEnv } from "../util";

export const updateRoutes = new Hono<HonoEnv>();

updateRoutes.get("/updates", async (c) => {
  requireOwner(c.get("auth"));
  const res: UpdateStatus = await updateStatus(c.env);
  return c.json(res);
});

updateRoutes.put("/updates", async (c) => {
  requireOwner(c.get("auth"));
  const body = await readJson<Partial<UpdateSettings>>(c);
  if (body.copy !== null && typeof body.copy !== "string") throw badRequest("copy must be an address on GitHub, or null.");
  await setGithubCopy(c.env, body.copy);
  const res: UpdateStatus = await updateStatus(c.env, true);
  return c.json(res);
});

updateRoutes.post("/updates/check", async (c) => {
  requireOwner(c.get("auth"));
  const res: UpdateStatus = await updateStatus(c.env, true);
  return c.json(res);
});
