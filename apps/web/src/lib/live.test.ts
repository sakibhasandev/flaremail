import { describe, expect, it } from "vitest";
import { readEvent } from "./live";

describe("readEvent", () => {
  const hello = (modseq: number) => JSON.stringify({ type: "hello", modseq });

  it("remembers the modseq the first hello gives, without refetching", () => {
    expect(readEvent(hello(7), null)).toEqual({ modseq: 7, changed: false });
  });

  it("refetches after a reconnect when mail changed while away", () => {
    expect(readEvent(hello(9), 7)).toEqual({ modseq: 9, changed: true });
    expect(readEvent(hello(7), 7)).toEqual({ modseq: 7, changed: false });
  });

  it("refetches on each change", () => {
    const changed = JSON.stringify({ type: "changed", modseq: 8, folder_ids: [1], folders_changed: false });
    expect(readEvent(changed, 7)).toEqual({ modseq: 8, changed: true });
  });

  it("changes nothing for a pong, binary data, unreadable text or an event it does not know", () => {
    for (const data of ["pong", new ArrayBuffer(2), "{not json", JSON.stringify({ type: "later", modseq: 99 })]) {
      expect(readEvent(data, 7)).toEqual({ modseq: 7, changed: false });
    }
  });
});
