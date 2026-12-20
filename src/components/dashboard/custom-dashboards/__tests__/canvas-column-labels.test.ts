import { describe, expect, it } from "vitest";

import {
  exploreColumnLabels,
  relabelCanvasDatasets,
} from "@/components/dashboard/custom-dashboards/canvas-column-labels";
import type { DatasetTable } from "@/lib/analytics/dataset";
import { dashboardCardV2Schema } from "@/lib/custom-dashboards/contract/config-v2";

const column = (id: string, label = id) => ({
  id,
  label,
  type: "integer" as const,
  role: "measure" as const,
  unit: null,
  nullable: false,
  aggregation: null,
  additivity: "additive" as const,
  semanticType: null,
});
const dataset = (id: string, ...ids: string[]): DatasetTable => ({
  id,
  kind: "table",
  metadata: {
    factSource: "event",
    provenance: "raw",
    precision: "exact",
    completeness: "complete",
  },
  columns: ids.map((item) => column(item)),
  rows: [],
});

const card = dashboardCardV2Schema.parse({
  id: "c",
  title: "",
  queries: [
    {
      id: "q",
      kind: "explore",
      source: { type: "site", siteId: "s" },
      context: { filterMode: "inherit" },
      definition: {
        source: "event",
        grain: "event",
        eventTargets: ["custom:purchase"],
        measures: [
          { id: "m1", operation: "count", entity: "visitor" },
          {
            id: "m2",
            operation: "sum",
            field: { kind: "property", path: "/amount", valueType: "number" },
          },
        ],
        statistics: [
          {
            id: "p",
            operation: "percentile",
            percentile: 0.95,
            field: { kind: "property", path: "/amount", valueType: "number" },
          },
        ],
        dimensions: [
          { id: "d1", field: { kind: "event", field: "occurredAt" } },
          { id: "d2", field: { kind: "visit", field: "country" } },
          {
            id: "d3",
            field: { kind: "property", path: "/plan", valueType: "string" },
          },
        ],
        interval: "day",
      },
    },
    {
      id: "fixed",
      kind: "fixed",
      source: { type: "site", siteId: "s" },
      context: { filterMode: "inherit" },
      shape: "scalar",
      definitionId: "traffic.views",
    },
  ],
  transforms: [],
  visualization: {
    mode: "preset",
    presetId: "line",
    presetVersion: 1,
    bindings: {},
  },
});
const query = card.queries[0]!;

describe("column labels", () => {
  it("names an event query's columns in words, whatever their ids", () => {
    if (query.kind !== "explore") throw new Error("explore expected");
    expect(exploreColumnLabels(query, "en")).toEqual({
      m1: "Visitors",
      m2: "Sum · /amount",
      p: "P95 · /amount",
      d1: "Time",
      d2: "Country",
      d3: "/plan",
    });
    expect(exploreColumnLabels(query, "zh").d2).toBe("国家");
  });

  it("relabels only columns still named by their id, and keeps explicit names", () => {
    const first = dataset("q", "m1", "d1");
    const data = [
      { ...first, columns: [first.columns[0]!, column("d1", "Day")] },
      dataset("fixed", "value"),
    ];
    const next = relabelCanvasDatasets(card, data, "en");
    expect(next[0]?.columns.map(({ label }) => label)).toEqual([
      "Visitors",
      "Day",
    ]);
    // A fixed read's value is named by the figure it reads.
    expect(next[1]?.columns.map(({ label }) => label)).toEqual(["Views"]);
    // Data no query of the card produced is left as it came.
    const stray = dataset("other", "value");
    expect(relabelCanvasDatasets(card, [stray], "en")[0]).toBe(stray);
  });

  it("applies the names the card sets on a field over everything else", () => {
    const named = dashboardCardV2Schema.parse({
      ...card,
      visualization: {
        ...card.visualization,
        overrides: [
          {
            ref: { datasetId: "q", fieldId: "m1" },
            style: { label: "Buyers" },
          },
          {
            ref: { datasetId: "q", fieldId: "d1" },
            style: { label: "Day of purchase" },
          },
        ],
      },
    });
    const next = relabelCanvasDatasets(named, [dataset("q", "m1", "d1")], "en");
    expect(next[0]?.columns.map(({ label }) => label)).toEqual([
      "Buyers",
      "Day of purchase",
    ]);
  });

  it("returns the same datasets when nothing needs a name", () => {
    const data = [dataset("other", "x")];
    expect(relabelCanvasDatasets(card, data, "en")).toBe(data);
    const bare = dashboardCardV2Schema.parse({ ...card, queries: [] });
    expect(relabelCanvasDatasets(bare, data, "en")).toBe(data);
  });
});
