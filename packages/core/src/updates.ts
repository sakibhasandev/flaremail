// Telling the owner about new flaremail releases, and helping their copy of
// flaremail keep itself up to date.
//
// Once a day (engine.ts, dailyTasks), and when the owner opens Admin after a
// day without a check, the Worker reads the releases feed of flaremail's
// GitHub repository: the public page a feed reader would read. It sends
// nothing about the deployment. The feed is a web page rather than GitHub's
// API, whose limit on unauthenticated calls is per IP address and so shared
// by every Worker behind the same Cloudflare addresses. The latest release is
// the highest tag such as v1.2.0, the one copies update to
// (scripts/update-from-upstream.sh); a pre-release such as v1.2.0-rc.1 is not.
//
// A copy updates itself through the Update flaremail workflow, which the
// Deploy to Cloudflare button leaves out with the rest of .github. The button
// does copy github/workflows/update.yml, the same file, which the Worker
// bundles: Admin links to GitHub's page that creates the workflow in the copy
// with it filled in, so adding it is one click on Commit. The copy's address
// comes from the build (apps/web/github-copy.ts) or from the owner. The same
// check looks on GitHub for the workflow in the copy, which works only for a
// public repository.

import type { GitHubCopy, Release, UpdateStatus } from "@flaremail/api";
import type { Platform } from "./platform";
import { SETTING } from "./config";
import { getSetting, removeSetting, setSetting } from "./directory/directory";
import { badRequest } from "./lib/errors";
import { VERSION } from "./version";
import updateWorkflow from "../../../github/workflows/update.yml";

export const RELEASES_FEED = "https://github.com/sakibhasandev/flaremail/releases.atom";
/** Where GitHub runs the workflow from, in the copy. */
export const WORKFLOW_PATH = ".github/workflows/update.yml";
export { updateWorkflow };

const DAY_MS = 24 * 60 * 60_000;
/** After a failed check, how soon the owner's page tries again. */
const RETRY_MS = 60 * 60_000;
/** How long the owner's page waits for GitHub. */
const PAGE_TIMEOUT_MS = 5_000;
const TIMEOUT_MS = 15_000;
const GITHUB_HEADERS = { "User-Agent": "flaremail" };

type WorkflowState = UpdateStatus["workflow"];

/** The last check, as the updateCheck setting holds it. */
interface Check {
  at: number;
  error: string | null;
  /** From the last check that worked, so a failed check keeps it. */
  latest: Release | null;
  /** Whether the copy had the workflow, and which copy was looked at. */
  workflow: WorkflowState;
  workflow_repo: string | null;
}

// ---------------------------------------------------------------- versions and the feed

const SEMVER = /^(\d+)\.(\d+)\.(\d+)$/;

/** Negative when `a` is older than `b`, positive when newer; null when either is not a version such as 1.2.0. */
export function compareVersions(a: string, b: string): number | null {
  const pa = SEMVER.exec(a);
  const pb = SEMVER.exec(b);
  if (!pa || !pb) return null;
  for (let i = 1; i <= 3; i++) {
    const d = Number(pa[i]) - Number(pb[i]);
    if (d !== 0) return d;
  }
  return 0;
}

/**
 * The latest release in GitHub's releases feed, or null when it lists none. Each `<entry>` links
 * to its release page, `…/releases/tag/<tag>`, and says when it was last `<updated>`. Release
 * notes are in the entry too, but escaped, so they cannot pass for either.
 */
