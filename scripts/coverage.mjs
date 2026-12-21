#!/usr/bin/env node
// Runs the tests of the apps that have them with coverage on, and merges what they ran into
// coverage/coverage-final.json, which fallow reads (`health.coverage` in .fallowrc.json) for
// its CRAP scores instead of guessing from which files the tests import.
//
// Usage: pnpm coverage, then fallow. The worker's tests serve the built web inbox, so build it
// first (pnpm build) on a fresh checkout.

import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..");
const APPS = ["apps/worker", "apps/web", "apps/counter"];
const OUT = path.join(ROOT, "coverage", "coverage-final.json");

const merged = {};
for (const app of APPS) {
  const dir = path.join(ROOT, app);
  const report = path.join(dir, "coverage", "coverage-final.json");
  rmSync(report, { force: true });
  execFileSync("pnpm", ["exec", "vitest", "run", "--coverage"], { cwd: dir, stdio: "inherit", shell: process.platform === "win32" });
  // Each app measures its own src, so no file is in two reports.
  for (const [file, data] of Object.entries(JSON.parse(readFileSync(report, "utf8")))) {
    if (file in merged) throw new Error(`${file} is in more than one coverage report`);
    merged[file] = data;
  }
}
mkdirSync(path.dirname(OUT), { recursive: true });
writeFileSync(OUT, JSON.stringify(merged));
console.log(`Coverage of ${Object.keys(merged).length} files written to ${path.relative(ROOT, OUT)}`);
