// Telling the owner about new releases, and the workflow that keeps their
// copy up to date: reading the latest release from GitHub's releases feed and
// looking for the workflow in the copy (GitHub answered by a stub), when the
// deployment does so, and what Admin gets back.

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { inArray } from "drizzle-orm";
import type { UpdateStatus } from "@flaremail/api";
import { SETTING } from "@flaremail/core/config";
import { getSetting, setSetting } from "@flaremail/core/directory/directory";
import { settings } from "@flaremail/core/directory/schema";
import { checkForUpdates, compareVersions, latestInFeed, parseCopy, RELEASES_FEED, updateWorkflow, WORKFLOW_PATH } from "@flaremail/core/updates";
import { VERSION } from "@flaremail/core/version";
import { json, web, platform } from "./helpers";

const status = () => json<UpdateStatus>(web("/v1/updates"));
const setCopy = (copy: string | null) => web("/v1/updates", { method: "PUT", body: { copy } });
const checkAgain = () => json<UpdateStatus>(web("/v1/updates/check", { method: "POST" }));

// ---------------------------------------------------------------- the GitHub stub

const REPO = "https://github.com/sakibhasandev/flaremail";
const UPDATED = "2026-12-08T19:46:04Z";

/** A releases feed as GitHub writes it, with one entry per tag, newest first. */
function feed(...tags: string[]): string {
  const entries = tags.map(
    (tag) => `  <entry>
    <id>tag:github.com,2008:Repository/1487537677/${tag}</id>
    <updated>${UPDATED}</updated>
    <link rel="alternate" type="text/html" href="${REPO}/releases/tag/${tag}"/>
    <title>${tag}</title>
    <content type="html">&lt;a href=&quot;${REPO}/releases/tag/v999.0.0&quot;&gt;not a release&lt;/a&gt;</content>
  </entry>`,
  );
  return `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom" xml:lang="en-US">
  <updated>${UPDATED}</updated>
${entries.join("\n")}
</feed>`;
}

const requests: Request[] = [];
let answer: () => Response = () => new Response(feed("v99.0.0"));
/** How github.com answers a HEAD request for a page, by path; 404 for any other. */
let pages: Record<string, number> = {};

beforeAll(() => {
  const real = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const req = new Request(input, init);
    const url = new URL(req.url);
    if (url.hostname !== "github.com") return real(input, init);
    requests.push(req);
    if (url.href === RELEASES_FEED) return answer();
    expect(req.method).toBe("HEAD");
    return new Response(null, { status: pages[url.pathname] ?? 404 });
  });
});
afterAll(() => vi.restoreAllMocks());

beforeEach(async () => {
  requests.length = 0;
  answer = () => new Response(feed("v99.0.0"));
  pages = {};
  await platform.db
    .delete(settings)
    .where(inArray(settings.key, [SETTING.updateCheck, SETTING.githubCopy]));
});

/** Makes the stored check look `ms` old, so the next view reads GitHub again. */
async function ageCheck(ms: number): Promise<void> {
  const check = JSON.parse((await getSetting(platform.db, SETTING.updateCheck))!) as { at: number };
  check.at -= ms;
  await setSetting(platform.db, SETTING.updateCheck, JSON.stringify(check));
}

const HOUR = 60 * 60_000;
const release = (version: string) => ({ version, url: `${REPO}/releases/tag/v${version}`, published_at: Date.parse(UPDATED) });

// ---------------------------------------------------------------- the latest release

describe("the releases feed", () => {
  it("gives the highest release tag, leaving out pre-releases and links in release notes", () => {
    expect(latestInFeed(feed("v1.0.0-rc.1", "v0.10.0", "v0.9.12", "nightly"))).toEqual(release("0.10.0"));
  });

  it("gives null when there is no release", () => {
    expect(latestInFeed(feed())).toBeNull();
    expect(latestInFeed(feed("v2.0.0-beta.1"))).toBeNull();
  });
});

describe("checking for updates", () => {
  it("reads the feed on the first view, sending nothing about the deployment", async () => {
    const s = await status();
    // A build from flaremail's own repository records no copy, so there is nothing else to ask.
    expect(requests).toHaveLength(1);
    const req = requests[0]!;
    expect(req.method).toBe("GET");
    expect(req.url).toBe(RELEASES_FEED);
    expect([...req.headers.keys()].sort()).toEqual(["accept", "user-agent"]);
    expect(s).toMatchObject({
      version: VERSION,
      latest: release("99.0.0"),
      update_available: true,
      check_error: null,
      copy: null,
      workflow: "unknown",
      add_workflow_url: null,
    });
    expect(s.checked_at).toBeGreaterThan(Date.now() - 60_000);
  });

  it("reads it again only once the last check is a day old", async () => {
    await status();
    await status();
    expect(requests).toHaveLength(1);
    await ageCheck(25 * HOUR);
    await status();
    expect(requests).toHaveLength(2);
  });

  it("says no update is available when the latest release is the one it runs, or older", async () => {
    answer = () => new Response(feed(`v${VERSION}`));
    expect(await status()).toMatchObject({ update_available: false, latest: { version: VERSION } });
    answer = () => new Response(feed("v0.0.1"));
    await ageCheck(25 * HOUR);
    expect((await status()).update_available).toBe(false);
  });

  it("keeps the last release it found when a check fails, and tries again after an hour", async () => {
    await status();
    answer = () => new Response("Too many requests", { status: 429 });
    await ageCheck(25 * HOUR);
    expect(await status()).toMatchObject({ check_error: "GitHub answered 429.", latest: release("99.0.0"), update_available: true });

    await status();
    expect(requests).toHaveLength(2);
    answer = () => new Response(feed("v99.0.1"));
    await ageCheck(61 * 60_000);
    expect(await status()).toMatchObject({ check_error: null, latest: { version: "99.0.1" } });
    expect(requests).toHaveLength(3);
  });

  it("refuses a page that is not the feed", async () => {
    answer = () => new Response("<html>sign in</html>", { headers: { "Content-Type": "text/html" } });
    expect(await status()).toMatchObject({ latest: null, check_error: "GitHub sent something other than the releases feed." });
  });

  it("checks from the cron, and again at once when the owner asks", async () => {
    await checkForUpdates(platform);
    expect(await status()).toMatchObject({ latest: release("99.0.0") });
    expect(requests).toHaveLength(1);
    answer = () => new Response(feed("v99.1.0"));
    expect((await checkAgain()).latest).toEqual(release("99.1.0"));
    expect(requests).toHaveLength(2);
  });
});

