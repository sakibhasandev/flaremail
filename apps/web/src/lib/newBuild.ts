// After a deploy, a tab opened before it still runs the old build, whose code is split
// into files named by their content. Those files are gone from the Worker's assets, so
// the first page the tab opens that needs one fails to load it. Only loading the page
// again, which fetches the new build, gets past that.

/** Each browser words a module that failed to load in its own way. */
const FAILED_IMPORT =
  /Failed to fetch dynamically imported module|error loading dynamically imported module|Importing a module script failed|Unable to preload CSS/i;

/** Whether an error is part of the page's own code failing to load, as after a deploy. */
export function isNewBuildError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  return FAILED_IMPORT.test(message);
}

const RELOADED_AT = "flaremail:reloaded-for-new-build";
/** A second failure this soon after reloading is not a deploy; show it instead of reloading again. */
const RELOAD_GAP_MS = 30_000;
let reloading = false;

/**
 * Loads the page again, once, to get the new build. Returns false, doing nothing, when the
 * page was just loaded again for this, or when the browser keeps no session storage to tell.
 */
export function reloadForNewBuild(): boolean {
  if (reloading) return true;
  try {
    const last = Number(sessionStorage.getItem(RELOADED_AT) ?? 0);
    if (Date.now() - last < RELOAD_GAP_MS) return false;
    sessionStorage.setItem(RELOADED_AT, String(Date.now()));
  } catch {
    return false;
  }
  reloading = true;
  window.location.reload();
  return true;
}
