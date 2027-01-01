// @vitest-environment node
import { describe, expect, it } from "vitest";

import { getCanvasPreset } from "@/lib/custom-dashboards/contract/visualization-v2";
import type { Metric } from "@/lib/custom-dashboards/presets/metrics";
import { compileMetric } from "@/lib/custom-dashboards/presets/metrics";

import { BUSINESS, type BusinessRow, fieldsOf } from "./business-events";

const plain = { conditions: [], groups: [], unit: { kind: "none" } } as const;
const by = (path: string) => ({ kind: "field", path }) as const;
const daily = { kind: "time", interval: "day" } as const;

const drawn = (rows: readonly BusinessRow[], metric: Metric) => {
  const made = compileMetric({
    siteId: "site-a",
    eventKey: "custom:business",
    fields: fieldsOf(rows),
    metric,
    labels: {
      title: "Figure",
      raw: (title) => title,
      share: "Share",
      matched: "Matched",
      base: "Base",
    },
  });
  if (!made.ok) throw new Error(JSON.stringify(made.problem));
  const { size, recipe } = made.card;
  return { size, chart: recipe.chart, reads: recipe.queries.length };
};

const failed = {
  conditions: [{ path: "/status_code", operator: "gte", values: ["500"] }],
  base: "all",
} as const;

/** Saved analyses and the metric dialog depend on these. */
describe("the card a figure is drawn as", () => {
  const { api, quota, shipment } = BUSINESS;
  it.each<
    [
      string,
      readonly BusinessRow[],
      Metric,
      { size: string; chart: string; reads: number },
    ]
  >([
    [
      "one figure",
      api,
      { ...plain, operation: "count" },
      { size: "cube", chart: "metric", reads: 1 },
    ],
    [
      "a share with its records",
      api,
      { ...plain, operation: "share", share: failed },
      { size: "fat", chart: "metric-list", reads: 2 },
    ],
    [
      "a total over time",
      api,
      { ...plain, operation: "count", groups: [daily] },
      { size: "fat", chart: "time-bar", reads: 1 },
    ],
    [
      "a level over time",
      api,
      {
        ...plain,
        operation: "p95",
        path: "/duration_ms",
        groups: [daily],
      },
      { size: "fat", chart: "line", reads: 1 },
    ],
    [
      "a total over time by group",
      api,
      { ...plain, operation: "count", groups: [daily, by("/route")] },
      { size: "bigCube", chart: "time-bar", reads: 1 },
    ],
    [
      "few groups",
      quota,
      { ...plain, operation: "count", groups: [by("/account_id")] },
      { size: "fat", chart: "category-bar", reads: 1 },
    ],
    [
      "many groups",
      shipment,
      { ...plain, operation: "count", groups: [by("/carrier")] },
      { size: "bigCube", chart: "category-bar", reads: 1 },
    ],
  ])("%s", (_, rows, metric, expected) => {
    const made = drawn(rows, metric);
    expect(made).toEqual(expected);
    expect(getCanvasPreset(made.chart)?.allowedSizes).toContain(made.size);
  });
});
