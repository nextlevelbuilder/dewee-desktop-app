import { describe, expect, it } from "vitest";
import { mountedRows, rowOffsets, rowsBetween, skippedHeight } from "./row-window";

describe("row window arithmetic", () => {
  // Five rows of 100, 50, 0, 200 and 100px, 10px apart.
  const heights = [100, 50, 0, 200, 100];
  const offsets = rowOffsets(5, (i) => heights[i] as number, 10);

  it("places rows one gap apart", () => {
    expect([...offsets]).toEqual([0, 110, 170, 180, 390, 500]);
    expect([...rowOffsets(0, () => 1, 10)]).toEqual([0]);
  });

  it("finds the rows a stretch touches, clipped to the list", () => {
    expect(rowsBetween(offsets, 0, 100)).toEqual({ start: 0, end: 1 });
    expect(rowsBetween(offsets, 120, 200)).toEqual({ start: 1, end: 4 });
    expect(rowsBetween(offsets, -500, 9000)).toEqual({ start: 0, end: 5 });
    expect(rowsBetween(offsets, 9000, 9100)).toEqual({ start: 5, end: 5 });
    expect(rowsBetween(offsets, -200, -100)).toEqual({ start: 0, end: 0 });
    expect(rowsBetween(new Float64Array(1), 0, 100)).toEqual({ start: 0, end: 0 });
  });

  it("stands in for skipped rows without the gap the empty stretch brings itself", () => {
    // Rows 1 to 3: 50 + 10 + 0 + 10 + 200.
    expect(skippedHeight(offsets, 1, 4, 10)).toBe(270);
    expect(skippedHeight(offsets, 0, 5, 10)).toBe(490);
  });

  it("joins the ranges to mount in order, once each", () => {
    const ranges = [
      { start: 4, end: 7 },
      { start: -2, end: 1 },
      { start: 6, end: 8 },
      { start: 9, end: 40 },
    ];
    expect(mountedRows(10, ranges)).toEqual([0, 4, 5, 6, 7, 9]);
  });
});
