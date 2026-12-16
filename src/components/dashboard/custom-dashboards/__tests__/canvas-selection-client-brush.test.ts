import { describe, expect, it } from "vitest";

import type { CanvasSelection } from "@/components/dashboard/custom-dashboards/canvas-render";
import { filterFromCanvasMark } from "@/components/dashboard/custom-dashboards/canvas-selection-client";
import {
  type DatasetColumn,
  type DatasetMetadata,
  type DatasetTable,
  type DatasetValue,
  datasetValue,
} from "@/lib/analytics/dataset";
import { dashboardCardV2Schema } from "@/lib/custom-dashboards/contract/config-v2";
import {
  analyticsFilterRegistry,
  formatFilterDsl,
  parseFilterDsl,
} from "@/lib/filter-contract";

const lower = Date.UTC(2026, 11, 2),
  upper = Date.UTC(2026, 11, 3);
const site = { type: "site", siteId: "test-site" };
const base = parseFilterDsl('geo.country eq "us"', analyticsFilterRegistry);
const field = { datasetId: "main", fieldId: "x" };
function fixture(
  source: "visit" | "event",
  name: string,
  values: readonly DatasetValue[],
  instant: boolean,
) {
  const card = dashboardCardV2Schema.parse({
    id: "canvas-test",
    queries: [
      {
        kind: "explore",
        id: "main",
        source: site,
        context: { filterMode: "inherit" },
        definition: {
          source,
          grain: source,
          ...(instant ? { interval: "day" } : {}),
          ...(source === "event"
            ? { eventTargets: ["custom:test-event"] }
            : {}),
          dimensions: [{ id: "x", field: { kind: source, field: name } }],
          measures: [
            source === "visit"
              ? { id: "y", operation: "metric", metric: "views" }
              : { id: "y", operation: "count", entity: "event" },
          ],
        },
      },
    ],
    transforms: [],
    visualization: {
      mode: "preset",
      presetId: "table",
      presetVersion: 1,
      bindings: {
        dimensions: [field],
        measures: [{ datasetId: "main", fieldId: "y" }],
      },
    },
  });
  const column: DatasetColumn = {
    id: "x",
    role: "dimension",
    type: instant ? "instant" : "string",
    label: name,
    unit: instant ? "epoch-ms" : null,
    nullable: true,
    aggregation: null,
    semanticType: instant ? "time" : null,
    additivity: "unknown",
    dimensionIdentity: JSON.stringify([source, name]),
  };
  const dataset: DatasetTable = {
    id: "main",
    kind: "table",
    columns: [column],
    rows: values.map((value) => ({ key: [value], values: { x: value } })),
    metadata: {
      factSource: source,
      completeness: "complete",
      precision: "exact",
      provenance: "raw",
      window: {
        fromMs: lower - 3600000,
        toMs: upper + 3600000,
        timeZone: "UTC",
      },
    },
  };
  return { card, dataset, column };
}
const brush: CanvasSelection = {
  kind: "range",
  field,
  values: [datasetValue(lower), datasetValue(upper)],
};

