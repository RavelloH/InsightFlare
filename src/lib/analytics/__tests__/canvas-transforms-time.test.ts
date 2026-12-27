import { describe, expect, it } from "vitest";

import { zonedIntervalBuckets } from "@/lib/analytics/calendar-buckets";
import {
  type CanvasTransform,
  canvasTransformSchema,
  executeCanvasTransforms,
} from "@/lib/analytics/canvas-transforms";
import {
  type DatasetColumn,
  type DatasetTable,
  type DatasetTimeInterval,
  type DatasetValue,
  datasetValue as v,
  NULL_DATASET_VALUE as nul,
} from "@/lib/analytics/dataset";

const hour = 3_600_000;
const day = 24 * hour;
const start = Date.parse("2026-10-05T00:00:00Z");

const measure = (
  id: string,
  extra: Partial<DatasetColumn> = {},
): DatasetColumn => ({
  id,
  label: id,
  role: "measure",
  type: "integer",
  unit: "count",
  nullable: false,
  aggregation: null,
  additivity: "additive",
  semanticType: null,
  ...extra,
});
const at = (interval: DatasetTimeInterval = "hour"): DatasetColumn => ({
  ...measure("at"),
  role: "dimension",
  type: "instant",
  unit: "epoch-ms",
  additivity: "unknown",
  semanticType: "time-bucket",
  timeInterval: interval,
});
const page: DatasetColumn = {
  ...measure("page"),
  role: "dimension",
  type: "string",
  unit: null,
  additivity: "unknown",
};
const mean = measure("mean", {
  type: "decimal",
  unit: "ms",
  nullable: true,
  additivity: "non-additive",
  aggregation: "avg",
  measuredField: "duration",
});

function table(
  columns: readonly DatasetColumn[],
  rows: readonly (readonly DatasetValue[])[],
  metadata: Partial<DatasetTable["metadata"]> = {},
): DatasetTable {
  const keys = columns.filter(({ role }) => role === "dimension").length;
  return {
    id: "q",
    kind: "table",
    columns,
    rows: rows.map((cells) => ({
      key: cells.slice(0, keys),
      values: Object.fromEntries(
        columns.map(({ id }, index) => [id, cells[index]!]),
      ),
    })),
    metadata: {
      factSource: "visit",
      provenance: "raw",
      precision: "exact",
      completeness: "complete",
      grain: "hour",
      truncated: false,
      cursor: null,
      window: { fromMs: start, toMs: start + 5 * hour, timeZone: "UTC" },
      observedPeriods: { untilMs: start + 5 * hour },
      ...metadata,
    },
  };
}
const step = (value: unknown): CanvasTransform =>
  canvasTransformSchema.parse(value);
const fill = (missing: string) =>
  step({
    id: "out",
    kind: "gapFill",
    inputs: ["q"],
    params: { timeField: "at", missing },
  });
const run = (input: DatasetTable, ...steps: CanvasTransform[]) => {
  const result = executeCanvasTransforms([input], steps);
  if (!result.ok) return result.issue.code;
  return result.datasets.get(steps.at(-1)!.id) as DatasetTable;
};
const cells = (result: DatasetTable | string) => {
  if (typeof result === "string") throw new Error(result);
  return result.rows.map(({ values }) =>
    result.columns.map(({ id }) => {
      const value = values[id];
      return value?.kind === "value" ? value.value : value?.kind;
    }),
  );
};

