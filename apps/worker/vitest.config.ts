import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest(async () => ({
      wrangler: { configPath: "../../wrangler.jsonc" },
      // Workers AI has no local version: tests pass a stand-in (test/ai.test.ts), and
      // no test calls Cloudflare.
      remoteBindings: false,
      miniflare: {
        bindings: {
          TEST_MIGRATIONS: await readD1Migrations(path.join(import.meta.dirname, "migrations/directory")),
          // `localhost` is the web hostname, signed in as the owner without Access (dev only).
          WEB_HOSTNAME: "localhost",
          OWNER_EMAIL: "owner@example.com",
          DEV_AUTH_EMAIL: "owner@example.com",
          // Never the developer's real token from .dev.vars: a test must not reach
          // a real Cloudflare account. Tests that need a token pass their own.
          FLAREMAIL_CF_API_TOKEN: "",
        },
      },
    })),
  ],
  test: {
    include: ["test/*.test.ts"],
    setupFiles: ["./test/setup.ts"],
    // `pnpm coverage` (scripts/coverage.mjs) measures what the tests run, for fallow's CRAP scores.
    // Most of what they run is in packages/core.
    coverage: { provider: "istanbul", reporter: ["json"], include: ["src/**/*.ts", "../../packages/core/src/**/*.ts"], allowExternal: true },
  },
});
