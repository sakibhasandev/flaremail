// Writes github-copy.json into the web build: the GitHub repository and branch
// the build was made from, when that is someone's copy of flaremail, such as
// the one the Deploy to Cloudflare button made. Admin → Overview links to it so
// the owner can add the Update flaremail workflow in one click: the button
// leaves .github out of the copy (apps/worker/src/updates.ts).
//
// Nothing is written for flaremail's own repository, or when git cannot tell;
// the owner then enters the copy's address in Admin. The remote's URL is never
// written whole, since a build's checkout may carry a credential in it.

import { execFileSync } from "node:child_process";
import type { Plugin } from "vite";

const UPSTREAM = "sakibhasandev/flaremail";

function git(...args: string[]): string | null {
  try {
    return execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() || null;
  } catch {
    return null;
  }
}

/** `owner/name` from a remote such as https://github.com/you/flaremail.git or git@github.com:you/flaremail.git. */
export function githubRepo(remote: string): string | null {
  const m = /github\.com[:/]([A-Za-z0-9-]{1,39})\/([A-Za-z0-9._-]{1,100}?)(?:\.git)?\/?$/.exec(remote);
  return m ? `${m[1]}/${m[2]}` : null;
}

export function githubCopy(): { repo: string; branch: string | null } | null {
  const remote = git("remote", "get-url", "origin");
  const repo = remote && githubRepo(remote);
  if (!repo || repo.toLowerCase() === UPSTREAM) return null;
  // Workers Builds names the branch it builds; a checkout of a single commit has no branch of its own.
  const branch = process.env.WORKERS_CI_BRANCH?.trim() || git("symbolic-ref", "--short", "-q", "HEAD");
  return { repo, branch: branch || null };
}

export function githubCopyFile(): Plugin {
  return {
    name: "flaremail-github-copy",
    apply: "build",
    generateBundle() {
      const copy = githubCopy();
      if (copy) this.emitFile({ type: "asset", fileName: "github-copy.json", source: `${JSON.stringify(copy)}\n` });
    },
  };
}
