import { describe, expect, it } from "vitest";
import { middleSquare, pictureUrl } from "./pictures";

describe("middleSquare", () => {
  it("takes the middle of a wide or a tall image, and all of a square one", () => {
    expect(middleSquare(4000, 3000)).toEqual({ x: 500, y: 0, side: 3000 });
    expect(middleSquare(300, 801)).toEqual({ x: 0, y: 250, side: 300 });
    expect(middleSquare(64, 64)).toEqual({ x: 0, y: 0, side: 64 });
  });
});

describe("pictureUrl", () => {
  it("keeps an ID within its path", () => {
    expect(pictureUrl("pic_1")).toBe("/v1/pictures/pic_1");
    expect(pictureUrl("../me")).toBe("/v1/pictures/..%2Fme");
  });
});
