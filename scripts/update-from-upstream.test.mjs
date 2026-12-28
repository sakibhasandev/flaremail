// Tests update-from-upstream.sh on a small stand-in for flaremail's repository
// and on copies of it, all in a temporary folder. Nothing reaches the network.
//
// Run by `pnpm test`, or alone: node --test scripts/update-from-upstream.test.mjs
// UPDATE_SCRIPT tests another version of the script.

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const SCRIPT = process.env.UPDATE_SCRIPT ?? fileURLToPath(new URL("update-from-upstream.sh", import.meta.url));

const FORM = ".github/ISSUE_TEMPLATE/bug_report.yml";
const WORKFLOW = ".github/workflows/update.yml";
/** The files a release has outside .github. */
const FILES = ["README.md", "wrangler.jsonc", "package.json", "turbo.json", "a.ts", "b.ts"];
/** Seven files, as many as flaremail's .github had when a first update could fail over them. */
const GITHUB_FILES = [
  FORM,
  WORKFLOW,
  ".github/FUNDING.yml",
  ".github/PULL_REQUEST_TEMPLATE.md",
  ".github/ISSUE_TEMPLATE/config.yml",
  ".github/ISSUE_TEMPLATE/feature_request.yml",
  ".github/workflows/flaremail-ci.yml",
];

let root;
let upstream;
let copies = 0;

