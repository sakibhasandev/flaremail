// When setup counts as done: a deployment whose owner signs in through Access
// on the web hostname is set up, whether or not onboarding ever ran, as for a
// directory made before onboarding existed.

import { describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import type { OnboardingStatus } from "@flaremail/api";
import { api, json, web } from "./helpers";
import { invalidateConfig } from "../src/config";

describe("setup state", () => {
  it("never asks for the token on the web hostname, and the owner's sign-in closes setup", async () => {
    // An owner from before onboarding, without the setting that says setup is done.
    await env.DB.prepare("DELETE FROM settings WHERE key = 'setup_completed_at'").run();
    await env.DB.prepare("INSERT OR IGNORE INTO users (id, email, role, created_at) VALUES ('usr_old', 'owner@example.com', 'owner', 1)").run();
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
