import { describe, expect, it } from "vitest";

import { projectCanvasPresentation } from "@/components/dashboard/custom-dashboards/canvas-legacy-history";
import {
  canvasCategoryAppearance,
  canvasContinuousColor,
  canvasLegacySeriesColor,
  canvasSlotColor,
  resolveCanvasColor,
} from "@/components/dashboard/custom-dashboards/canvas-palette";
import { comparisonColorAt } from "@/components/dashboard/custom-dashboards/palette";
import { datasetValue } from "@/lib/analytics/dataset";
import { dashboardConfigSchema } from "@/lib/custom-dashboards/contract/config";
import { migrateDashboardConfigV1 } from "@/lib/custom-dashboards/contract/config-v2";
import { colorReferenceSchema } from "@/lib/custom-dashboards/contract/visualization-v2";
import { adaptFixedDataset } from "@/lib/custom-dashboards/query/canvas-fixed-dataset";

const fixedSource = {
  id: "read",
  source: { type: "site", siteId: "site" },
  context: { filterMode: "inherit" },
};
function migrated(type: "metric" | "table") {
  return migrateDashboardConfigV1(
    dashboardConfigSchema.parse({
      defaults: {},
      layout: { baseColumns: 6, items: [{ cardId: "card", size: "cube" }] },
      cards: [
        {
          id: "card",
          visualization: { type },
          slots: {
            [type === "metric" ? "value" : "data"]: {
              type:
                type === "metric"
                  ? { definitionId: "traffic.views", shape: "scalar" }
                  : {
                      definitionId: "traffic.views",
                      shape: "category-series",
                      semanticParams: { dimension: "page.path" },
                    },
              bindings: [fixedSource],
            },
          },
        },
      ],
    }),
  ).cards[0]!;
}
const metric = adaptFixedDataset("read", {
  status: "ok",
  definitionId: "traffic.views",
  shape: "scalar",
  value: 13,
});
const points = adaptFixedDataset("read", {
  status: "ok",
  definitionId: "traffic.views",
  shape: "time-series",
  points: [
    { timestampMs: 10, value: 3 },
    { timestampMs: 20, value: null },
    { timestampMs: 30, value: 5 },
  ],
});
const legacyTable = adaptFixedDataset("read", {
  status: "ok",
  definitionId: "traffic.views",
  shape: "category-series",
  shareBasis: "returned-counts",
  series: {
    dimension: "page.path",
    truncated: true,
    legacyTable: true,
    items: [
      {
        key: "/",
        label: "/",
        value: 12,
        legacyTableCounts: { views: 12, visitors: 8, sessions: 9 },
      },
    ],
  },
});

describe("Canvas presentation projection behaves across authorized Fixed datasets", () => {
  it("uses the common table route only when the original three columns were supplied", () => {
    const card = migrated("table");
    const result = projectCanvasPresentation(
      card,
      [legacyTable],
      [],
      [],
      [],
      true,
    );
    expect(result.visual).toMatchObject({
      bindings: {
        measures: ["views", "visitors", "sessions"].map((fieldId) => ({
          fieldId,
          datasetId: "read",
        })),
      },
    });
    expect(
      projectCanvasPresentation(card, [metric], [], [], [], true).visual,
    ).toBe(card.visualization);
    expect(
      projectCanvasPresentation(card, [legacyTable], [], [], [], false).visual,
    ).toBe(card.visualization);
  });

  it("does not shadow another authorized dataset or use a mismatched comparison", () => {
    const card = migrated("metric");
    const reserved = { ...metric, id: "legacy-canvas-history" };
    const otherComparison = { ...points, id: "another-query" };
    const result = projectCanvasPresentation(
      card,
      [metric, reserved],
      [],
      [points],
      [otherComparison],
      true,
    );
    expect(result.visual).toMatchObject({
      bindings: {
        trend: [{ fieldId: "value", datasetId: "legacy-canvas-history-1" }],
      },
    });
    expect(result.datasets.map(({ id }) => id)).toEqual([
      "read",
      "legacy-canvas-history",
      "legacy-canvas-history-1",
    ]);
    expect(result.datasets[2]?.rows).toBe(points.rows);
    expect(result.reference).toEqual([]);
    const oldOptions = {
      ...card,
      legacy: { ...card.legacy!, options: { trend: "off" } },
    };
    expect(
      projectCanvasPresentation(oldOptions, [metric], [], [points], [], true)
        .visual,
    ).toBe(card.visualization);
    expect(
      projectCanvasPresentation(card, [reserved], [], [points], [], true)
        .visual,
    ).toBe(card.visualization);
  });
});

