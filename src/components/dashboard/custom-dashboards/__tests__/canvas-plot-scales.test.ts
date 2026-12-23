import { describe, expect, it } from "vitest";

import { canvasEncodingScale as encode } from "@/components/dashboard/custom-dashboards/canvas-plot-scales";
import {
  canvasEncodingScale,
  isCanvasSpatialScale,
  projectCanvasCoordinate,
  unprojectCanvasCoordinate,
} from "@/components/dashboard/custom-dashboards/canvas-plot-scales";

describe("native Canvas visual scales", () => {
  it("preserves source values on log, signed-square-root, and symlog axes", () => {
    expect(projectCanvasCoordinate("log", 0)).toBeNull();
    expect(projectCanvasCoordinate("log", -1)).toBeNull();
    expect(projectCanvasCoordinate("log", 100)).toBe(2);
    for (const mode of ["sqrt", "symlog"] as const) {
      for (const value of [-16, -1, 0, 1, 16]) {
        const projected = projectCanvasCoordinate(mode, value);
        expect(projected).not.toBeNull();
        expect(unprojectCanvasCoordinate(mode, projected!)).toBeCloseTo(value);
      }
    }
  });

  it("rejects output-changing discrete scales on geometric axes", () => {
    expect(isCanvasSpatialScale("ordinal")).toBe(true);
    expect(isCanvasSpatialScale("time")).toBe(true);
    for (const type of ["threshold", "quantize", "quantile"] as const)
      expect(isCanvasSpatialScale(type)).toBe(false);
  });

  it("bounds threshold, quantized and signed-continuous visual encodings", () => {
    expect(
      canvasEncodingScale({ type: "threshold" }, [10, 20], true),
    ).toBeNull();
    const threshold = canvasEncodingScale(
      {
        type: "threshold",
        domain: { min: 10, max: 20 },
      },
      [1, 10, 20],
      true,
    )!;
    expect([threshold(1), threshold(10), threshold(20)]).toEqual([0, 0.5, 1]);
    const quantize = canvasEncodingScale(
      {
        type: "quantize",
        domain: { min: 0, max: 100 },
      },
      [0, 100],
      true,
    )!;
    expect([quantize(-10), quantize(22), quantize(78), quantize(100)]).toEqual([
      0, 0.25, 0.75, 1,
    ]);
    const symlog = canvasEncodingScale({ type: "symlog" }, [-10, 10], true)!;
    expect([symlog(-10), symlog(0), symlog(10)]).toEqual([0, 0.5, 1]);
    expect(canvasEncodingScale({ type: "log" }, [0, 10], true)).toBeNull();
  });

  it("uses a complete real observed distribution for quantiles and handles ties", () => {
    const quantile = { type: "quantile" } as const;
    expect(canvasEncodingScale(quantile, [1, 5, 8], false)).toBeNull();
    expect(canvasEncodingScale(quantile, [1, Infinity, 5], true)).toBeNull();
    const scale = canvasEncodingScale(quantile, [20, 10, 10, 80, 90], true)!;
    expect([scale(10), scale(20), scale(80), scale(90)]).toEqual([
      0, 0.5, 0.75, 1,
    ]);
    expect(scale(30)).toBeNull();
    expect(canvasEncodingScale(quantile, [7, 7, 7], true)!(7)).toBe(0.5);
  });
});

describe("colour and area encodings", () => {
  it("has none for discrete scales or unusable values", () => {
    expect(encode({ type: "band" } as never, [1], true)).toBeNull();
    expect(encode(undefined, [], true)).toBeNull();
    expect(encode(undefined, [Number.NaN], true)).toBeNull();
    expect(encode({ type: "quantile" } as never, [1], false)).toBeNull();
    expect(encode({ type: "log" } as never, [0, 1], true)).toBeNull();
    expect(encode({ type: "threshold" } as never, [1], true)).toBeNull();
  });

  it("places values as fractions of the domain", () => {
    const linear = encode(undefined, [0, 10], true)!;
    expect([linear(5), linear(20), linear(Number.NaN)]).toEqual([0.5, 1, null]);
    expect(encode(undefined, [3, 3], true)!(3)).toBe(0.5);
    const domain = { min: 2, max: 8 };
    const threshold = encode(
      { type: "threshold", domain } as never,
      [1],
      true,
    )!;
    expect([threshold(1), threshold(5), threshold(8)]).toEqual([0, 0.5, 1]);
    const steps = encode({ type: "quantize" } as never, [0, 100], true)!;
    expect(steps(50)).toBe(0.5);
    expect(encode({ type: "log" } as never, [1, 100], true)!(-1)).toBeNull();
    const ranked = encode({ type: "quantile" } as never, [1, 2, 3], true)!;
    expect([ranked(1), ranked(3), ranked(9), ranked(2.5)]).toEqual([
      0,
      1,
      null,
      null,
    ]);
    expect(encode({ type: "quantile" } as never, [4], true)!(4)).toBe(0.5);
  });
});
