import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { forgetPerson, keepFor } from "./prefs";

/** A localStorage holding `items`. */
function storage(items: Record<string, string>) {
  const map = new Map(Object.entries(items));
  vi.stubGlobal("localStorage", {
    get length() {
      return map.size;
    },
    key: (i: number) => [...map.keys()][i] ?? null,
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => void map.set(key, value),
    removeItem: (key: string) => void map.delete(key),
  });
  return map;
}

const KEPT = {
  "flaremail:theme": "dark",
  "flaremail:density": "compact",
  "flaremail:keep-mail": "on",
  "flaremail:image-senders": '["a@example.com"]',
  "flaremail:last-mailbox": "mbx_a",
  "flaremail.import.mbx_a.old.mbox.2048.1": "1024",
  "flaremail.import.mbx_b.other.mbox.9.1": "3",
  "another-app": "x",
};

const DEVICE = { "flaremail:theme": "dark", "flaremail:density": "compact", "flaremail:keep-mail": "on", "another-app": "x" };

describe("what the browser keeps about a person", () => {
  beforeEach(() => {
    vi.unstubAllGlobals();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("is removed on sign-out, and how the inbox looks stays", () => {
    const map = storage({ ...KEPT, "flaremail:person": "tag-a" });
    forgetPerson();
    expect(Object.fromEntries(map)).toEqual(DEVICE);
  });

  it("is removed when the inbox opens as someone else", () => {
    const map = storage({ ...KEPT, "flaremail:person": "tag-a" });
    keepFor("tag-b");
    expect(Object.fromEntries(map)).toEqual({ ...DEVICE, "flaremail:person": "tag-b" });
  });

  it("stays for the same person, and for the first to open the inbox after an earlier release", () => {
    const same = storage({ ...KEPT, "flaremail:person": "tag-a" });
    keepFor("tag-a");
    expect(Object.fromEntries(same)).toEqual({ ...KEPT, "flaremail:person": "tag-a" });

    const unowned = storage(KEPT);
    keepFor("tag-a");
    expect(Object.fromEntries(unowned)).toEqual({ ...KEPT, "flaremail:person": "tag-a" });
  });

  it("does nothing where storage is not available", () => {
    vi.stubGlobal("localStorage", {
      get length(): number {
        throw new Error("denied");
      },
      getItem: () => {
        throw new Error("denied");
      },
    });
    expect(() => forgetPerson()).not.toThrow();
    expect(() => keepFor("tag-a")).not.toThrow();
  });
});