describe("Canvas token palette compatibility", () => {
  it("resolves every approved token through the native namespace and rejects arbitrary CSS", () => {
    for (const [token, expected] of [
      ["chart-2", "var(--color-chart-2)"],
      ["chart-secondary-5", "var(--color-chart-secondary-5)"],
      ["metric-positive", "var(--color-metric-positive)"],
      ["border", "var(--border)"],
      ["muted-foreground", "var(--muted-foreground)"],
    ]) {
      const ref = colorReferenceSchema.parse({
        kind: "approvedThemeToken",
        token,
      });
      expect(resolveCanvasColor(ref)).toBe(expected);
    }
    expect(
      colorReferenceSchema.safeParse({
        kind: "approvedThemeToken",
        token: "red-600",
      }).success,
    ).toBe(false);
    expect(
      colorReferenceSchema.safeParse({ kind: "seriesSlot", slot: 10 }).success,
    ).toBe(false);
  });

  it("keeps typed identity independent of sorting and explicit slots consistent with auto color", () => {
    const path = [datasetValue("/path")];
    const appearance = canvasCategoryAppearance("page.path", path);
    canvasCategoryAppearance("geo.country", [datasetValue("US")]);
    expect(canvasCategoryAppearance("page.path", path)).toEqual(appearance);
    expect(
      resolveCanvasColor({ kind: "seriesSlot", slot: appearance.slot }),
    ).toBe(appearance.color);
    expect(
      resolveCanvasColor(undefined, { scope: "page.path", key: path }),
    ).toBe(appearance.color);
    expect(
      resolveCanvasColor({ kind: "semanticRole", role: "comparison" }),
    ).toBe("var(--data-comparison)");
    // Colour-by-value uses the heatmap's single ramp, not stepped greens.
    expect(canvasContinuousColor(Number.NaN)).toBe(
      "color-mix(in srgb, var(--color-chart-4) 8%, var(--color-muted))",
    );
    expect(canvasContinuousColor(-1)).toBe(canvasContinuousColor(0));
    expect(canvasContinuousColor(1.5)).toBe(
      "color-mix(in srgb, var(--color-chart-4) 90%, var(--color-muted))",
    );
    expect(canvasLegacySeriesColor(3, 5, true, true)).toBe(
      "var(--muted-foreground)",
    );
    expect(canvasLegacySeriesColor(0, 2, true, false)).toBe(
      "var(--color-chart-1)",
    );
    expect(canvasLegacySeriesColor(0, 2, false, false)).toBe(
      "var(--color-chart-4)",
    );
  });

  it("keeps one palette per card for shares, slots and comparisons", () => {
    const green = /^var\(--color-chart-[1-5]\)$/;
    // More than five share slices take the gradient for the whole card.
    const shares = Array.from({ length: 7 }, (_, i) =>
      canvasLegacySeriesColor(i, 7, true, false),
    );
    expect(new Set(shares).size).toBe(7);
    for (const color of shares) expect(color).not.toMatch(green);
    expect(canvasLegacySeriesColor(4, 5, true, false)).toBe(
      "var(--color-chart-5)",
    );
    // Explicit slots: green while the card fits, gradient once it does not.
    expect(canvasSlotColor(1, 3)).toBe("var(--color-chart-1)");
    expect(canvasSlotColor(1, 7)).not.toMatch(green);
    expect(canvasSlotColor(6, 7)).not.toBe(canvasSlotColor(1, 7));
    // Comparison lines pair with green steps up to five series, then all
    // take gold step 3.
    expect(comparisonColorAt(0, 3)).toBe("var(--color-chart-secondary-4)");
    expect(comparisonColorAt(0, 7)).toBe("var(--color-chart-secondary-3)");
    expect(comparisonColorAt(6, 7)).toBe("var(--color-chart-secondary-3)");
  });
});
