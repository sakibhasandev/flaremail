// drizzle-kit settings for the directory, flaremail's D1 database. Wrangler
// applies these migrations (`pnpm run db:migrate` at the repository root).
//
// They stay in apps/worker, unlike the mailbox's: wrangler.jsonc names their folder, on a line
// that the Deploy to Cloudflare button writes the database's ID next to in each copy. Changing
// that line would stop every copy's next update on a conflict (scripts/update-from-upstream.sh).
import { defineConfig } from "drizzle-kit";

export default defineConfig({
  dialect: "sqlite",
  schema: "./src/directory/schema.ts",
  out: "../../apps/worker/migrations/directory",
});
