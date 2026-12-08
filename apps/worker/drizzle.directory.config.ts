// drizzle-kit settings for the directory, flaremail's D1 database. Wrangler
// applies these migrations (`pnpm run db:migrate` at the repository root).
import { defineConfig } from "drizzle-kit";

export default defineConfig({
  dialect: "sqlite",
  schema: "./src/directory/schema.ts",
  out: "./migrations/directory",
});
