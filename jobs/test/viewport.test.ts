import { describe, expect, it } from "vitest";
import { fromScreenshot, fromWords, HALF, inferViewport, LAPTOP, PHONE } from "../src/viewport.ts";

describe("viewport inference", () => {
  it("reads full screenshots by pixel size", () => {
    expect(fromScreenshot(1179, 2556)).toEqual({ width: 393, height: 852 });
    expect(fromScreenshot(1290, 2796)).toEqual({ width: 430, height: 932 });
    expect(fromScreenshot(3024, 1964)).toEqual({ width: 1512, height: 982 });
  });

  it("treats crops as unknown", () => {
    expect(fromScreenshot(812, 433)).toBeNull();
    expect(fromScreenshot(undefined, undefined)).toBeNull();
  });

  it("falls back to the words", () => {
    expect(fromWords("breaks if half screen", "laptop")).toEqual(HALF);
    expect(fromWords("on mobile the frames overlap", "unknown")).toEqual(PHONE);
    expect(fromWords("cut off at 375px", "phone")).toEqual({ width: 375, height: 852 });
    expect(fromWords("at 1280x720", "unknown")).toEqual({ width: 1280, height: 720 });
    expect(fromWords("looks fine in full 16:9", "unknown")).toEqual(LAPTOP);
    expect(fromWords("the sheep is missing a period", "unknown")).toBeNull();
  });

  it("prefers a full screenshot over words", () => {
    expect(
      inferViewport(
        [
          { w: 500, h: 300 },
          { w: 1179, h: 2556 },
        ],
        "half screen",
        "laptop",
      ),
    ).toEqual(PHONE);
    expect(inferViewport([{ w: 500, h: 300 }], "half screen", "laptop")).toEqual(HALF);
  });
});