export function latestInFeed(xml: string): Release | null {
  let latest: Release | null = null;
  for (const entry of xml.split("<entry>").slice(1)) {
    const link = /<link\b[^>]*\bhref="(https:\/\/github\.com\/[^"]+\/releases\/tag\/v([^"]+))"/.exec(entry);
    const updated = Date.parse(/<updated>([^<]+)<\/updated>/.exec(entry)?.[1] ?? "");
    if (!link || !SEMVER.test(link[2]!) || !Number.isFinite(updated)) continue;
    const version = link[2]!;
    if (latest && (compareVersions(version, latest.version) ?? 0) <= 0) continue;
    latest = { version, url: link[1]!, published_at: updated };
  }
  return latest;
}

async function fetchLatest(timeoutMs: number): Promise<Release | null> {
  let res: Response;
  try {
    res = await fetch(RELEASES_FEED, {
      headers: { ...GITHUB_HEADERS, Accept: "application/atom+xml" },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    const timedOut = err instanceof Error && err.name === "TimeoutError";
    throw new Error(timedOut ? "GitHub did not answer in time." : "Could not reach GitHub.");
  }
  if (!res.ok) {
    await res.body?.cancel();
    throw new Error(`GitHub answered ${res.status}.`);
  }
  const xml = await res.text();
  if (!xml.includes("<feed")) throw new Error("GitHub sent something other than the releases feed.");
  return latestInFeed(xml);
}

// ---------------------------------------------------------------- the copy on GitHub

const OWNER = "[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})";
const NAME = "[A-Za-z0-9._-]{1,100}";
const BRANCH = /^[^\s~^:?*[\\\0-\x1f\x7f]{1,255}$/;

/**
 * A copy's address as the owner may enter it: `you/flaremail`, `https://github.com/you/flaremail`
 * (with `.git`, or a trailing slash), or with the branch, `https://github.com/you/flaremail/tree/production`.
 */
export function parseCopy(input: string): { repo: string; branch: string | null } | null {
  const s = input.trim();
  const m =
    new RegExp(`^(?:https?://)?(?:www\\.)?github\\.com/(${OWNER})/(${NAME}?)(?:\\.git)?(?:/tree/(.+?))?/?$`).exec(s) ??
    new RegExp(`^(${OWNER})/(${NAME}?)(?:\\.git)?$`).exec(s);
  if (!m) return null;
  const name = m[2]!;
  if (name === "." || name === "..") return null;
  let branch: string | null = null;
  try {
    if (m[3]) branch = decodeURIComponent(m[3]);
  } catch {
    // A stray `%`, which no address GitHub shows has.
    return null;
  }
  if (branch !== null && (!BRANCH.test(branch) || branch.includes(".."))) return null;
  return { repo: `${m[1]}/${name}`, branch };
}

/** What the build recorded about the copy it was made from (apps/web/github-copy.ts), if anything. */
async function builtFrom(env: Platform): Promise<{ repo: string; branch: string | null } | null> {
  const res = await env.assets.fetch(new Request("https://assets.invalid/github-copy.json"));
  // A build without it gets the inbox's page from the single-page fallback.
  if (!res.ok || !res.headers.get("Content-Type")?.includes("json")) {
    await res.body?.cancel();
    return null;
  }
  try {
    const v = (await res.json()) as { repo?: unknown; branch?: unknown };
    const parsed = typeof v.repo === "string" ? parseCopy(v.repo) : null;
    if (!parsed) return null;
    return { repo: parsed.repo, branch: typeof v.branch === "string" && BRANCH.test(v.branch) ? v.branch : null };
  } catch {
    return null;
  }
}

/** The owner's copy: as they entered it, or else as the build found it. The branch defaults to `main`. */
async function githubCopy(env: Platform): Promise<GitHubCopy | null> {
  const [raw, built] = await Promise.all([getSetting(env.db, SETTING.githubCopy), builtFrom(env)]);
  let entered: { repo: string; branch: string | null } | null = null;
  try {
    entered = raw ? (JSON.parse(raw) as { repo: string; branch: string | null }) : null;
  } catch {
    entered = null;
  }
  const copy = entered ?? built;
  if (!copy) return null;
  const branch =
    copy.branch ?? (built && built.repo.toLowerCase() === copy.repo.toLowerCase() ? built.branch : null) ?? "main";
  return { repo: copy.repo, branch, url: `https://github.com/${copy.repo}` };
}

const branchPath = (branch: string) => branch.split("/").map(encodeURIComponent).join("/");

/** GitHub's page that creates the workflow in the copy, with its name and contents filled in. */
function addWorkflowUrl(copy: GitHubCopy): string {
  const query = new URLSearchParams({ filename: WORKFLOW_PATH, value: updateWorkflow });
  return `${copy.url}/new/${branchPath(copy.branch)}?${query}`;
}

/**
 * Whether the copy has the workflow, from its page on GitHub. GitHub answers 404 for a private
 * repository as for a missing file, so a 404 counts as missing only when the repository's own page
 * is there.
 */
async function findWorkflow(copy: GitHubCopy, timeoutMs: number): Promise<WorkflowState> {
  const head = async (url: string) => {
    const res = await fetch(url, { method: "HEAD", headers: GITHUB_HEADERS, redirect: "manual", signal: AbortSignal.timeout(timeoutMs) });
    await res.body?.cancel();
    return res.status;
  };
  try {
    const file = await head(`${copy.url}/blob/${branchPath(copy.branch)}/${WORKFLOW_PATH}`);
    if (file === 200) return "found";
    if (file !== 404) return "unknown";
    return (await head(copy.url)) === 200 ? "missing" : "unknown";
  } catch {
    return "unknown";
  }
}

/** Stores the copy's address as the owner entered it, or forgets it with null. */
export async function setGithubCopy(env: Platform, input: string | null): Promise<void> {
  if (input === null || !input.trim()) {
    await removeSetting(env.db, SETTING.githubCopy);
    return;
  }
  const copy = parseCopy(input);
  if (!copy) throw badRequest("Enter your copy's address on GitHub, such as https://github.com/you/flaremail.");
  await setSetting(env.db, SETTING.githubCopy, JSON.stringify(copy));
}

// ---------------------------------------------------------------- checks

async function readCheck(env: Platform): Promise<Check | null> {
  const raw = await getSetting(env.db, SETTING.updateCheck);
  if (!raw) return null;
  try {
    const c = JSON.parse(raw) as Partial<Check>;
    if (typeof c.at !== "number") return null;
    return { at: c.at, error: c.error ?? null, latest: c.latest ?? null, workflow: c.workflow ?? "unknown", workflow_repo: c.workflow_repo ?? null };
  } catch {
    return null;
  }
}

/**
 * Reads the latest release from GitHub, and looks for the workflow in the copy, and stores both. A
 * failed check keeps the release the last one found.
 */
export async function checkForUpdates(env: Platform, timeoutMs = TIMEOUT_MS): Promise<Check> {
  const [previous, copy] = await Promise.all([readCheck(env), githubCopy(env)]);
  const check: Check = {
    at: Date.now(),
    error: null,
    latest: previous?.latest ?? null,
    workflow: "unknown",
    workflow_repo: copy ? `${copy.repo}@${copy.branch}` : null,
  };
  const [latest, workflow] = await Promise.allSettled([
    fetchLatest(timeoutMs),
    copy ? findWorkflow(copy, timeoutMs) : Promise.resolve<WorkflowState>("unknown"),
  ]);
  if (latest.status === "fulfilled") check.latest = latest.value;
  else check.error = latest.reason instanceof Error ? latest.reason.message : String(latest.reason);
  if (workflow.status === "fulfilled") check.workflow = workflow.value;
  await setSetting(env.db, SETTING.updateCheck, JSON.stringify(check));
  return check;
}

/**
 * What Admin shows. GitHub is read first when the last check is a day old (an hour, after a
 * failure), when it looked at another copy than the one now set, or when `now` asks for it.
 */
export async function updateStatus(env: Platform, now = false): Promise<UpdateStatus> {
  const [stored, copy] = await Promise.all([readCheck(env), githubCopy(env)]);
  let check = stored;
  const copyKey = copy ? `${copy.repo}@${copy.branch}` : null;
  if (now || !check || Date.now() - check.at > (check.error ? RETRY_MS : DAY_MS) || check.workflow_repo !== copyKey) {
    check = await checkForUpdates(env, PAGE_TIMEOUT_MS);
  }
  const latest = check.latest;
  return {
    version: VERSION,
    latest,
    update_available: latest !== null && (compareVersions(latest.version, VERSION) ?? 0) > 0,
    checked_at: check.at,
    check_error: check.error,
    copy,
    workflow: copy ? check.workflow : "unknown",
    add_workflow_url: copy ? addWorkflowUrl(copy) : null,
  };
}
