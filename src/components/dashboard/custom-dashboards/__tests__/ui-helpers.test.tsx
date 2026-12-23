import {
  DISTRIBUTION_COLORS,
  distributionColor,
  OTHER_COLOR,
  SINGLE_SERIES_COLOR,
  sourceColors,
} from "@insightflare/product-ui/charts";
import { describe, expect, it } from "vitest";

import { VISUALIZATION_ICONS } from "@/components/dashboard/custom-dashboards/visualization-icons";
import { VISUALIZATION_TYPES } from "@/lib/custom-dashboards/contract/config";

describe("visualization icons", () => {
  it("has an icon for every visualization", () => {
    for (const type of VISUALIZATION_TYPES)
      expect(VISUALIZATION_ICONS[type]).toBeTruthy();
  });
});

describe("palette", () => {
  it("shades shares with the green scale and greys out the remainder", () => {
    expect(distributionColor(0, false)).toBe(DISTRIBUTION_COLORS[0]);
    expect(distributionColor(DISTRIBUTION_COLORS.length, false)).toBe(
      DISTRIBUTION_COLORS[0],
    );
    expect(distributionColor(2, true)).toBe(OTHER_COLOR);
  });

  it("keeps sources on distinct greens, then falls back to the gradient", () => {
    expect(sourceColors(0)).toEqual([SINGLE_SERIES_COLOR]);
    expect(sourceColors(1)).toEqual([SINGLE_SERIES_COLOR]);
    const two = sourceColors(2);
    expect(two).toEqual(["var(--color-chart-4)", "var(--color-chart-1)"]);
    expect(two.every((color) => color.includes("--color-chart-"))).toBe(true);
    const many = sourceColors(7);
    expect(many).toHaveLength(7);
    expect(new Set(many).size).toBe(7);
  });
});
