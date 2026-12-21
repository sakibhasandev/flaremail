import { readFile } from "node:fs/promises";
import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

/** Imports the update workflow (src/updates.ts) as a string, as the `rules` in wrangler.jsonc have the Worker's build do. */
const textFiles = {
  name: "text-files",
  enforce: "pre" as const,
  async load(id: string) {
    return id.endsWith(".yml") ? `export default ${JSON.stringify(await readFile(id, "utf8"))}` : null;
  },
};

export default defineConfig({
  test: {
    projects: [
      {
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
        test: { name: "cloudflare", include: ["test/*.test.ts"], setupFiles: ["./test/setup.ts"] },
      },
      // flaremail on a platform that is not Cloudflare, in Node (test/node/platform.ts).
      { plugins: [textFiles], test: { name: "node", include: ["test/node/*.test.ts"], environment: "node" } },
    ],
    // `pnpm coverage` (scripts/coverage.mjs) measures what the tests run, for fallow's CRAP scores.
    coverage: { provider: "istanbul", reporter: ["json"], include: ["src/**/*.ts"] },
  },
});