describe("Canvas data-backed range marks", () => {
  it.each([
    ["visit", "visitedAt", "page"],
    ["event", "occurredAt", "event"],
  ] as const)(
    "adds a half-open %s occurrence range to the existing filter",
    (source, name, entity) => {
      const { card, dataset } = fixture(
        source,
        name,
        [...brush.values, datasetValue(null)],
        true,
      );
      const result = filterFromCanvasMark(brush, card, [dataset], base);
      const target = {
        kind: "occurrence-time",
        input: { kind: "entity-root", entity },
      };
      expect(result).toMatchObject({
        scope: "canvas-inherited",
        lifetime: "temporary",
        filter: {
          root: {
            kind: "and",
            children: [
              base.root,
              {
                kind: "condition",
                target,
                operator: "gte",
                value: new Date(lower).toISOString(),
              },
              {
                kind: "condition",
                target,
                operator: "lt",
                value: new Date(upper).toISOString(),
              },
            ],
          },
        },
      });
      expect(base.root?.kind).toBe("condition");
    },
  );

  it("declines forged timestamps, mismatched type/identity and values outside the provider's window", () => {
    const { card, dataset, column } = fixture(
      "visit",
      "visitedAt",
      brush.values,
      true,
    );
    const apply = (selected: CanvasSelection = brush, data = dataset) =>
      filterFromCanvasMark(selected, card, [data], base);
    expect(
      apply({
        ...brush,
        values: [datasetValue(lower + 1), datasetValue(upper)],
      }),
    ).toBeNull();
    expect(
      apply({
        ...brush,
        values: [datasetValue(String(lower)), datasetValue(upper)],
      }),
    ).toBeNull();
    expect(
      apply({ ...brush, values: [datasetValue(upper), datasetValue(lower)] }),
    ).toBeNull();
    expect(apply({ ...brush, values: [datasetValue(lower)] })).toBeNull();
    expect(
      apply(brush, {
        ...dataset,
        metadata: { ...dataset.metadata, window: undefined },
      }),
    ).toBeNull();
    expect(
      apply(brush, {
        ...dataset,
        metadata: {
          ...dataset.metadata,
          window: { fromMs: lower + 1, toMs: upper, timeZone: "UTC" },
        },
      }),
    ).toBeNull();
    expect(
      apply(brush, {
        ...dataset,
        metadata: {
          ...dataset.metadata,
          window: { fromMs: lower, toMs: upper - 1, timeZone: "UTC" },
        },
      }),
    ).toBeNull();
    for (const dimensionIdentity of [
      '["visit","country"]',
      '["event","occurredAt"]',
      '{"source":"visit"}',
      "invalid JSON",
    ]) {
      expect(
        apply(brush, {
          ...dataset,
          columns: [{ ...column, dimensionIdentity }],
        }),
      ).toBeNull();
    }
    expect(
      apply(brush, { ...dataset, columns: [{ ...column, type: "integer" }] }),
    ).toBeNull();
  });
});

describe("Canvas category selections from canonical Event dimensions", () => {
  it("retains full event identity, never a same-looking name, and authorizes exact source only", () => {
    const key = datasetValue("custom:test-event");
    const { card, dataset, column } = fixture(
      "event",
      "key",
      [key, datasetValue("test-event")],
      false,
    );
    const mark: CanvasSelection = { kind: "category", field, values: [key] };
    const filter = filterFromCanvasMark(mark, card, [dataset], base)?.filter;
    expect(filter && formatFilterDsl(filter)).toContain(
      'event.key eq "custom:test-event"',
    );
    expect(
      filterFromCanvasMark(
        { ...mark, values: [datasetValue("test-event")] },
        card,
        [dataset],
        base,
      ),
    ).toBeNull();
    expect(
      filterFromCanvasMark(
        { ...mark, values: [key, key] },
        card,
        [dataset],
        base,
      ),
    ).toBeNull();
    expect(
      filterFromCanvasMark(
        { ...mark, values: [datasetValue(null)] },
        card,
        [dataset],
        base,
      ),
    ).toBeNull();
    expect(
      filterFromCanvasMark(
        mark,
        card,
        [
          {
            ...dataset,
            columns: [{ ...column, dimensionIdentity: '["event","payload"]' }],
          },
        ],
        base,
      ),
    ).toBeNull();
    for (const metadata of [
      { factSource: "visit" },
      { provenance: "rollup" },
      { precision: "approximate" },
      { truncated: true },
    ] satisfies Partial<DatasetMetadata>[]) {
      expect(
        filterFromCanvasMark(
          mark,
          card,
          [{ ...dataset, metadata: { ...dataset.metadata, ...metadata } }],
          base,
        ),
      ).toBeNull();
    }
  });
});
