import { describe, expect, it } from "vitest";

import { zonedIntervalBuckets } from "@/lib/analytics/calendar-buckets";
import {
  type CanvasTransform,
  canvasTransformSchema,
  executeCanvasTransforms,
} from "@/lib/analytics/canvas-transforms";
import { canEqualWeightAverageCanvasColumn } from "@/lib/analytics/canvas-transforms-schema";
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
      equalWeightAverageable: false,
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

  it("preserves equal-weight average provenance through lag and lead for qualifying counts without allowing shifted rates or prior averages", () => {
    const day = 86_400_000;
    const visitors = measure("visitors", {
      label: "traffic.visitors",
      type: "integer",
      unit: "count",
      nullable: true,
      additivity: "non-additive",
      aggregation: "traffic.visitors",
      semanticType: "count",
    });
    const sessions = measure("sessions", {
      label: "traffic.sessions",
      type: "integer",
      unit: "count",
      nullable: true,
      additivity: "non-additive",
      aggregation: "traffic.sessions",
      semanticType: "count",
    });
    const views = measure("views", {
      label: "traffic.views",
      type: "integer",
      unit: "count",
      nullable: false,
      additivity: "additive",
      aggregation: "traffic.views",
      semanticType: "count",
    });
    const bounceRate = measure("bounce_rate", {
      label: "traffic.bounce-rate",
      type: "number",
      unit: "ratio",
      nullable: true,
      additivity: "non-additive",
      aggregation: "traffic.bounce-rate",
      semanticType: "ratio",
    });
    const avgDuration = measure("avg_duration", {
      label: "traffic.avg-duration",
      type: "number",
      unit: "ms",
      nullable: true,
      additivity: "non-additive",
      aggregation: "traffic.avg-duration",
      semanticType: "duration",
    });
    const daily = table(
      [at(), views, visitors, sessions, bounceRate, avgDuration],
      [10, 20, 30, 40, 50, 60, 70, 80].map((count, index) => [
        v(start + index * day),
        v(count * 2),
        v(count),
        v(count + 5),
        v(0.1 * (index + 1)),
        v(1_000 * (index + 1)),
      ]),
    );
    const order = [{ fieldId: "at", direction: "asc", absent: "last" }];

    // Positive: daily traffic.visitors / sessions / views -> lag(1) or lead(1) -> 7-day rollingAvg.
    for (const [fieldId, shiftOp, expectedRowIndex, expectedValue] of [
      ["visitors", "lag", 7, 40],
      ["visitors", "lead", 6, 50],
      ["sessions", "lag", 7, 45],
      ["sessions", "lead", 6, 55],
      ["views", "lag", 7, 80],
      ["views", "lead", 6, 100],
    ] as const) {
      const shiftedStep = step({
        id: "shifted",
        kind: "window",
        inputs: ["q"],
        params: {
          operation: shiftOp,
          fieldId,
          as: "shifted_count",
          offset: 1,
          partitionBy: [],
          order,
        },
      });
      const smoothStep = step({
        id: "smooth",
        kind: "window",
        inputs: ["shifted"],
        params: {
          operation: "rollingAvg",
          fieldId: "shifted_count",
          as: "ma7",
          frame: 7,
          partitionBy: [],
          order,
        },
      });
      const out = executeCanvasTransforms([daily], [shiftedStep, smoothStep]);
      if (!out.ok) throw new Error(JSON.stringify(out.issue));
      const shiftedCol = out.datasets
        .get("shifted")!
        .columns.find((c) => c.id === "shifted_count");
      expect(shiftedCol).toMatchObject({
        type: "integer",
        unit: "count",
        aggregation: `result:${shiftOp}`,
        additivity: "non-additive",
        equalWeightAverageable: true,
      });
      const smoothTable = out.datasets.get("smooth")!;
      const smoothCol = smoothTable.columns.find((c) => c.id === "ma7");
      expect(smoothCol).toMatchObject({
        type: "number",
        unit: "count",
        aggregation: "result:rollingAvg",
        additivity: "non-additive",
      });
      expect(smoothCol?.equalWeightAverageable).toBeUndefined();
      expect(smoothTable.rows[expectedRowIndex]!.values.ma7).toEqual(
        v(expectedValue),
      );
      expect(smoothTable.rows[shiftOp === "lag" ? 0 : 7]!.values.ma7).toEqual({
        kind: "missing",
      });
    }

    // Chained lag(1) -> lead(1) preserves provenance through multiple shifts.
    const chained = executeCanvasTransforms(
      [daily],
      [
        step({
          id: "s1",
          kind: "window",
          inputs: ["q"],
          params: {
            operation: "lag",
            fieldId: "visitors",
            as: "prev_visitors",
            offset: 1,
            partitionBy: [],
            order,
          },
        }),
        step({
          id: "s2",
          kind: "window",
          inputs: ["s1"],
          params: {
            operation: "lead",
            fieldId: "prev_visitors",
            as: "reshifted_visitors",
            offset: 1,
            partitionBy: [],
            order,
          },
        }),
        step({
          id: "s3",
          kind: "window",
          inputs: ["s2"],
          params: {
            operation: "rollingAvg",
            fieldId: "reshifted_visitors",
            as: "ma7",
            frame: 7,
            partitionBy: [],
            order,
          },
        }),
      ],
    );
    expect(chained.ok).toBe(true);

    // Negative: shifted rates/ratios/duration means remain rejected for rollingAvg/cumulativeAvg.
    for (const fieldId of ["bounce_rate", "avg_duration"]) {
      for (const shiftOp of ["lag", "lead"] as const) {
        const shiftedOnly = executeCanvasTransforms(
          [daily],
          [
            step({
              id: "shifted",
              kind: "window",
              inputs: ["q"],
              params: {
                operation: shiftOp,
                fieldId,
                as: "shifted_metric",
                offset: 1,
                partitionBy: [],
                order,
              },
            }),
          ],
        );
        if (!shiftedOnly.ok) throw new Error(JSON.stringify(shiftedOnly.issue));
        const col = shiftedOnly.datasets
          .get("shifted")!
          .columns.find((c) => c.id === "shifted_metric");
        expect(col?.equalWeightAverageable).toBeUndefined();
        expect(col?.unit).toBe(fieldId === "bounce_rate" ? "ratio" : "ms");

        for (const avgOp of ["rollingAvg", "cumulativeAvg"] as const) {
          expect(
            executeCanvasTransforms(
              [daily],
              [
                step({
                  id: "shifted",
                  kind: "window",
                  inputs: ["q"],
                  params: {
                    operation: shiftOp,
                    fieldId,
                    as: "shifted_metric",
                    offset: 1,
                    partitionBy: [],
                    order,
                  },
                }),
                step({
                  id: "smooth",
                  kind: "window",
                  inputs: ["shifted"],
                  params: {
                    operation: avgOp,
                    fieldId: "shifted_metric",
                    as: "bad_avg",
                    ...(avgOp === "rollingAvg" ? { frame: 7 } : {}),
                    partitionBy: [],
                    order,
                  },
                }),
              ],
            ),
          ).toMatchObject({ ok: false, issue: { code: "unsupported_shape" } });
        }
      }
    }

    // Negative: shifting a prior rollingAvg (or averaging a rollingAvg of a shifted count) is rejected.
    for (const shiftOp of ["lag", "lead"] as const) {
      expect(
        executeCanvasTransforms(
          [daily],
          [
            step({
              id: "ma1",
              kind: "window",
              inputs: ["q"],
              params: {
                operation: "rollingAvg",
                fieldId: "visitors",
                as: "ma7_first",
                frame: 7,
                partitionBy: [],
                order,
              },
            }),
            step({
              id: "shifted",
              kind: "window",
              inputs: ["ma1"],
              params: {
                operation: shiftOp,
                fieldId: "ma7_first",
                as: "shifted_ma",
                offset: 1,
                partitionBy: [],
                order,
              },
            }),
            step({
              id: "ma2",
              kind: "window",
              inputs: ["shifted"],
              params: {
                operation: "rollingAvg",
                fieldId: "shifted_ma",
                as: "ma_of_ma",
                frame: 7,
                partitionBy: [],
                order,
              },
            }),
          ],
        ),
      ).toMatchObject({ ok: false, issue: { code: "unsupported_shape" } });

      // Negative: rollingAvg strips equalWeightAverageable so a second rollingAvg fails.
      expect(
        executeCanvasTransforms(
          [daily],
          [
            step({
              id: "shifted",
              kind: "window",
              inputs: ["q"],
              params: {
                operation: shiftOp,
                fieldId: "visitors",
                as: "shifted_visitors",
                offset: 1,
                partitionBy: [],
                order,
              },
            }),
            step({
              id: "ma1",
              kind: "window",
              inputs: ["shifted"],
              params: {
                operation: "rollingAvg",
                fieldId: "shifted_visitors",
                as: "ma7",
                frame: 7,
                partitionBy: [],
                order,
              },
            }),
            step({
              id: "ma2",
              kind: "window",
              inputs: ["ma1"],
              params: {
                operation: "rollingAvg",
                fieldId: "ma7",
                as: "ma_of_ma",
                frame: 7,
                partitionBy: [],
                order,
              },
            }),
          ],
        ),
      ).toMatchObject({ ok: false, issue: { code: "unsupported_shape" } });

      // Negative: shifted columns remain non-additive and cannot be summed.
      for (const fieldId of ["visitors", "views"]) {
        expect(
          executeCanvasTransforms(
            [daily],
            [
              step({
                id: "shifted",
                kind: "window",
                inputs: ["q"],
                params: {
                  operation: shiftOp,
                  fieldId,
                  as: "shifted_count",
                  offset: 1,
                  partitionBy: [],
                  order,
                },
              }),
              step({
                id: "summed",
                kind: "window",
                inputs: ["shifted"],
                params: {
                  operation: "rollingSum",
                  fieldId: "shifted_count",
                  as: "bad_sum",
                  frame: 7,
                  partitionBy: [],
                  order,
                },
              }),
            ],
          ),
        ).toMatchObject({ ok: false, issue: { code: "unsupported_shape" } });
      }
    }
  });

  it("rejects equal-weight averages on estimated gapFill modes while preserving empty gapFill", () => {
    // Controlled fixture: observed days 10, missing, 30 across a 3-day window.
    // With missing="previous", day 2 is estimated as 10, which would skew the
    // arithmetic average to 16⅔ instead of the observed-days mean 20.
    const daily = table(
      [
        at("day"),
        measure("visitors", {
          aggregation: "traffic.visitors",
          additivity: "non-additive",
          nullable: true,
        }),
        measure("sessions", {
          aggregation: "traffic.sessions",
          additivity: "non-additive",
          nullable: true,
        }),
        measure("views", {
          aggregation: "traffic.views",
          additivity: "additive",
        }),
      ],
      [
        [v(start), v(10), v(12), v(100)],
        [v(start + 2 * day), v(30), v(36), v(300)],
      ],
      {
        window: { fromMs: start, toMs: start + 3 * day, timeZone: "UTC" },
        observedPeriods: { untilMs: start + 3 * day },
      },
    );
    const order = [{ fieldId: "at", direction: "asc", absent: "last" }];

    for (const missing of ["previous", "next", "linear"] as const) {
      const filledOnly = executeCanvasTransforms(
        [daily],
        [
          step({
            id: "filled",
            kind: "gapFill",
            inputs: ["q"],
            params: { timeField: "at", missing },
          }),
        ],
      );
      if (!filledOnly.ok) throw new Error(JSON.stringify(filledOnly.issue));
      const filledTable = filledOnly.datasets.get("filled")!;

      for (const fieldId of ["visitors", "sessions", "views"] as const) {
        const col = filledTable.columns.find((c) => c.id === fieldId)!;
        expect(col.additivity).toBe("non-additive");
        expect(col.equalWeightAverageable).toBe(false);
        expect(canEqualWeightAverageCanvasColumn(col)).toBe(false);

        // group.avg rejected
        expect(
          executeCanvasTransforms(
            [daily],
            [
              step({
                id: "filled",
                kind: "gapFill",
                inputs: ["q"],
                params: { timeField: "at", missing },
              }),
              step({
                id: "avg",
                kind: "group",
                inputs: ["filled"],
                params: {
                  keys: [],
                  measures: [{ operator: "avg", fieldId, as: "mean_val" }],
                },
              }),
            ],
          ),
        ).toMatchObject({ ok: false, issue: { code: "unsupported_shape" } });

        // window.rollingAvg and window.cumulativeAvg rejected
        for (const avgOp of ["rollingAvg", "cumulativeAvg"] as const) {
          expect(
            executeCanvasTransforms(
              [daily],
              [
                step({
                  id: "filled",
                  kind: "gapFill",
                  inputs: ["q"],
                  params: { timeField: "at", missing },
                }),
                step({
                  id: "avg",
                  kind: "window",
                  inputs: ["filled"],
                  params: {
                    operation: avgOp,
                    fieldId,
                    as: "smooth_val",
                    ...(avgOp === "rollingAvg" ? { frame: 3 } : {}),
                    partitionBy: [],
                    order,
                  },
                }),
              ],
            ),
          ).toMatchObject({ ok: false, issue: { code: "unsupported_shape" } });
        }

        // Shifting an estimated gap-filled column via lag/lead does not restore eligibility.
        for (const shiftOp of ["lag", "lead"] as const) {
          expect(
            executeCanvasTransforms(
              [daily],
              [
                step({
                  id: "filled",
                  kind: "gapFill",
                  inputs: ["q"],
                  params: { timeField: "at", missing },
                }),
                step({
                  id: "shifted",
                  kind: "window",
                  inputs: ["filled"],
                  params: {
                    operation: shiftOp,
                    fieldId,
                    as: "shifted_val",
                    offset: 1,
                    partitionBy: [],
                    order,
                  },
                }),
                step({
                  id: "avg",
                  kind: "window",
                  inputs: ["shifted"],
                  params: {
                    operation: "rollingAvg",
                    fieldId: "shifted_val",
                    as: "smooth_val",
                    frame: 3,
                    partitionBy: [],
                    order,
                  },
                }),
              ],
            ),
          ).toMatchObject({ ok: false, issue: { code: "unsupported_shape" } });
        }
      }
    }

    // Positive: missing="empty" preserves observed-period semantics and allows
    // group.avg, rollingAvg, cumulativeAvg, and lag/lead -> rollingAvg.
    const emptyGroupAvg = executeCanvasTransforms(
      [daily],
      [
        step({
          id: "filled",
          kind: "gapFill",
          inputs: ["q"],
          params: { timeField: "at", missing: "empty" },
        }),
        step({
          id: "avg",
          kind: "group",
          inputs: ["filled"],
          params: {
            keys: [],
            measures: [
              { operator: "avg", fieldId: "visitors", as: "avg_visitors" },
              { operator: "avg", fieldId: "sessions", as: "avg_sessions" },
              { operator: "avg", fieldId: "views", as: "avg_views" },
            ],
          },
        }),
      ],
    );
    if (!emptyGroupAvg.ok) throw new Error(JSON.stringify(emptyGroupAvg.issue));
    const emptyFilled = emptyGroupAvg.datasets.get("filled")!;
    for (const fieldId of ["visitors", "sessions", "views"] as const) {
      const col = emptyFilled.columns.find((c) => c.id === fieldId)!;
      expect(col.equalWeightAverageable).toBeUndefined();
      expect(canEqualWeightAverageCanvasColumn(col)).toBe(true);
    }
    // Nullable visitors/sessions get null for the absent day, so the observed-days
    // mean is (10 + 30) / 2 = 20 and (12 + 36) / 2 = 24.
    const emptyAvgTable = emptyGroupAvg.datasets.get("avg")!;
    if (emptyAvgTable.kind !== "table") throw new Error("expected table");
    expect(cells(emptyAvgTable)).toEqual([[20, 24, 400 / 3]]);

    for (const fieldId of ["visitors", "sessions", "views"] as const) {
      for (const avgOp of ["rollingAvg", "cumulativeAvg"] as const) {
        const res = executeCanvasTransforms(
          [daily],
          [
            step({
              id: "filled",
              kind: "gapFill",
              inputs: ["q"],
              params: { timeField: "at", missing: "empty" },
            }),
            step({
              id: "avg",
              kind: "window",
              inputs: ["filled"],
              params: {
                operation: avgOp,
                fieldId,
                as: "smooth_val",
                ...(avgOp === "rollingAvg" ? { frame: 3 } : {}),
                partitionBy: [],
                order,
              },
            }),
          ],
        );
        expect(res.ok).toBe(true);
      }
      for (const shiftOp of ["lag", "lead"] as const) {
        const res = executeCanvasTransforms(
          [daily],
          [
            step({
              id: "filled",
              kind: "gapFill",
              inputs: ["q"],
              params: { timeField: "at", missing: "empty" },
            }),
            step({
              id: "shifted",
              kind: "window",
              inputs: ["filled"],
              params: {
                operation: shiftOp,
                fieldId,
                as: "shifted_val",
                offset: 1,
                partitionBy: [],
                order,
              },
            }),
            step({
              id: "avg",
              kind: "window",
              inputs: ["shifted"],
              params: {
                operation: "rollingAvg",
                fieldId: "shifted_val",
                as: "smooth_val",
                frame: 3,
                partitionBy: [],
                order,
              },
            }),
          ],
        );
        expect(res.ok).toBe(true);
      }
    }
  });

  it("preserves explicit denial across repeated/rekeyed columns (unpivot, mixed provenance, pivot, align broadcast, group-key)", () => {
    const window = {
      fromMs: Date.UTC(2026, 2, 1),
      toMs: Date.UTC(2026, 2, 4),
      timeZone: "UTC",
    };
    const daily: DatasetTable = {
      kind: "table",
      id: "q",
      columns: [
        at("day"),
        {
          id: "visitors",
          label: "Visitors",
          role: "measure",
          type: "integer",
          unit: "count",
          nullable: true,
          aggregation: "traffic.visitors",
          additivity: "non-additive",
          semanticType: null,
        },
        {
          id: "views",
          label: "Views",
          role: "measure",
          type: "integer",
          unit: "count",
          nullable: false,
          aggregation: "traffic.views",
          additivity: "additive",
          semanticType: null,
        },
      ],
      rows: [
        {
          key: [v(Date.UTC(2026, 2, 1))],
          values: {
            at: v(Date.UTC(2026, 2, 1)),
            visitors: v(10),
            views: v(100),
          },
        },
        // March 2 is missing.
        {
          key: [v(Date.UTC(2026, 2, 3))],
          values: {
            at: v(Date.UTC(2026, 2, 3)),
            visitors: v(30),
            views: v(300),
          },
        },
      ],
      metadata: {
        window,
        grain: "day",
        factSource: "visit",
        provenance: "raw",
        precision: "exact",
        completeness: "complete",
        observedPeriods: { untilMs: window.toMs },
      },
    };
    const order = [
      { fieldId: "at", direction: "asc" as const, absent: "last" as const },
    ];

    const assertAverageRejected = (
      inputs: readonly DatasetTable[],
      prefix: readonly CanvasTransform[],
      inputId: string,
      fieldId: string,
      windowPartition: readonly string[] = [],
      windowOrder: readonly {
        fieldId: string;
        direction: "asc" | "desc";
        absent: "first" | "last";
      }[] = order,
    ) => {
      const base = executeCanvasTransforms(inputs, prefix);
      if (!base.ok) throw new Error(JSON.stringify(base.issue));
      const baseTable = base.datasets.get(inputId)!;
      if (baseTable.kind !== "table") throw new Error("expected table");
      const col = baseTable.columns.find((c) => c.id === fieldId)!;
      expect(col.equalWeightAverageable).toBe(false);
      expect(canEqualWeightAverageCanvasColumn(col)).toBe(false);

      expect(
        executeCanvasTransforms(inputs, [
          ...prefix,
          step({
            id: "avg",
            kind: "group",
            inputs: [inputId],
            params: {
              keys: [],
              measures: [{ operator: "avg", fieldId, as: "mean_val" }],
            },
          }),
        ]),
      ).toMatchObject({ ok: false, issue: { code: "unsupported_shape" } });

      for (const avgOp of ["rollingAvg", "cumulativeAvg"] as const) {
        expect(
          executeCanvasTransforms(inputs, [
            ...prefix,
            step({
              id: "avg",
              kind: "window",
              inputs: [inputId],
              params: {
                operation: avgOp,
                fieldId,
                as: "smooth_val",
                ...(avgOp === "rollingAvg" ? { frame: 3 } : {}),
                partitionBy: [...windowPartition],
                order: [...windowOrder],
              },
            }),
          ]),
        ).toMatchObject({ ok: false, issue: { code: "unsupported_shape" } });
      }
    };

    // 1. Exact regression: gapFill(previous/next/linear) -> project visitors twice
    // (a, b, retaining at) -> unpivot(a, b -> value) -> group.avg / rollingAvg / cumulativeAvg.
    for (const missing of ["previous", "next", "linear"] as const) {
      assertAverageRejected(
        [daily],
        [
          step({
            id: "filled",
            kind: "gapFill",
            inputs: ["q"],
            params: { timeField: "at", missing },
          }),
          step({
            id: "proj",
            kind: "project",
            inputs: ["filled"],
            params: {
              fields: [
                { fieldId: "at" },
                { fieldId: "visitors", as: "a" },
                { fieldId: "visitors", as: "b" },
              ],
            },
          }),
          step({
            id: "unpivoted",
            kind: "unpivot",
            inputs: ["proj"],
            params: {
              keyFields: ["at"],
              fields: ["a", "b"],
              nameField: "name",
              valueField: "value",
            },
          }),
        ],
        "unpivoted",
        "value",
        ["name"],
      );
    }

    // 2. Mixed source provenance in unpivot: first column is eligible observed
    // visitors (gapFill empty), second column is denied estimated visitors
    // (gapFill previous). Eligibility must NOT be restored from source[0].
    assertAverageRejected(
      [daily],
      [
        step({
          id: "observed",
          kind: "gapFill",
          inputs: ["q"],
          params: { timeField: "at", missing: "empty" },
        }),
        step({
          id: "estimated",
          kind: "gapFill",
          inputs: ["q"],
          params: { timeField: "at", missing: "previous" },
        }),
        step({
          id: "obsProj",
          kind: "project",
          inputs: ["observed"],
          params: {
            fields: [{ fieldId: "at" }, { fieldId: "visitors", as: "a" }],
          },
        }),
        step({
          id: "estProj",
          kind: "project",
          inputs: ["estimated"],
          params: {
            fields: [{ fieldId: "at" }, { fieldId: "visitors", as: "b" }],
          },
        }),
        step({
          id: "aligned",
          kind: "align",
          inputs: ["obsProj", "estProj"],
          params: {
            mode: "inner",
            keys: [{ left: "at", right: "at" }],
            matchAbsent: "never",
            broadcast: "none",
            rightFields: [{ fieldId: "b", as: "b" }],
          },
        }),
        step({
          id: "unpivoted",
          kind: "unpivot",
          inputs: ["aligned"],
          params: {
            keyFields: ["at"],
            fields: ["a", "b"],
            nameField: "name",
            valueField: "value",
          },
        }),
      ],
      "unpivoted",
      "value",
      ["name"],
    );

    // 3. Unpivot keyField path: estimated visitors carried in keyFields when
    // repeated across unpivoted rows retains equalWeightAverageable: false.
    assertAverageRejected(
      [daily],
      [
        step({
          id: "filled",
          kind: "gapFill",
          inputs: ["q"],
          params: { timeField: "at", missing: "previous" },
        }),
        step({
          id: "proj",
          kind: "project",
          inputs: ["filled"],
          params: {
            fields: [
              { fieldId: "at" },
              { fieldId: "visitors" },
              { fieldId: "views", as: "v1" },
              { fieldId: "views", as: "v2" },
            ],
          },
        }),
        step({
          id: "unpivoted",
          kind: "unpivot",
          inputs: ["proj"],
          params: {
            keyFields: ["at", "visitors"],
            fields: ["v1", "v2"],
            nameField: "name",
            valueField: "value",
          },
        }),
      ],
      "unpivoted",
      "visitors",
      ["name"],
    );

    // 4. Group-key path: estimated visitors used as a group key retains denial.
    assertAverageRejected(
      [daily],
      [
        step({
          id: "filled",
          kind: "gapFill",
          inputs: ["q"],
          params: { timeField: "at", missing: "previous" },
        }),
        step({
          id: "grouped",
          kind: "group",
          inputs: ["filled"],
          params: {
            keys: ["visitors"],
            measures: [{ operator: "countRows", as: "days" }],
          },
        }),
      ],
      "grouped",
      "visitors",
      [],
      [{ fieldId: "visitors", direction: "asc", absent: "last" }],
    );

    // 5. Pivot rowField path and pivot -> unpivot exclusive parts of estimated visitors.
    assertAverageRejected(
      [daily],
      [
        step({
          id: "filled",
          kind: "gapFill",
          inputs: ["q"],
          params: { timeField: "at", missing: "previous" },
        }),
        step({
          id: "pivoted",
          kind: "pivot",
          inputs: ["filled"],
          params: {
            rowFields: ["visitors"],
            columnField: "at",
            measures: ["views"],
          },
        }),
      ],
      "pivoted",
      "visitors",
      [],
      [{ fieldId: "visitors", direction: "asc", absent: "last" }],
    );

    const dailyBySeries: DatasetTable = {
      ...daily,
      id: "qs",
      columns: [
        daily.columns[0]!,
        {
          id: "series",
          label: "Series",
          role: "dimension",
          type: "string",
          unit: null,
          nullable: false,
          aggregation: null,
          additivity: "unknown",
          semanticType: null,
        },
        daily.columns[1]!,
      ],
      rows: [
        {
          key: [v(Date.UTC(2026, 2, 1)), v("a")],
          values: {
            at: v(Date.UTC(2026, 2, 1)),
            series: v("a"),
            visitors: v(10),
          },
        },
        {
          key: [v(Date.UTC(2026, 2, 3)), v("a")],
          values: {
            at: v(Date.UTC(2026, 2, 3)),
            series: v("a"),
            visitors: v(30),
          },
        },
        {
          key: [v(Date.UTC(2026, 2, 1)), v("b")],
          values: {
            at: v(Date.UTC(2026, 2, 1)),
            series: v("b"),
            visitors: v(20),
          },
        },
        {
          key: [v(Date.UTC(2026, 2, 3)), v("b")],
          values: {
            at: v(Date.UTC(2026, 2, 3)),
            series: v("b"),
            visitors: v(40),
          },
        },
      ],
    };
    const pivotedEst = executeCanvasTransforms(
      [dailyBySeries],
      [
        step({
          id: "filled",
          kind: "gapFill",
          inputs: ["qs"],
          params: { timeField: "at", missing: "previous" },
        }),
        step({
          id: "pivoted",
          kind: "pivot",
          inputs: ["filled"],
          params: {
            rowFields: ["at"],
            columnField: "series",
            measures: ["visitors"],
          },
        }),
      ],
    );
    if (!pivotedEst.ok) throw new Error(JSON.stringify(pivotedEst.issue));
    const pivotedEstTable = pivotedEst.datasets.get("pivoted")!;
    if (pivotedEstTable.kind !== "table") throw new Error("expected table");
    const pivotMeasureIds = pivotedEstTable.columns
      .filter((c) => c.id !== "at")
      .map((c) => c.id);
    expect(pivotMeasureIds).toHaveLength(2);
    assertAverageRejected(
      [dailyBySeries],
      [
        step({
          id: "filled",
          kind: "gapFill",
          inputs: ["qs"],
          params: { timeField: "at", missing: "previous" },
        }),
        step({
          id: "pivoted",
          kind: "pivot",
          inputs: ["filled"],
          params: {
            rowFields: ["at"],
            columnField: "series",
            measures: ["visitors"],
          },
        }),
        step({
          id: "unpivoted",
          kind: "unpivot",
          inputs: ["pivoted"],
          params: {
            keyFields: ["at"],
            fields: pivotMeasureIds,
            nameField: "series",
            valueField: "value",
          },
        }),
      ],
      "unpivoted",
      "value",
      ["series"],
    );

    // 6. Align broadcast paths (both right and left broadcast) preserve denial.
    const scalarDenied: DatasetTable = {
      kind: "table",
      id: "scalar",
      columns: [
        {
          id: "est_visitors",
          label: "Estimated Visitors",
          role: "measure",
          type: "integer",
          unit: "count",
          nullable: true,
          aggregation: "traffic.visitors",
          additivity: "non-additive",
          semanticType: null,
          equalWeightAverageable: false,
        },
      ],
      rows: [{ key: [], values: { est_visitors: v(10) } }],
      metadata: {
        window,
        grain: "scalar",
        factSource: "visit",
        provenance: "derived",
        precision: "approximate",
        completeness: "complete",
      },
    };
    assertAverageRejected(
      [daily, scalarDenied],
      [
        step({
          id: "broadcastRight",
          kind: "align",
          inputs: ["q", "scalar"],
          params: {
            mode: "inner",
            keys: [],
            matchAbsent: "never",
            broadcast: "right",
            rightFields: [{ fieldId: "est_visitors", as: "est_visitors" }],
          },
        }),
      ],
      "broadcastRight",
      "est_visitors",
    );
    assertAverageRejected(
      [scalarDenied, daily],
      [
        step({
          id: "broadcastLeft",
          kind: "align",
          inputs: ["scalar", "q"],
          params: {
            mode: "inner",
            keys: [],
            matchAbsent: "never",
            broadcast: "left",
            rightFields: [
              { fieldId: "at", as: "at" },
              { fieldId: "visitors", as: "visitors" },
            ],
          },
        }),
      ],
      "broadcastLeft",
      "est_visitors",
    );

    // 7. Positive controls: legitimate observed daily counts, lag/lead shifted
    // counts, empty gapFill, and pivot -> unpivot of exclusive observed parts
    // remain eligible for equal-weight averages.
    const pivotedObs = executeCanvasTransforms(
      [dailyBySeries],
      [
        step({
          id: "filled",
          kind: "gapFill",
          inputs: ["qs"],
          params: { timeField: "at", missing: "empty" },
        }),
        step({
          id: "pivoted",
          kind: "pivot",
          inputs: ["filled"],
          params: {
            rowFields: ["at"],
            columnField: "series",
            measures: ["visitors"],
          },
        }),
      ],
    );
    if (!pivotedObs.ok) throw new Error(JSON.stringify(pivotedObs.issue));
    const pivotedObsTable = pivotedObs.datasets.get("pivoted")!;
    if (pivotedObsTable.kind !== "table") throw new Error("expected table");
    const obsPivotIds = pivotedObsTable.columns
      .filter((c) => c.id !== "at")
      .map((c) => c.id);
    const roundTripAvg = executeCanvasTransforms(
      [dailyBySeries],
      [
        step({
          id: "filled",
          kind: "gapFill",
          inputs: ["qs"],
          params: { timeField: "at", missing: "empty" },
        }),
        step({
          id: "pivoted",
          kind: "pivot",
          inputs: ["filled"],
          params: {
            rowFields: ["at"],
            columnField: "series",
            measures: ["visitors"],
          },
        }),
        step({
          id: "unpivoted",
          kind: "unpivot",
          inputs: ["pivoted"],
          params: {
            keyFields: ["at"],
            fields: obsPivotIds,
            nameField: "series",
            valueField: "value",
          },
        }),
        step({
          id: "avg",
          kind: "group",
          inputs: ["unpivoted"],
          params: {
            keys: [],
            measures: [{ operator: "avg", fieldId: "value", as: "mean_val" }],
          },
        }),
      ],
    );
    if (!roundTripAvg.ok) throw new Error(JSON.stringify(roundTripAvg.issue));
    const roundTripTable = roundTripAvg.datasets.get("avg")!;
    if (roundTripTable.kind !== "table") throw new Error("expected table");
    // Observed values are 10, 30, 20, 40 (nulls on missing day excluded) -> mean 25.
    expect(cells(roundTripTable)).toEqual([[25]]);
  });
});
