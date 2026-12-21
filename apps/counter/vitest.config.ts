import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest(async () => ({
      wrangler: { configPath: "./wrangler.jsonc" },
      remoteBindings: false,
      miniflare: {
        bindings: { TEST_MIGRATIONS: await readD1Migrations(path.join(import.meta.dirname, "migrations")) },
      },
    })),
  ],
  test: {
    setupFiles: ["./test/setup.ts"],
    // `pnpm coverage` (scripts/coverage.mjs) measures what the tests run, for fallow's CRAP scores.
    coverage: { provider: "istanbul", reporter: ["json"], include: ["src/**/*.ts"] },
  },
});