describe("Canvas time periods", () => {
  it("fills every series with zero counts and empty averages", () => {
    const input = table(
      [at(), page, measure("views"), mean],
      [
        [v(start + hour), v("/a"), v(3), v("10.5")],
        [v(start + 3 * hour), v("/a"), v(1), nul],
        [v(start), nul, v(2), v("4")],
      ],
      { totalBasis: "computed", additivePartitionFields: ["views"] },
    );
    const out = run({ ...input, totals: { views: v(6) } }, fill("empty"));
    if (typeof out === "string") throw new Error(out);
    const h = (n: number) => start + n * hour;
    expect(cells(out)).toEqual([
      [h(0), "/a", 0, "null"],
      [h(1), "/a", 3, "10.5"],
      [h(2), "/a", 0, "null"],
      [h(3), "/a", 1, "null"],
      [h(4), "/a", 0, "null"],
      [h(0), "null", 2, "4"],
      [h(1), "null", 0, "null"],
      [h(2), "null", 0, "null"],
      [h(3), "null", 0, "null"],
      [h(4), "null", 0, "null"],
    ]);
    expect(out.rows[0]!.key).toEqual([v(h(0)), v("/a")]);
    expect(out.columns).toEqual(input.columns);
    expect(out.totals).toEqual({ views: v(6) });
    expect(out.metadata).toMatchObject({
      precision: "exact",
      completeness: "complete",
      additivePartitionFields: ["views"],
    });
  });

  it("fills one series from nothing, up to the time of the query", () => {
    const input = (metadata = {}) =>
      table([at(), measure("views")], [], metadata);
    expect(cells(run(input(), fill("empty")))).toHaveLength(5);
    // The third hour had begun; the fourth had not.
    expect(
      cells(
        run(
          input({ observedPeriods: { untilMs: start + 2 * hour + 1 } }),
          fill("empty"),
        ),
      ),
    ).toEqual([0, 1, 2].map((n) => [start + n * hour, 0]));
    // No other series is known, so there is none to fill.
    expect(
      cells(run(table([at(), page, measure("views")], []), fill("empty"))),
    ).toEqual([]);
  });

  it.each([
    ["previous", [null, 4, 4, 4, 10], "integer"],
    ["next", [4, 4, 10, 10, 10], "integer"],
    ["linear", [null, 4, 6, 8, 10], "number"],
  ] as const)("marks %s values as estimates", (missing, expected, type) => {
    const input = table(
      [at(), measure("views", { measuredField: "x" })],
      [
        [v(start + hour), v(4)],
        [v(start + 4 * hour), v(10)],
      ],
    );
    const out = run(input, fill(missing));
    if (typeof out === "string") throw new Error(out);
    expect(cells(out).map(([, value]) => value)).toEqual(
      expected.map((value) => value ?? "null"),
    );
    expect(out.columns[1]).toMatchObject({
      type,
      nullable: true,
      additivity: "non-additive",
    });
    expect(out.columns[1]).not.toHaveProperty("measuredField");
    expect(out.metadata.precision).toBe("approximate");
    expect(out.totals).toBeUndefined();
    // An unknown neighbour gives no straight line.
    const unknown = table(
      [at(), mean],
      [
        [v(start), nul],
        [v(start + 2 * hour), v("3")],
      ],
    );
    expect(cells(run(unknown, fill(missing)))[1]![1]).toBe(
      missing === "next" ? "3" : "null",
    );
  });

  it("refuses anything that may have lost rows", () => {
    const input = table([at(), measure("views")], [[v(start), v(1)]]);
    const filter = step({
      id: "f",
      kind: "filter",
      inputs: ["q"],
      params: {
        mode: "all",
        predicates: [{ fieldId: "views", operator: "gt", value: 1 }],
      },
    });
    expect(run(input, filter, step({ ...fill("empty"), inputs: ["f"] }))).toBe(
      "unsupported_shape",
    );
    expect(
      run(
        table([at(), measure("views")], [], {
          completeness: "partial",
          truncated: true,
        }),
        fill("empty"),
      ),
    ).toBe("incomplete_data");
    for (const [columns, rows] of [
      // A time that starts no hour, twice the same hour, and no interval.
      [[at(), measure("views")], [[v(start + 1), v(1)]]],
      [[{ ...at(), timeInterval: undefined }, measure("views")], []],
    ] as [DatasetColumn[], DatasetValue[][]][])
      expect(run(table(columns, rows), fill("empty"))).toBe(
        "incompatible_keys",
      );
    expect(
      run(
        table(
          [at(), measure("views")],
          [
            [v(start), v(1)],
            [v(start), v(1)],
          ],
        ),
        fill("empty"),
      ),
    ).toBe("non_unique_key");
    expect(
      run(
        table([at(), measure("views")], [], {
          window: { fromMs: start, toMs: start + 1001 * hour, timeZone: "UTC" },
        }),
        fill("empty"),
      ),
    ).toBe("budget");
    expect(
      run(
        table([at(), measure("views")], [], { window: undefined }),
        fill("empty"),
      ),
    ).toBe("incompatible_keys");
  });

  it("keeps both repeated hours and combines them into one local day", () => {
    // New York leaves daylight time on 2026-11-01: 25 hours.
    const from = Date.parse("2026-11-01T04:00:00Z");
    const window = {
      fromMs: from,
      toMs: from + 49 * hour,
      timeZone: "America/New_York",
    };
    const hours = zonedIntervalBuckets({
      ...window,
      interval: "hour",
      maxBuckets: 100,
    }).buckets;
    expect(hours).toHaveLength(49);
    const input = table(
      [at(), measure("views")],
      hours
        .filter((_, i) => i % 7 !== 3)
        .map(({ startMs }) => [v(startMs), v(1)]),
      { window, observedPeriods: { untilMs: window.toMs } },
    );
    const days = step({
      id: "days",
      kind: "group",
      inputs: ["out"],
      params: {
        keys: ["at"],
        time: { fieldId: "at", interval: "day" },
        measures: [
          { as: "views", fieldId: "views", operator: "sum" },
          { as: "hours", operator: "countRows" },
        ],
      },
    });
    const out = run(input, fill("empty"), days);
    expect(cells(out)).toEqual([
      [from, 21, 25],
      [from + 25 * hour, 21, 24],
    ]);
    if (typeof out === "string") throw new Error(out);
    expect(out.columns[0]).toMatchObject({
      timeInterval: "day",
      semanticType: "time-bucket",
    });
    expect(out.metadata.grain).toBe("day");
  });

  it("combines only whole periods and only through a group key", () => {
    const group = (interval: string, keys = ["at"]) => ({
      id: "g",
      kind: "group",
      inputs: ["q"],
      params: {
        keys,
        time: { fieldId: "at", interval },
        measures: [{ as: "n", operator: "countRows" }],
      },
    });
    const window = {
      fromMs: start,
      toMs: start + 40 * day,
      timeZone: "UTC",
    };
    const input = (interval: DatasetTimeInterval, ...days: number[]) =>
      table(
        [at(interval), measure("views")],
        days.map((n) => [v(start + n * day), v(1)]),
        { window },
      );
    // 2026-10-05 is a Monday; the first month starts before the window.
    expect(cells(run(input("day", 0, 6, 7, 30), step(group("week"))))).toEqual([
      [start, 2],
      [start + 7 * day, 1],
      [start + 28 * day, 1],
    ]);
    expect(cells(run(input("day", 0, 26, 27), step(group("month"))))).toEqual([
      [Date.parse("2026-10-01T00:00:00Z"), 2],
      [Date.parse("2026-11-01T00:00:00Z"), 1],
    ]);
    for (const [from, to] of [
      ["week", "month"],
      ["day", "hour"],
      ["day", "day"],
    ] as const)
      expect(run(input(from, 0), step(group(to)))).toBe("incompatible_keys");
    expect(run(input("day", 60), step(group("week")))).toBe(
      "incompatible_keys",
    );
    expect(canvasTransformSchema.safeParse(group("day", [])).success).toBe(
      false,
    );
  });

  it("averages all values so far, and stays empty after an unknown one", () => {
    const values = [2, 4, null, 6].map((n) => (n === null ? nul : v(n)));
    const input = table(
      [at(), page, measure("views", { nullable: true })],
      values.flatMap((value, i) => [
        [v(start + i * hour), v("known"), v(i + 1)],
        [v(start + i * hour), v("gap"), value],
      ]),
    );
    const out = run(
      input,
      step({
        id: "w",
        kind: "window",
        inputs: ["q"],
        params: {
          operation: "cumulativeAvg",
          fieldId: "views",
          as: "so_far",
          partitionBy: ["page"],
          order: [{ fieldId: "at", direction: "asc", absent: "last" }],
        },
      }),
    );
    expect(cells(out).map((row) => row.at(-1))).toEqual([
      1,
      1.5,
      2,
      2.5,
      2,
      3,
      "null",
      "null",
    ]);
    if (typeof out === "string") throw new Error(out);
    expect(out.columns.at(-1)).toMatchObject({
      type: "number",
      additivity: "non-additive",
      aggregation: "result:cumulativeAvg",
    });
  });

  it("rejects rollingAvg and cumulativeAvg on non-additive bounce-rate and avg-duration metrics", () => {
    const bounceRate = measure("bounce_rate", {
      label: "traffic.bounce-rate",
      type: "number",
      unit: "ratio",
      nullable: true,
      additivity: "non-additive",
      aggregation: "ratio",
      semanticType: "ratio",
    });
    const avgDuration = measure("avg_duration", {
      label: "traffic.avg-duration",
      type: "decimal",
      unit: "ms",
      nullable: true,
      additivity: "non-additive",
      aggregation: "avg",
      semanticType: "duration",
    });
    const input = table(
      [at(), measure("views"), bounceRate, avgDuration],
      [
        [v(start), v(100), v(0.1), v("10000")],
        [v(start + hour), v(1), v(1), v("100000")],
      ],
    );
    for (const fieldId of ["bounce_rate", "avg_duration"]) {
      for (const [operation, extra] of [
        ["rollingAvg", { frame: 2 }],
        ["cumulativeAvg", {}],
      ] as const) {
        const result = executeCanvasTransforms(
          [input],
          [
            step({
              id: "w",
              kind: "window",
              inputs: ["q"],
              params: {
                operation,
                fieldId,
                as: "smoothed",
                partitionBy: [],
                order: [{ fieldId: "at", direction: "asc", absent: "last" }],
                ...extra,
              },
            }),
          ],
        );
        expect(result).toMatchObject({
          ok: false,
          issue: {
            code: "unsupported_shape",
            message: expect.stringMatching(
              /rollingSum.*cumulativeSum.*formula/,
            ),
          },
        });
      }
    }

    const okRolling = run(
      input,
      step({
        id: "w",
        kind: "window",
        inputs: ["q"],
        params: {
          operation: "rollingAvg",
          fieldId: "views",
          as: "smoothed",
          partitionBy: [],
          order: [{ fieldId: "at", direction: "asc", absent: "last" }],
          frame: 2,
        },
      }),
    );
    expect(cells(okRolling).map((row) => row.at(-1))).toEqual(["null", 50.5]);

    const visitors = measure("visitors", {
      label: "traffic.visitors",
      type: "integer",
      unit: "count",
      nullable: true,
      additivity: "non-additive",
      aggregation: "traffic.visitors",
      semanticType: "count",
    });
    const dailyVisitors = table(
      [at(), visitors],
      [
        [v(start), v(10)],
        [v(start + hour), v(30)],
      ],
    );
    const smoothedVisitors = run(
      dailyVisitors,
      step({
        id: "w",
        kind: "window",
        inputs: ["q"],
        params: {
          operation: "rollingAvg",
          fieldId: "visitors",
          as: "smoothed",
          partitionBy: [],
          order: [{ fieldId: "at", direction: "asc", absent: "last" }],
          frame: 2,
        },
      }),
    );
    expect(cells(smoothedVisitors).map((row) => row.at(-1))).toEqual([
      "null",
      20,
    ]);
    expect(
      executeCanvasTransforms(
        [dailyVisitors],
        [
          step({
            id: "w",
            kind: "window",
            inputs: ["q"],
            params: {
              operation: "rollingSum",
              fieldId: "visitors",
              as: "summed",
              partitionBy: [],
              order: [{ fieldId: "at", direction: "asc", absent: "last" }],
              frame: 2,
            },
          }),
        ],
      ),
    ).toMatchObject({ ok: false, issue: { code: "unsupported_shape" } });
  });
});
