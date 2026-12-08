// drizzle-kit settings for the database inside each Mailbox Durable Object.
// The Worker bundles these migrations (migrations/mailbox/migrations.js), and
// each mailbox applies the ones it lacks when it starts.
import { defineConfig } from "drizzle-kit";

export default defineConfig({
  dialect: "sqlite",
  driver: "durable-sqlite",
  schema: "./src/mailbox/schema.ts",
  out: "./migrations/mailbox",
});
