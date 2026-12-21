import { readFile } from "node:fs/promises";
import { defineConfig } from "vitest/config";

/** Imports the update workflow (src/updates.ts) as a string, as the `rules` in wrangler.jsonc have the Worker's build do. */
const textFiles = {
  name: "text-files",
  enforce: "pre" as const,
  async load(id: string) {
    return id.endsWith(".yml") ? `export default ${JSON.stringify(await readFile(id, "utf8"))}` : null;
  },
};

// flaremail on a platform that is not Cloudflare, in Node (test/platform.ts). The tests of what it
// does run in the Workers runtime, in apps/worker/test.
export default defineConfig({
  plugins: [textFiles],
  test: {
    include: ["test/*.test.ts"],
    environment: "node",
    // `pnpm coverage` (scripts/coverage.mjs) measures what the tests run, for fallow's CRAP scores.
    coverage: { provider: "istanbul", reporter: ["json"], include: ["src/**/*.ts"] },
  },
});
