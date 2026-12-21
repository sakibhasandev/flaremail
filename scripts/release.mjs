#!/usr/bin/env node
// Makes a flaremail release: sets "version" in the root package.json, commits
// it on main and tags the commit, such as v1.2.0. It pushes nothing; it prints
// the commands that publish the release.
//
// The version in package.json is how a deployment knows which release it
// runs (packages/core/src/version.ts). Admin compares it with the latest release
// to say when an update is out, so the tag and package.json must agree:
// tagging by hand without this script would leave every updated copy saying
// it runs the previous release.
//
// Usage: pnpm release 1.2.0

import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";

const SEMVER = /^(\d+)\.(\d+)\.(\d+)$/;

function fail(message) {
  console.error(message);
  process.exit(1);
}

const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();

/** Negative when a is older than b, positive when newer. */
function compare(a, b) {
  const pa = SEMVER.exec(a).slice(1).map(Number);
  const pb = SEMVER.exec(b).slice(1).map(Number);
  for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i] - pb[i];
  return 0;
}

const version = (process.argv[2] ?? "").replace(/^v/, "");
if (!SEMVER.test(version)) fail("Usage: pnpm release <version>, such as pnpm release 1.2.0");
const tag = `v${version}`;

const root = git("rev-parse", "--show-toplevel");
process.chdir(root);

if (git("symbolic-ref", "--short", "-q", "HEAD") !== "main") fail("Release from main: check it out first.");
if (git("status", "--porcelain")) fail("Commit or stash your changes first: the release commit holds only the version.");
if (git("tag", "--list", tag)) fail(`${tag} already exists.`);

// Copies get the update workflow from github/workflows (the Deploy button leaves
// .github out), so both copies must be the same in every release.
const WORKFLOWS = [".github/workflows/update.yml", "github/workflows/update.yml"];
const [ran, copied] = WORKFLOWS.map((f) => readFileSync(f, "utf8"));
if (ran !== copied) fail(`${WORKFLOWS[0]} and ${WORKFLOWS[1]} differ. Make them the same, then release.`);

const file = "package.json";
const text = readFileSync(file, "utf8");
const current = JSON.parse(text).version;
if (!SEMVER.test(current ?? "")) fail(`${file} has no version such as "1.2.0".`);
if (compare(version, current) <= 0) fail(`${version} is not newer than ${current}, the version in ${file}.`);

// Only the version line changes, so the file keeps its formatting.
const updated = text.replace(/^(\s*"version":\s*)"[^"]*"/m, `$1"${version}"`);
writeFileSync(file, updated);
if (JSON.parse(updated).version !== version) fail(`Could not set the version in ${file}.`);

git("commit", "--quiet", "-m", `Release ${tag}`, "--", file);
git("tag", tag);

console.log(`Committed and tagged ${tag}. To publish it:

  git push origin main ${tag}
  gh release create ${tag} --title ${tag} --notes-file <release notes>

Copies take it within a day, and Admin tells owners whose copy does not.`);
