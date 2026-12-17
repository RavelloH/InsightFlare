import { describe, expect, it } from "vitest";

import { donutRingGeometry } from "./donut-chart";

describe("donutRingGeometry", () => {
  it("keeps percent radii relative so the comparison ring scales with the tile", () => {
    expect(donutRingGeometry("62%", "90%")).toEqual({
      comparisonInnerRadius: "78%",
      comparisonOuterRadius: "90%",
      currentInnerRadius: "61%",
      currentOuterRadius: "73%",
    });
  });

  it("keeps a pie solid inside the comparison ring", () => {
    const pie = donutRingGeometry(0, "90%");
    expect(pie.currentInnerRadius).toBe("0%");
    expect(pie.comparisonOuterRadius).toBe("90%");
  });

  it("still sizes fixed pixel radii the way it always has", () => {
    expect(donutRingGeometry(54, 90)).toEqual({
      comparisonInnerRadius: 78,
      comparisonOuterRadius: 90,
      currentInnerRadius: 61,
      currentOuterRadius: 73,
    });
  });
});
