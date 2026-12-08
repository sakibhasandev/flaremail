// When setup counts as done: a deployment whose owner signs in through Access
// on the web hostname is set up, whether or not onboarding ever ran, as for a
// directory made before onboarding existed.

import { describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import type { OnboardingStatus } from "@flaremail/api";
import { api, json, web } from "./helpers";
import { invalidateConfig, SETTING } from "../src/config";
import { db } from "../src/directory/db";
import { removeSetting } from "../src/directory/directory";
import { users } from "../src/directory/schema";

describe("setup state", () => {
  it("never asks for the token on the web hostname, and the owner's sign-in closes setup", async () => {
    // An owner from before onboarding, without the setting that says setup is done.
    await removeSetting(db(env), SETTING.setupCompletedAt);
    await db(env)
      .insert(users)
      .values({ id: "usr_old", email: "owner@example.com", role: "owner", created_at: 1 })
      .onConflictDoNothing();
    invalidateConfig();

    const onWeb = await json<OnboardingStatus>(web("/v1/onboarding"));
    expect(onWeb).toMatchObject({ complete: true, connected: false, setup: null, web_url: "http://localhost/" });

    // The sign-in above recorded it, so the API hostname no longer offers setup.
    invalidateConfig();
    const onApi = await json<OnboardingStatus>(api(null, "/v1/onboarding"));
    expect(onApi.complete).toBe(true);
    expect((await api(null, "/")).status).toBe(200);
  });
});
