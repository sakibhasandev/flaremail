#!/usr/bin/env node
// Runs before `wrangler d1 migrations apply`. It stops the deploy with an
// explanation when the D1 database was made by a flaremail version from
// before the Drizzle baseline (commit 1467d77, 2026-12-08). Those databases
// recorded the old migrations, 0001_directory.sql to 0003_onboarding.sql,
// and the baseline that replaced them (0000_directory.sql) cannot be applied
// on top of them: it would fail on "table already exists".
//
// Usage: node scripts/check-d1-baseline.mjs <wrangler d1 options>, such as
// --remote, or --local -c ../../wrangler.jsonc.

import { execFileSync } from "node:child_process";

const OLD_MIGRATIONS = ["0001_directory.sql", "0002_imports.sql", "0003_onboarding.sql"];
const BASELINE = "0000_directory.sql";

function appliedMigrations() {
  const args = ["d1", "execute", "DB", ...process.argv.slice(2), "--json", "--command", "SELECT name FROM d1_migrations"];
  let out;
  try {
    out = execFileSync("wrangler", args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      shell: process.platform === "win32",
    });
  } catch (err) {
    const text = `${err.stdout ?? ""}\n${err.stderr ?? ""}`;
    // A new database has no migrations table yet.
    if (/no such table: d1_migrations/i.test(text)) return [];
    // Anything else (network, sign-in) is left to the migrate step, which
    // reports it with more context.
    console.warn(`Could not read which D1 migrations were applied, so the check for an old database was skipped.\n${text.trim()}`);
    return null;
  }
  return JSON.parse(out).flatMap((r) => r.results ?? []).map((r) => r.name);
}

const applied = appliedMigrations();
if (applied && OLD_MIGRATIONS.some((n) => applied.includes(n)) && !applied.includes(BASELINE)) {
  console.error(`
This flaremail version cannot upgrade this deployment, and nothing was changed.

Its D1 database was made by a flaremail version from before 2026-12-08
(commit 1467d77), which changed how the database and each mailbox store
their data. This version needs a new D1 database and new mailboxes.

- To keep this deployment and its mail, stay on the version you have:
  revert this update in your copy, or disable its Update flaremail workflow.
- To use this version, deploy flaremail again into a new D1 database and
  new mailboxes. Mail in this deployment is not carried over.
`);
  process.exit(1);
}
