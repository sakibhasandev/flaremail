// /v1/install-count: whether this deployment tells flaremail's install counter
// that it exists, once a day, and what it sends (install-count.ts). Owner only.

import { Hono } from "hono";
import type { InstallCountSettings, InstallCountStatus } from "@flaremail/api";
import { requireOwner } from "../../auth/context";
import { installCountStatus, setInstallCount } from "../../install-count";
import { badRequest } from "../../lib/errors";
import { readJson, type HonoEnv } from "../util";

export const installCountRoutes = new Hono<HonoEnv>();

installCountRoutes.get("/install-count", async (c) => {
  requireOwner(c.get("auth"));
  const res: InstallCountStatus = await installCountStatus(c.env);
  return c.json(res);
});

installCountRoutes.put("/install-count", async (c) => {
  requireOwner(c.get("auth"));
  const body = await readJson<Partial<InstallCountSettings>>(c);
  if (typeof body.enabled !== "boolean") throw badRequest("enabled must be true or false.");
  const res: InstallCountStatus = await setInstallCount(c.env, body.enabled);
  return c.json(res);
});