/** The environment without the machine's git settings, or what GitHub Actions sets when the tests run there. */
function environment(extra = {}) {
  const env = { ...process.env };
  for (const name of Object.keys(env)) if (/^(GIT_|GITHUB_|UPSTREAM_|BRANCH$)/.test(name)) delete env[name];
  const who = { NAME: "Test", EMAIL: "test@example.com" };
  for (const [key, value] of Object.entries(who)) env[`GIT_AUTHOR_${key}`] = env[`GIT_COMMITTER_${key}`] = value;
  return { ...env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", ...extra };
}

async function git(cwd, ...args) {
  return (await run("git", args, { cwd, env: environment() })).stdout.trim();
}

function write(dir, file, text) {
  mkdirSync(dirname(join(dir, file)), { recursive: true });
  writeFileSync(join(dir, file), text);
}

const read = (dir, file) => readFileSync(join(dir, file), "utf8");

/** A file of ten lines, so that changes to its first and last lines don't touch. */
const text = (file, { first = "first", last = "last" } = {}) =>
  [`${file}: ${first}`, ...Array.from({ length: 8 }, (_, i) => `line ${i + 2}`), last, ""].join("\n");

/** Commits these files to flaremail and tags the commit as a release. */
async function release(tag, files) {
  for (const [file, content] of Object.entries(files)) write(upstream, file, content);
  await git(upstream, "add", "-A");
  await git(upstream, "commit", "-qm", `Release ${tag}`);
  await git(upstream, "tag", tag);
}

/**
 * A copy of v1.1.0 as the Deploy button makes it, without .github or flaremail's history. `button`
 * is what the button changed in its first commit, and `owner` what the owner committed later.
 */
async function copy({ button = { "wrangler.jsonc": text("wrangler.jsonc", { last: "id" }) }, owner } = {}) {
  const dir = join(root, `copy-${++copies}`);
  const work = join(dir, "work");
  mkdirSync(work, { recursive: true });
  for (const file of FILES) write(work, file, await v110(file));
  for (const [file, content] of Object.entries(button)) write(work, file, content);
  await git(work, "init", "-q", "-b", "main");
  await git(work, "add", "-A");
  await git(work, "commit", "-qm", "Initial commit");
  if (owner) {
    for (const [file, content] of Object.entries(owner)) write(work, file, content);
    await git(work, "add", "-A");
    await git(work, "commit", "-qm", "My changes");
  }
  await git(dir, "clone", "-q", "--bare", "work", "origin.git");
  await git(work, "remote", "add", "origin", join(dir, "origin.git"));
  return work;
}

const v110 = async (file) => `${await git(upstream, "show", `v1.1.0:${file}`)}\n`;

/** Runs the script in a copy, and says what it printed and which files the copy's repository has then. */
async function update(work, tag, { actions = true } = {}) {
  const env = environment({ UPSTREAM_URL: upstream, UPSTREAM_REF: `refs/tags/${tag}`, ...(actions && { GITHUB_ACTIONS: "true" }) });
  const { code, stdout, stderr } = await run("bash", [SCRIPT], { cwd: work, env }).then(
    (r) => ({ code: 0, ...r }),
    (e) => e,
  );
  const origin = join(dirname(work), "origin.git");
  return {
    code,
    output: stdout + stderr,
    files: (await git(origin, "ls-tree", "-r", "--name-only", "main")).split("\n"),
    show: async (file) => `${await git(origin, "show", `main:${file}`)}\n`,
    message: await git(origin, "log", "-1", "--format=%B", "main"),
  };
}

const inGithub = (files) => files.filter((f) => f.startsWith(".github/"));

before(async () => {
  root = mkdtempSync(join(tmpdir(), "flaremail-update-"));
  upstream = join(root, "flaremail");
  mkdirSync(upstream);
  await git(upstream, "init", "-q", "-b", "main");
  const same = (files) => Object.fromEntries(files.map((f) => [f, text(f)]));
  await release("v1.0.0", { ...same(FILES), "a.ts": text("a.ts", { first: "old" }), [WORKFLOW]: text(WORKFLOW) });
  await release("v1.1.0", { "a.ts": text("a.ts"), ...same(GITHUB_FILES) });
  await release("v1.2.0", { "a.ts": text("a.ts", { first: "new" }) });
  await release("v1.3.0", { [FORM]: text(FORM, { first: "new" }), [WORKFLOW]: text(WORKFLOW, { first: "new" }), "b.ts": text("b.ts", { first: "new" }) });
});

after(() => rmSync(root, { recursive: true, force: true }));

describe("update-from-upstream.sh", { concurrency: true }, () => {
  it("brings a release into a button copy, and keeps the copy's changes", async () => {
    const r = await update(await copy(), "v1.2.0");
    assert.equal(r.code, 0, r.output);
    assert.match(r.output, new RegExp(`made from flaremail ${(await git(upstream, "rev-parse", "v1.1.0")).slice(0, 12)} `));
    assert.equal(await r.show("a.ts"), text("a.ts", { first: "new" }));
    assert.equal(await r.show("wrangler.jsonc"), text("wrangler.jsonc", { last: "id" }));
    assert.match(r.message, new RegExp(`^Flaremail-Upstream: ${await git(upstream, "rev-parse", "v1.2.0")}$`, "m"));
  });

  it("finds the commit a copy was made from, however many files .github had", async () => {
    const button = Object.fromEntries(["wrangler.jsonc", "package.json", "turbo.json", "README.md"].map((f) => [f, text(f, { last: "mine" })]));
    const r = await update(await copy({ button }), "v1.2.0");
    assert.equal(r.code, 0, r.output);
    assert.match(r.output, /files changed since: 4\)/);
    assert.equal(await r.show("README.md"), text("README.md", { last: "mine" }));
  });

  it("does not stop when a release changes a .github file the copy never had", async () => {
    const r = await update(await copy(), "v1.3.0");
    assert.equal(r.code, 0, r.output);
    assert.equal(await r.show("b.ts"), text("b.ts", { first: "new" }));
    assert.deepEqual(inGithub(r.files), []);
  });

  it("leaves the copy's own .github alone, and says when its update workflow is behind", async () => {
    const owner = { [WORKFLOW]: text(WORKFLOW), [FORM]: text(FORM, { first: "mine" }), ".github/dependabot.yml": "mine\n" };
    const r = await update(await copy({ owner }), "v1.3.0");
    assert.equal(r.code, 0, r.output);
    assert.deepEqual(inGithub(r.files), Object.keys(owner).sort());
    for (const [file, content] of Object.entries(owner)) assert.equal(await r.show(file), content);
    assert.match(r.output, /::warning::.*update\.yml differs/);
    assert.equal(await r.show("b.ts"), text("b.ts", { first: "new" }));
  });

  it("keeps updating a copy that has taken an update before", async () => {
    const work = await copy();
    assert.equal((await update(work, "v1.2.0")).code, 0);
    const r = await update(work, "v1.3.0");
    assert.equal(r.code, 0, r.output);
    assert.doesNotMatch(r.output, /First update/);
    assert.equal(await r.show("b.ts"), text("b.ts", { first: "new" }));
    assert.match((await update(work, "v1.3.0")).output, /Already up to date/);
  });

  it("stops when both changed the same lines outside .github, and changes nothing", async () => {
    const work = await copy({ owner: { "b.ts": text("b.ts", { first: "mine" }) } });
    const before = await git(work, "rev-parse", "HEAD");
    const r = await update(work, "v1.3.0");
    assert.equal(r.code, 1, r.output);
    assert.match(r.output, /::error::.* the same lines in: b\.ts\. /);
    assert.equal(await git(join(dirname(work), "origin.git"), "rev-parse", "main"), before);
  });

  describe("from a clone", { concurrency: true }, () => {
    it("does not stop over a .github file the copy never had", async () => {
      const r = await update(await copy(), "v1.3.0", { actions: false });
      assert.equal(r.code, 0, r.output);
      assert.equal(await r.show("b.ts"), text("b.ts", { first: "new" }));
      assert.ok(!r.files.includes(FORM));
    });

    it("takes flaremail's changes to a .github file the copy has", async () => {
      const r = await update(await copy({ owner: { [WORKFLOW]: text(WORKFLOW) } }), "v1.3.0", { actions: false });
      assert.equal(r.code, 0, r.output);
      assert.equal(await r.show(WORKFLOW), text(WORKFLOW, { first: "new" }));
    });

    it("leaves real conflicts to resolve, in .github too, and only those", async () => {
      const mine = { [WORKFLOW]: text(WORKFLOW, { first: "mine" }), "b.ts": text("b.ts", { first: "mine" }) };
      const work = await copy({ owner: mine });
      const r = await update(work, "v1.3.0", { actions: false });
      assert.equal(r.code, 1, r.output);
      assert.match(r.output, /the same lines in: \.github\/workflows\/update\.yml b\.ts\.\n/);
      for (const file of Object.keys(mine)) assert.match(read(work, file), /^<<<<<<< /m);
      assert.ok(!existsSync(join(work, FORM)));
    });
  });
});
