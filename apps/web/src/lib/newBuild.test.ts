import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

describe("a page left open across a deploy", () => {
  let reload: ReturnType<typeof vi.fn>;
  let stored: Map<string, string>;

  beforeEach(() => {
    vi.resetModules();
    reload = vi.fn();
    stored = new Map();
    vi.stubGlobal("window", { location: { reload } });
    vi.stubGlobal("sessionStorage", {
      getItem: (k: string) => stored.get(k) ?? null,
      setItem: (k: string, v: string) => void stored.set(k, v),
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  it("tells a file of the old build that failed to load from other errors, in each browser's words", async () => {
    const { isNewBuildError } = await import("./newBuild");
    expect(isNewBuildError(new TypeError("Failed to fetch dynamically imported module: https://x.test/assets/_mail-DFiaX_OI.js"))).toBe(true);
    expect(isNewBuildError(new TypeError("error loading dynamically imported module: https://x.test/assets/a.js"))).toBe(true);
    expect(isNewBuildError(new TypeError("Importing a module script failed."))).toBe(true);
    expect(isNewBuildError(new Error("Unable to preload CSS for /assets/a.css"))).toBe(true);
    expect(isNewBuildError(new Error("Failed to fetch"))).toBe(false);
    expect(isNewBuildError(null)).toBe(false);
  });

  it("reloads once, and not again right after", async () => {
    const { reloadForNewBuild } = await import("./newBuild");
    expect(reloadForNewBuild()).toBe(true);
    expect(reloadForNewBuild()).toBe(true);
    expect(reload).toHaveBeenCalledTimes(1);

    // The reloaded page fails the same way: show the error instead of reloading in a loop.
    vi.resetModules();
    const again = await import("./newBuild");
    expect(again.reloadForNewBuild()).toBe(false);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("does not reload when it cannot tell whether it just did", async () => {
    vi.stubGlobal("sessionStorage", {
      getItem: () => {
        throw new Error("blocked");
      },
    });
    const { reloadForNewBuild } = await import("./newBuild");
    expect(reloadForNewBuild()).toBe(false);
    expect(reload).not.toHaveBeenCalled();
  });
});
