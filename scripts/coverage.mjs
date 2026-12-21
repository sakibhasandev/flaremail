#!/usr/bin/env node
// Runs the tests of the workspaces that have them with coverage on, and merges what they ran into
// coverage/coverage-final.json, which fallow reads (`health.coverage` in .fallowrc.json) for
// its CRAP scores instead of guessing from which files the tests import.
//
// Usage: pnpm coverage, then fallow. The worker's tests serve the built web inbox, so build it
// first (pnpm build) on a fresh checkout.

import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..");
const WORKSPACES = ["packages/core", "apps/worker", "apps/web", "apps/counter"];
const OUT = path.join(ROOT, "coverage", "coverage-final.json");

/** Adds how often `more` ran each part of a file to `into`, which reports on the same file. */
function addCounts(into, more) {
  for (const map of ["statementMap", "fnMap", "branchMap"]) {
    if (JSON.stringify(into[map]) !== JSON.stringify(more[map])) throw new Error(`Two reports divide ${into.path} differently`);
  }
  for (const id in more.s) into.s[id] += more.s[id];
  for (const id in more.f) into.f[id] += more.f[id];
  for (const id in more.b) into.b[id] = into.b[id].map((n, i) => n + more.b[id][i]);
}

const merged = {};
for (const workspace of WORKSPACES) {
  const dir = path.join(ROOT, workspace);
  const report = path.join(dir, "coverage", "coverage-final.json");
  rmSync(report, { force: true });
  execFileSync("pnpm", ["exec", "vitest", "run", "--coverage"], { cwd: dir, stdio: "inherit", shell: process.platform === "win32" });
  // packages/core is in two reports: its own, and that of the Worker, whose tests run most of it.
  for (const [file, data] of Object.entries(JSON.parse(readFileSync(report, "utf8")))) {
    if (file in merged) addCounts(merged[file], data);
    else merged[file] = data;
  }
}
mkdirSync(path.dirname(OUT), { recursive: true });
writeFileSync(OUT, JSON.stringify(merged));
console.log(`Coverage of ${Object.keys(merged).length} files written to ${path.relative(ROOT, OUT)}`);
