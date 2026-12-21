// Onboarding's part that is the same on every host. Setting up what the host provides, such as
// the web inbox's address and signing in, is the platform's own
// (apps/worker/src/cloudflare/routes.ts): where setup stands (GET /onboarding), proving that the
// browser belongs to the person who deployed (POST /onboarding/session), and finishing.

import { Hono } from "hono";
import { eq } from "drizzle-orm";
import type { User } from "@flaremail/api";
import type { Platform } from "../../platform";
import { allDomainNames, firstOwner, getUserByEmail, toUsers, type UserRow } from "../../directory/directory";
import { users } from "../../directory/schema";
import { splitAddress } from "../../lib/address";
import { randomId } from "../../lib/crypto";
import { badRequest, forbidden } from "../../lib/errors";
import { readJson, requireString, type HonoEnv } from "../util";

export const onboardingRoutes = new Hono<HonoEnv>();

/** Every setup route but the status and the session needs the setup session, which the app middleware turned into `setup`. */
export function requireSetup(auth: HonoEnv["Variables"]["auth"] | undefined): void {
  if (auth?.kind !== "setup") throw forbidden("Open this page from the start to continue setting up.");
}

export async function userResponse(env: Platform, row: UserRow): Promise<User> {
  return (await toUsers(env.db, [row], await allDomainNames(env.db)))[0]!;
}

/** The person who deployed. Their address is who signs in to the web inbox as the owner. */
onboardingRoutes.put("/onboarding/owner", async (c) => {
  requireSetup(c.get("auth"));
  const body = await readJson<{ email: string }>(c);
  const email = requireString(body.email, "email", 320).toLowerCase();
  if (!splitAddress(email)) throw badRequest("Invalid email address.");
  const d = c.env.db;
  const owner = await firstOwner(d);
  const taken = await getUserByEmail(c.env.db, email);
  if (owner && owner.email === email) return c.json(await userResponse(c.env, owner));
  if (taken) {
    // Someone added under People becomes the owner instead.
    await d.update(users).set({ role: "owner" }).where(eq(users.id, taken.id));
    if (owner) await d.delete(users).where(eq(users.id, owner.id));
  } else if (owner) {
    await d.update(users).set({ email }).where(eq(users.id, owner.id));
  } else {
    await d.insert(users).values({ id: randomId("usr"), email, role: "owner", created_at: Date.now() });
  }
  return c.json(await userResponse(c.env, (await getUserByEmail(c.env.db, email))!));
});
