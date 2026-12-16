import { describe, expect, it } from "vitest";

import {
  projectLegacyCanvasHistory,
  projectLegacyCanvasTable,
} from "@/components/dashboard/custom-dashboards/canvas-legacy-history";
import { type DatasetTable, datasetValue } from "@/lib/analytics/dataset";
import { canvasCardReadIdentity } from "@/lib/custom-dashboards/contract/canvas-http";
import { dashboardConfigSchema } from "@/lib/custom-dashboards/contract/config";
import { migrateDashboardConfigV1 } from "@/lib/custom-dashboards/contract/config-v2";

const source = migrateDashboardConfigV1(
  dashboardConfigSchema.parse({
    defaults: {},
    layout: { baseColumns: 6, items: [{ cardId: "metric", size: "cube" }] },
    cards: [
      {
        id: "metric",
        title: "Views",
        visualization: { type: "metric", options: { trend: "area" } },
        slots: {
          value: {
            type: { definitionId: "traffic.views", shape: "scalar" },
            bindings: [
              {
                id: "read",
                source: { type: "site", siteId: "site" },
                context: { filterMode: "inherit" },
              },
            ],
          },
        },
      },
    ],
  }),
).cards[0]!;
const scalar: DatasetTable = {
  id: "read",
  kind: "table",
  metadata: {
    factSource: "fixed",
    provenance: "fixed",
    precision: "exact",
    completeness: "complete",
  },
  columns: [
    {
      id: "value",
      label: "Views",
      role: "measure",
      nullable: true,
      aggregation: null,
      type: "integer",
      additivity: "additive",
      unit: "count",
      semanticType: "count",
    },
  ],
  rows: [{ key: [], values: { value: datasetValue(777) } }],
  totals: { value: datasetValue(777) },
};
const history: DatasetTable = {
  ...scalar,
  totals: undefined,
  columns: [
    ...scalar.columns,
    {
      id: "time",
      label: "Time",
      role: "dimension",
      nullable: false,
      aggregation: null,
      type: "instant",
      additivity: "unknown",
      unit: "epoch-ms",
      semanticType: "time-bucket",
    },
  ],
  rows: [23, null, 52].map((value, ix) => ({
    key: [datasetValue(ix)],
    values: { time: datasetValue(ix), value: datasetValue(value) },
  })),
};

describe("Canvas legacy table presentation", () => {
  const oldTable = migrateDashboardConfigV1(
    dashboardConfigSchema.parse({
      defaults: {},
      cards: [
        {
          id: "table",
          title: "Countries",
          visualization: { type: "table", options: {} },
          slots: {
            data: {
              type: {
                definitionId: "traffic.views",
                shape: "category-series",
                semanticParams: { dimension: "geo.country" },
              },
              bindings: [
                {
                  id: "table-read",
                  source: { type: "site", siteId: "site" },
                  context: { filterMode: "inherit" },
                },
              ],
            },
          },
        },
      ],
      layout: { baseColumns: 6, items: [{ cardId: "table", size: "bigCube" }] },
    }),
  ).cards[0]!;
  const fields = ["views", "visitors", "sessions"];
  const table: DatasetTable = {
    ...scalar,
    id: "table-read",
    columns: [
      ...scalar.columns,
      ...fields.map((id) => ({ ...scalar.columns[0]!, id, label: id })),
    ],
    rows: [
      {
        key: [datasetValue("US")],
        values: {
          views: datasetValue(12),
          visitors: datasetValue(7),
          sessions: datasetValue(9),
        },
      },
    ],
  };
  it("keeps true authorized table metrics in original order without changing rows", () => {
    const result = projectLegacyCanvasTable(oldTable, [table], [], true);
    expect(result.visual).toMatchObject({
      bindings: {
        measures: fields.map((fieldId) => ({ datasetId: table.id, fieldId })),
      },
    });
    expect(result.datasets[0]).toBe(table);
    expect(oldTable.visualization).not.toEqual(result.visual);
  });
  it("does not elevate non-legacy or incomplete table data", () => {
    expect(projectLegacyCanvasTable(oldTable, [table], [], false).visual).toBe(
      oldTable.visualization,
    );
    expect(
      projectLegacyCanvasTable(
        oldTable,
        [{ ...table, columns: table.columns.slice(0, -1) }],
        [],
        true,
      ).visual,
    ).toBe(oldTable.visualization);
  });
});

describe("Canvas legacy history display adapter", () => {
  it("changes the Card Data identity for toggling migrated history, not titles or display style", () => {
    if (source.visualization.mode !== "preset")
      throw new Error("fixture is preset");
    const visual = source.visualization;
    expect(
      canvasCardReadIdentity({
        ...source,
        title: "Renamed",
        visualization: {
          ...visual,
          options: { ...visual.options, trend: "sparkline" },
        },
      }),
    ).toBe(canvasCardReadIdentity(source));
    expect(
      canvasCardReadIdentity({
        ...source,
        visualization: {
          ...visual,
          options: { ...visual.options, trend: "off" },
        },
      }),
    ).not.toBe(canvasCardReadIdentity(source));
  });

  it("uses only real supplied rows, preserving null holes and exact scalar totals under an independent read ID", () => {
    const projected = projectLegacyCanvasHistory(
      source,
      [scalar],
      [scalar],
      [history],
      [history],
    );
    expect(projected.visual).toMatchObject({
      bindings: {
        value: [{ datasetId: "read", fieldId: "value" }],
        trend: [{ datasetId: "legacy-canvas-history", fieldId: "value" }],
      },
    });
    expect(projected.datasets[0]).toBe(scalar);
    expect(projected.datasets[1]?.rows).toBe(history.rows);
    expect(projected.reference[1]?.rows).toBe(history.rows);
    expect(source.visualization).not.toMatchObject({
      bindings: { trend: expect.anything() },
    });
  });

  it("neither invents time points nor replaces an explicitly mapped trend", () => {
    expect(
      projectLegacyCanvasHistory(source, [scalar], [], [], []).visual,
    ).toBe(source.visualization);
    if (source.visualization.mode !== "preset")
      throw new Error("fixture is preset");
    const explicit = {
      ...source,
      visualization: {
        ...source.visualization,
        bindings: {
          ...source.visualization.bindings,
          trend: [{ datasetId: "explicit", fieldId: "value" }],
        },
      },
    };
    expect(
      projectLegacyCanvasHistory(explicit, [scalar], [], [history], []).visual,
    ).toBe(explicit.visualization);
  });
});
