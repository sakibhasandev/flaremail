import { describe, expect, it } from "vitest";
import { presence } from "./motion";

describe("presence", () => {
  it("shows something while it is open", () => {
    expect(presence(true, true)).toEqual({ shown: true, leaving: false });
    // Just opened: shown at once, before it is put on the page.
    expect(presence(true, false)).toEqual({ shown: true, leaving: false });
  });

  it("keeps it on the page, leaving, once it closes", () => {
    expect(presence(false, true)).toEqual({ shown: true, leaving: true });
  });

  it("takes it away once its exit has ended", () => {
    expect(presence(false, false)).toEqual({ shown: false, leaving: false });
  });
});
