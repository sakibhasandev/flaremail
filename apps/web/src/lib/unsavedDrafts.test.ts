import { afterEach, describe, expect, it, vi } from "vitest";
import { saveClosedDraft, unsavedDraftCount, type DraftNotices, type UnsavedDraft } from "./unsavedDrafts";

/** A draft whose saves end as `outcomes` say, in order, and then keep failing. */
function draft(...outcomes: ("saved" | "failed")[]): UnsavedDraft & { tries: () => number } {
  let tries = 0;
  return {
    subject: "Quarterly numbers",
    save: () => (outcomes[tries++] === "saved" ? Promise.resolve() : Promise.reject(new Error("offline"))),
    tries: () => tries,
  };
}

/** Notices that are only recorded: what was said, and the last notice's ways out. */
function notices() {
  const said: string[] = [];
  let retry = () => {};
  let forget = () => {};
  const n: DraftNotices = {
    failed: (_d, r, f) => {
      said.push("failed");
      retry = r;
      forget = f;
    },
    saved: () => said.push("saved"),
  };
  return { n, said, retry: () => retry(), forget: () => forget() };
}

const waited: number[] = [];
const sleep = (ms: number) => {
  waited.push(ms);
  return Promise.resolve();
};
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("saveClosedDraft", () => {
  afterEach(() => {
    waited.length = 0;
    vi.unstubAllGlobals();
  });

  it("tries again after a moment, and says nothing when that saves it", async () => {
    const d = draft("failed", "saved");
    const { n, said } = notices();
    const saving = saveClosedDraft(d, n, { sleep });
    expect(unsavedDraftCount()).toBe(1);
    expect(await saving).toBe(true);
    expect(d.tries()).toBe(2);
    expect(waited).toEqual([3000, 15_000]);
    expect(said).toEqual([]);
    expect(unsavedDraftCount()).toBe(0);
  });

  it("tells the person when it still cannot be saved, and keeps the draft", async () => {
    const d = draft();
    const { n, said, forget } = notices();
    expect(await saveClosedDraft(d, n, { sleep })).toBe(false);
    expect(d.tries()).toBe(2);
    expect(said).toEqual(["failed"]);
    expect(unsavedDraftCount()).toBe(1);
    forget();
  });

  it("saves it when asked to try again, and says so", async () => {
    const d = draft("failed", "failed", "saved");
    const { n, said, retry } = notices();
    await saveClosedDraft(d, n, { sleep });
    retry();
    await settle();
    expect(d.tries()).toBe(3);
    expect(said).toEqual(["failed", "saved"]);
    expect(unsavedDraftCount()).toBe(0);
  });

  it("tells the person again when trying again fails too", async () => {
    const d = draft();
    const { n, said, retry, forget } = notices();
    await saveClosedDraft(d, n, { sleep });
    retry();
    await settle();
    expect(said).toEqual(["failed", "failed"]);
    expect(unsavedDraftCount()).toBe(1);
    forget();
    expect(unsavedDraftCount()).toBe(0);
  });

  it("gives the draft up when the notice is dismissed", async () => {
    const { n, forget } = notices();
    await saveClosedDraft(draft(), n, { sleep });
    forget();
    expect(unsavedDraftCount()).toBe(0);
  });

  it("has the browser ask before the page is left, only while a draft is unsaved", async () => {
    vi.resetModules();
    const listeners: ((e: { preventDefault: () => void }) => void)[] = [];
    vi.stubGlobal("window", { addEventListener: (type: string, fn: (typeof listeners)[number]) => type === "beforeunload" && listeners.push(fn) });
    const fresh = await import("./unsavedDrafts");
    const asks = () => {
      const preventDefault = vi.fn();
      for (const fn of listeners) fn({ preventDefault });
      return preventDefault.mock.calls.length > 0;
    };
    const { n, forget } = notices();
    await fresh.saveClosedDraft(draft(), n, { sleep });
    await fresh.saveClosedDraft(draft("saved"), n, { sleep });
    expect(listeners).toHaveLength(1);
    expect(asks()).toBe(true);
    forget();
    expect(asks()).toBe(false);
  });
});
