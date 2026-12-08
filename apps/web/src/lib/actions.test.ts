import { describe, expect, it } from "vitest";
import { undoMoves } from "./actions";

const INBOX = 1;
const SENT = 2;
const ARCHIVE = 5;

describe("undoMoves", () => {
  it("puts each message back in the folder it came from", () => {
    const items = [
      { id: "in1", folder_id: INBOX, new_id: "in1" },
      { id: "sent1", folder_id: SENT, new_id: "sent1" },
      { id: "in2", folder_id: INBOX, new_id: "in2" },
    ];
    expect(undoMoves(items, ARCHIVE)).toEqual(
      new Map([
        [INBOX, ["in1", "in2"]],
        [SENT, ["sent1"]],
      ]),
    );
  });

  it("leaves alone what was already in the folder moved to", () => {
    expect(undoMoves([{ id: "a1", folder_id: ARCHIVE, new_id: "a1" }], ARCHIVE).size).toBe(0);
  });

  it("follows a message the move gave a new ID", () => {
    expect(undoMoves([{ id: "old", folder_id: INBOX, new_id: "new" }], ARCHIVE)).toEqual(new Map([[INBOX, ["new"]]]));
  });
});