// ---------------------------------------------------------------- the workflow in the copy

describe("the update workflow", () => {
  it("is the file GitHub runs, bundled from github/workflows", () => {
    expect(WORKFLOW_PATH).toBe(".github/workflows/update.yml");
    expect(updateWorkflow).toMatch(/^name: Update flaremail$/m);
    expect(updateWorkflow).toContain("scripts/update-from-upstream.sh");
  });

  it("is offered on GitHub's new-file page of the copy, filled in", async () => {
    const s = await json<UpdateStatus>(setCopy("https://github.com/you/flaremail"));
    expect(s.copy).toEqual({ repo: "you/flaremail", branch: "main", url: "https://github.com/you/flaremail" });
    const link = new URL(s.add_workflow_url!);
    expect(link.origin + link.pathname).toBe("https://github.com/you/flaremail/new/main");
    expect(link.searchParams.get("filename")).toBe(".github/workflows/update.yml");
    expect(link.searchParams.get("value")).toBe(updateWorkflow);
    expect(await getSetting(platform.db, SETTING.githubCopy)).toBe(JSON.stringify({ repo: "you/flaremail", branch: null }));
  });

  it("is found in a public copy that has it", async () => {
    pages = { "/you/flaremail/blob/main/.github/workflows/update.yml": 200, "/you/flaremail": 200 };
    expect((await json<UpdateStatus>(setCopy("you/flaremail"))).workflow).toBe("found");
  });

  it("is missing from a public copy without it, until the owner adds it and checks again", async () => {
    pages = { "/you/flaremail": 200 };
    expect((await json<UpdateStatus>(setCopy("you/flaremail"))).workflow).toBe("missing");
    pages["/you/flaremail/blob/main/.github/workflows/update.yml"] = 200;
    expect((await checkAgain()).workflow).toBe("found");
  });

  it("is unknown in a copy GitHub does not show, such as a private one", async () => {
    expect((await json<UpdateStatus>(setCopy("you/flaremail"))).workflow).toBe("unknown");
  });

  it("is looked for on the branch the address names", async () => {
    pages = { "/you/flaremail/blob/production/.github/workflows/update.yml": 200 };
    const s = await json<UpdateStatus>(setCopy("https://github.com/you/flaremail/tree/production"));
    expect(s).toMatchObject({ copy: { branch: "production" }, workflow: "found" });
    expect(s.add_workflow_url).toMatch(/^https:\/\/github\.com\/you\/flaremail\/new\/production\?/);
  });

  it("is looked for again when the copy changes", async () => {
    pages = { "/you/flaremail": 200, "/me/mail": 200, "/me/mail/blob/main/.github/workflows/update.yml": 200 };
    await setCopy("you/flaremail");
    await setSetting(platform.db, SETTING.githubCopy, JSON.stringify({ repo: "me/mail", branch: null }));
    expect((await status()).workflow).toBe("found");
  });

  it("refuses an address that is not a repository on GitHub, and forgets the copy on null", async () => {
    expect((await setCopy("https://gitlab.com/you/flaremail")).status).toBe(400);
    expect((await setCopy("flaremail")).status).toBe(400);
    expect((await web("/v1/updates", { method: "PUT", body: { copy: 42 } })).status).toBe(400);
    await setCopy("you/flaremail");
    expect((await json<UpdateStatus>(setCopy(null))).copy).toBeNull();
  });
});

describe("parseCopy", () => {
  it("takes the forms an address is pasted in", () => {
    for (const s of ["you/flaremail", "https://github.com/you/flaremail", "github.com/you/flaremail/", "https://github.com/you/flaremail.git"]) {
      expect(parseCopy(s), s).toEqual({ repo: "you/flaremail", branch: null });
    }
    expect(parseCopy("https://github.com/you/flaremail/tree/feature/mail")).toEqual({ repo: "you/flaremail", branch: "feature/mail" });
  });

  it("refuses anything else", () => {
    for (const s of ["", "you", "-you/flaremail", "you/..", "https://github.com/you", "https://evil.example/github.com/you/flaremail", "you/flaremail/tree/a b", "https://github.com/you/flaremail/tree/100%"]) {
      expect(parseCopy(s), s).toBeNull();
    }
  });
});

describe("compareVersions", () => {
  it("compares each part as a number", () => {
    expect(compareVersions("0.10.0", "0.9.9")).toBeGreaterThan(0);
    expect(compareVersions("1.2.3", "1.2.3")).toBe(0);
    expect(compareVersions("1.2.3", "1.3.0")).toBeLessThan(0);
    expect(compareVersions("1.2", "1.2.0")).toBeNull();
  });
});
