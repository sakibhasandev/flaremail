import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_DEPLOYMENT_DEFAULTS } from "@flaremail/api";
import { density, deploymentDefaults, paneSize, setDeploymentDefaults } from "./display";

/** Just enough of localStorage, kept in a map. */
function storage(items: Record<string, string> = {}) {
  const map = new Map(Object.entries(items));
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => void map.set(key, value),
    removeItem: (key: string) => void map.delete(key),
  };
}

describe("a preference", () => {
  beforeEach(() => {
    // Setting the defaults repaints the page.
    vi.stubGlobal("document", { documentElement: { dataset: {}, style: { setProperty: vi.fn(), removeProperty: vi.fn() } } });
  });

  afterEach(() => vi.unstubAllGlobals());

  it("follows the deployment's default until this browser chooses", () => {
    vi.stubGlobal("localStorage", storage());
    expect(density.get()).toBe("default");
    density.set("compact");
    expect(density.get()).toBe("compact");
  });

  it("ignores a stored value it does not know", () => {
    vi.stubGlobal("localStorage", storage({ "flaremail:density": "huge" }));
    expect(density.get()).toBe("default");
  });

  it("falls back to the default when storage is unavailable", () => {
    vi.stubGlobal("localStorage", {
      getItem: () => {
        throw new Error("SecurityError");
      },
      setItem: () => {
        throw new Error("SecurityError");
      },
    });
    expect(density.get()).toBe("default");
    expect(() => density.set("compact")).not.toThrow();
  });

  it("gives the same value while storage and the defaults are unchanged, as React needs", () => {
    const local = storage({ "flaremail:pane-size": JSON.stringify({ vertical: 30, horizontal: 99 }) });
    vi.stubGlobal("localStorage", local);
    const first = paneSize.get();
    expect(first).toEqual({ vertical: 30, horizontal: 50 });
    expect(paneSize.get()).toBe(first);
    local.setItem("flaremail:pane-size", JSON.stringify({ vertical: 60, horizontal: 40 }));
    expect(paneSize.get()).toEqual({ vertical: 60, horizontal: 40 });
  });

  it("works its value out again when the deployment's defaults change", () => {
    const local = storage();
    vi.stubGlobal("localStorage", local);
    expect(density.get()).toBe("default");
    setDeploymentDefaults({ ...DEFAULT_DEPLOYMENT_DEFAULTS, density: "comfortable" });
    expect(deploymentDefaults().density).toBe("comfortable");
    expect(density.get()).toBe("comfortable");
    // Kept for the next visit's first paint.
    expect(JSON.parse(local.getItem("flaremail:defaults")!)).toMatchObject({ density: "comfortable" });
    // This browser's own choice still wins.
    density.set("compact");
    expect(density.get()).toBe("compact");
  });
});
