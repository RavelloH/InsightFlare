import { describe, expect, it } from "vitest";

import {
  autoExploreBinning,
  autoExploreEdges,
  decodeExploreStatisticSample,
  evaluateExploreStatistic,
  type ExploreStatisticSample,
  pinExploreStatisticEdges,
  resolveExploreStatisticEdges,
} from "@/lib/analytics/explore-statistic-values";
import { exploreProjectionDenied } from "@/lib/edge/analytics/application/event-explore-policy";
import { siteQueryContext } from "@/lib/edge/analytics/contract";
import {
  ExploreEventParamsSchema,
  ExploreVisitParamsSchema,
} from "@/lib/edge/analytics/contract/operations/explore";

const field = { kind: "property", path: "/x", valueType: "number" } as const;
const y = { kind: "property", path: "/y", valueType: "number" } as const;
const missing = { kind: "missing" } as const;
const nil = { kind: "null" } as const;
const n = (value: number | bigint): ExploreStatisticSample => ({
  kind: "value",
  value,
});

describe("bounded Explore statistics", () => {
  it("matches independent scalar references and preserves bigint endpoints", () => {
    const sample = {
      first: [n(4n), nil, n(-2n), n(0n), missing, n(4n), n(2n)],
      second: [],
    };
    for (const [operation, value] of [
      ["first", 4],
      ["last", 2],
      ["median", 2],
      ["range", 6],
      ["iqr", 4],
      ["variance_population", 5.44],
      ["variance_sample", 6.8],
      ["stddev_population", Math.sqrt(5.44)],
      ["stddev_sample", Math.sqrt(6.8)],
    ] as const) {
      const got = evaluateExploreStatistic(
        { id: "s", operation, field },
        sample,
      );
      expect(got).toMatchObject({
        operation,
        sample: { total: 7, valid: 5, null: 1, missing: 1 },
      });
      expect(Number("value" in got ? got.value : undefined)).toBeCloseTo(value);
    }
    const percentile = evaluateExploreStatistic(
      { id: "p", operation: "percentile", percentile: 0.125, field },
      sample,
    );
    expect(percentile).toMatchObject({ value: "-1", precision: "binary64" });
    const big = evaluateExploreStatistic(
      { id: "large", operation: "range", field },
      {
        first: [n(9007199254740992n), n(9007199254740993n)],
        second: [],
      },
    );
    expect(big).toMatchObject({ value: "1", precision: "exact" });
    expect(() =>
      evaluateExploreStatistic(
        { id: "p", operation: "median", field },
        {
          first: [n(9007199254740992n), n(9007199254740993n)],
          second: [],
        },
      ),
    ).toThrow("statistic_requires_representable_number");
  });

  it("requires same-row weights and rejects negative weights", () => {
    const stat = {
      id: "w",
      operation: "weighted_avg",
      field,
      weight: y,
    } as const;
    expect(
      evaluateExploreStatistic(stat, {
        first: [n(12), n(6), n(8), n(10)],
        second: [n(0), missing, nil, n(0)],
      }),
    ).toMatchObject({
      pairedValid: 2,
      value: null,
      pairedSample: { valid: 2, null: 1, missing: 1 },
    });
    expect(() =>
      evaluateExploreStatistic(stat, { first: [n(12)], second: [n(-1n)] }),
    ).toThrow("negative_statistic_weight");
    expect(
      evaluateExploreStatistic(stat, { first: [n(0n)], second: [n(3n)] }),
    ).toMatchObject({ value: "0" });
  });

  it("counts tails, includes only the final upper edge and derives density from true mass", () => {
    const obs = {
      first: [n(-5), n(0), n(2), n(2), n(6), n(7), nil, missing],
      second: [],
    };
    const metadata = {
      inRange: 4,
      underflow: 1,
      overflow: 1,
      sample: { total: 8, valid: 6, null: 1, missing: 1 },
    };
    for (const operation of ["histogram", "density", "cdf"] as const) {
      const got = evaluateExploreStatistic(
        { id: "h", operation, field, edges: [0, 2, 6] },
        obs,
      );
      expect(got).toMatchObject({
        ...metadata,
        bins: [
          { interval: { lower: 0, upper: 2, upperInclusive: false }, count: 1 },
          { interval: { lower: 2, upper: 6, upperInclusive: true }, count: 3 },
        ],
      });
      if (!("bins" in got)) throw Error("expected bins");
      expect(got.bins.map((b) => ("value" in b ? b.value : undefined))).toEqual(
        operation === "histogram"
          ? [1, 3]
          : operation === "density"
            ? [1 / 12, 1 / 8]
            : [2 / 6, 5 / 6],
      );
    }
    const box = evaluateExploreStatistic(
      { id: "b", operation: "box_summary", field },
      obs,
    );
    expect(box).toMatchObject({
      whiskers: "min_max",
      lower: "-5",
      q1: "0.5",
      median: "2",
      q3: "5",
      upper: "7",
    });
  });

  it("keeps schema, numeric field traversal, and caps fail closed", () => {
    const a = {
      id: "stat",
      operation: "histogram_2d",
      field,
      y,
      edges: [0, 2, 6],
      yEdges: [0, 2],
    } as const;
    const input = { source: "event", measures: [], statistics: [a] };
    const request = ExploreEventParamsSchema.parse(input);
    const auth = siteQueryContext("s", "private-dashboard");
    expect(exploreProjectionDenied(auth, request)).toBe(null);
    const reduced = {
      ...auth,
      policy: { ...auth.policy, allowedDetails: new Set<never>() },
    };
    expect(exploreProjectionDenied(reduced, request)).toBe("event.payload");
    expect(
      ExploreEventParamsSchema.safeParse({ ...input, grain: "visit" }).success,
    ).toBe(false);
    expect(
      ExploreEventParamsSchema.safeParse({
        ...input,
        statistics: [a, { ...a, id: "second" }],
      }).success,
    ).toBe(false);
    expect(
      ExploreEventParamsSchema.safeParse({
        ...input,
        statistics: [{ ...a, edges: [1, 1, 2] }],
      }).success,
    ).toBe(false);
    expect(
      ExploreEventParamsSchema.safeParse({
        ...input,
        sort: { id: "stat", direction: "asc" },
      }).success,
    ).toBe(false);
    expect(
      ExploreEventParamsSchema.safeParse({
        ...input,
        statistics: [
          {
            ...a,
            y: { kind: "property", path: "/wrong", valueType: "boolean" },
          },
        ],
      }).success,
    ).toBe(false);
    const v = ExploreVisitParamsSchema.parse({
      source: "visit",
      measures: [],
      statistics: [
        {
          id: "s",
          operation: "last",
          field: { kind: "visit", field: "durationMs" },
        },
      ],
    });
    expect(
      exploreProjectionDenied(
        {
          ...auth,
          policy: { ...auth.policy, allowedFilters: new Set<never>() },
        },
        v,
      ),
    ).toBe("visit.context");
    expect(
      decodeExploreStatisticSample(["integer", "9007199254740993"]),
    ).toEqual(n(9007199254740993n));
    expect(decodeExploreStatisticSample(["real", "1.25"])).toEqual(n(1.25));
    expect(decodeExploreStatisticSample(["missing"])).toEqual(missing);
    expect(decodeExploreStatisticSample(["null"])).toEqual(nil);
    expect(() => decodeExploreStatisticSample(["invalid"])).toThrow(
      "incompatible_or_container_field_type",
    );
  });

  it("allows stable site keys on authorized Visit Explore, not public shares", () => {
    const query = ExploreVisitParamsSchema.parse({
      source: "visit",
      measures: [{ id: "views", operation: "metric", metric: "views" }],
      dimensions: [{ id: "site", field: { kind: "visit", field: "site" } }],
    });
    expect(
      exploreProjectionDenied(
        siteQueryContext("s", "private-dashboard"),
        query,
      ),
    ).toBe(null);
    expect(
      exploreProjectionDenied(siteQueryContext("s", "api-v1"), query),
    ).toBe(null);
    expect(
      exploreProjectionDenied(siteQueryContext("s", "public-share"), query),
    ).toBe("visit.context");
  });

  it("picks round auto edges that cover every value within the bin budget", () => {
    const hundred = Array.from({ length: 100 }, (_, i) => i + 1);
    expect(autoExploreEdges(hundred, 10)).toEqual([
      0, 10, 20, 30, 40, 50, 60, 70, 80, 90, 100,
    ]);
    expect(autoExploreEdges([0.12, 0.5, 0.97], 5)).toEqual([
      0, 0.2, 0.4, 0.6, 0.8, 1,
    ]);
    // Whole-number data never gets fractional bins.
    expect(autoExploreEdges([1, 2, 3], 12)).toEqual([1, 2, 3]);
    expect(autoExploreEdges([7, 7], 12)).toEqual([7, 8]);
    expect(autoExploreEdges([], 12)).toEqual([0, 1]);

    const got = evaluateExploreStatistic(
      { id: "h", operation: "histogram", field, bins: 4 },
      { first: [n(3), n(9), n(14), n(20), nil], second: [] },
    );
    expect(got).toMatchObject({ inRange: 4, underflow: 0, overflow: 0 });
    if (!("bins" in got)) throw Error("expected bins");
    expect(got.bins.length).toBeLessThanOrEqual(4);

    const [resolved] = resolveExploreStatisticEdges(
      [{ id: "h", operation: "cdf", field, bins: 4 } as const],
      () => [n(0), n(40), missing],
    );
    expect(resolved).toMatchObject({ edges: [0, 10, 20, 30, 40] });
  });

  it("widens auto bins that a few extreme values would crowd into one", () => {
    // Most reads take seconds, and a few tabs stay open for hours.
    const seconds = [
      ...Array.from({ length: 40 }, (_, i) => 0.4 + i * 0.05),
      ...Array.from({ length: 100 }, (_, i) => 3 + i * 0.5),
      ...Array.from({ length: 40 }, (_, i) => 60 + i * 20),
      4_000,
      40_000,
    ];
    const durations = seconds.map((value) =>
      n(BigInt(Math.round(value * 1_000))),
    );
    const duration = { kind: "visit", field: "durationMs" } as const;
    const [stat] = resolveExploreStatisticEdges(
      [{ id: "h", operation: "histogram", field: duration, bins: 12 }],
      () => durations,
    );
    const got = evaluateExploreStatistic(stat!, {
      first: durations,
      second: [],
    });
    if (!("bins" in got) || got.operation === "histogram_2d")
      throw Error("expected bins");
    // Clock steps, and every value still counted inside the bins.
    const minute = 60_000;
    expect([
      0,
      ...got.bins.map((b) => ("x" in b ? 0 : b.interval.upper)),
    ]).toEqual([
      0,
      500,
      1_000,
      2_000,
      5_000,
      10_000,
      30_000,
      minute,
      2 * minute,
      5 * minute,
      10 * minute,
      30 * minute,
      720 * minute,
    ]);
    expect(got).toMatchObject({
      spacing: "widening",
      inRange: seconds.length,
      underflow: 0,
      overflow: 0,
    });
    expect(Math.max(...got.bins.map(({ count }) => count))).toBeLessThan(
      seconds.length / 2,
    );
    // A lone group resolves the same bins by itself, and a CDF ends at 100%.
    const cdf = evaluateExploreStatistic(
      { id: "c", operation: "cdf", field: duration, bins: 12 },
      { first: durations, second: [] },
    );
    if (!("bins" in cdf) || cdf.operation === "histogram_2d")
      throw Error("expected bins");
    expect(cdf.bins.map(({ interval }) => interval)).toEqual(
      got.bins.map(({ interval }) => interval),
    );
    expect(cdf.bins.at(-1)).toMatchObject({ value: 1 });
  });

  it("widens other numbers in 1-2-5 steps within the bin budget", () => {
    const counts = [
      ...Array.from({ length: 95 }, () => 1),
      ...[2, 2, 3, 6, 400],
    ];
    expect(autoExploreBinning(counts, 12)).toEqual({
      edges: [1, 2, 5, 10, 20, 50, 100, 200, 500],
      spacing: "widening",
    });
    // The bins past the budget join the end that holds fewer values.
    expect(autoExploreBinning(counts, 3)).toEqual({
      edges: [1, 2, 5, 500],
      spacing: "widening",
    });
    expect(
      autoExploreBinning([1, 2, 3, 4, 5, 6, 1.7e308], 12).edges.at(-1),
    ).toBe(1.7e308);
    const day = 86_400_000;
    expect(
      autoExploreBinning([1, 2, 3, 4, 5, 90 * day], 32, true).edges.slice(-3),
    ).toEqual([20 * day, 50 * day, 100 * day]);
  });

  it.each([
    ["values without extremes", Array.from({ length: 50 }, (_, i) => i)],
    ["equal values", [7, 7, 7]],
    ["only zeros", [0, 0]],
    ["no values", []],
    ["a majority that no bins can split", [...Array(9).fill(0), 12]],
    ["values below zero", [...Array(9).fill(-1), 900]],
    ["values far from zero", [...Array(9).fill(1_003), 1e6]],
  ])("keeps even auto bins for %s", (_, values: number[]) => {
    expect(autoExploreBinning(values, 12)).toEqual({
      edges: autoExploreEdges(values, 12),
    });
  });

  it("accepts either explicit edges or an auto bin count, not both", () => {
    const stat = { id: "h", operation: "histogram", field } as const;
    const parse = (extra: object) =>
      ExploreEventParamsSchema.safeParse({
        source: "event",
        measures: [],
        statistics: [{ ...stat, ...extra }],
      }).success;
    expect(parse({ bins: 12 })).toBe(true);
    expect(parse({ edges: [0, 1, 2] })).toBe(true);
    expect(parse({ edges: [0, 1, 2], bins: 12 })).toBe(false);
    expect(parse({})).toBe(false);
    expect(parse({ edges: [0, 1, 2], spacing: "widening" })).toBe(false);
    expect(parse({ bins: 1 })).toBe(false);
    expect(parse({ bins: 33 })).toBe(false);
  });
});

describe("Explore statistic edge cases", () => {
  const stat = (operation: string, extra: object = {}) =>
    ({ id: "s", operation, field, ...extra }) as never;
  const run = (
    operation: string,
    first: ExploreStatisticSample[],
    extra: object = {},
    second: ExploreStatisticSample[] = [],
  ) => evaluateExploreStatistic(stat(operation, extra), { first, second });

  it("refuses input it cannot represent", () => {
    expect(() => decodeExploreStatisticSample("real")).toThrow(
      "invalid_statistic_projection",
    );
    expect(() => decodeExploreStatisticSample(["real", "1e999"])).toThrow(
      "non_finite_statistic",
    );
    expect(() => run("unheard_of", [n(1)])).toThrow(
      "invalid_statistic_operation",
    );
  });

  it("has no value without observations or usable weight", () => {
    for (const operation of ["range", "iqr", "median", "first", "last"])
      expect(run(operation, [])).toMatchObject({ value: null });
    expect(run("weighted_avg", [n(3)], {}, [n(0)])).toMatchObject({
      value: null,
    });
    expect(run("weighted_avg", [n(0)], {}, [n(2)])).toMatchObject({
      value: "0",
    });
    expect(run("variance_population", [n(0), n(0)])).toMatchObject({
      value: "0",
    });
  });

  it("subtracts mixed integer and real endpoints", () => {
    expect(run("range", [n(1n), n(2.5)])).toMatchObject({
      value: "1.5",
      precision: "binary64",
    });
  });

  it("keeps a density representable when the plain division is not", () => {
    const result = run("histogram_2d", [n(1e-200)], {
      edges: [0, 1e-199],
      yEdges: [0, 1e-199],
    });
    expect(result).toMatchObject({ inRange: 0 });
    const paired = run(
      "histogram_2d",
      [n(5), n(-1), n(99), n(5), n(5)],
      { edges: [0, 10], yEdges: [0, 10] },
      [n(5), n(5), n(5), n(-1), n(99)],
    );
    expect(paired).toMatchObject({
      inRange: 1,
      xUnderflow: 1,
      xOverflow: 1,
      yUnderflow: 1,
      yOverflow: 1,
    });
  });

  it("bins a lone group by itself and reports empty densities", () => {
    expect(run("histogram", [n(1), n(2), n(3)], { bins: 2 })).toMatchObject({
      inRange: 3,
    });
    const empty = run("density", [nil]);
    if (!("bins" in empty)) throw Error("expected bins");
    expect(empty.bins[0]).toMatchObject({ value: null });
    expect(autoExploreEdges([Infinity, 4, 4], 3)).toEqual([4, 5]);
  });

  it("pins the compared window to the edges the current one resolved", () => {
    const stats = [
      { id: "h", operation: "histogram", field, bins: 2 },
      { id: "m", operation: "median", field },
    ] as never[];
    const value = run("histogram", [n(0), n(4)], { bins: 2 });
    const none = run("histogram", [nil], { bins: 2 });
    const pinned = pinExploreStatisticEdges(stats as never, [
      {},
      { statistics: { h: none } },
      { statistics: { h: value } },
    ]);
    expect(pinned?.[0]).toMatchObject({ edges: [0, 2, 4] });
    expect(pinned?.[1]).toBe(stats[1]);
    expect(pinExploreStatisticEdges(stats as never, [])?.[0]).toBe(stats[0]);
    expect(pinExploreStatisticEdges(undefined, [])).toBeUndefined();
  });
});

describe("Event Explore cross-field rules", () => {
  const base = {
    source: "event",
    measures: [{ id: "n", operation: "count", entity: "event" }],
  };
  const paths = (extra: object) => {
    const parsed = ExploreEventParamsSchema.safeParse({ ...base, ...extra });
    return parsed.success
      ? []
      : parsed.error.issues.map((issue) => issue.path.join("."));
  };
  const amount = {
    kind: "property",
    path: "/amountMinor",
    valueType: "number",
  };

  it.each([
    [
      "a rollup without statistics",
      { statisticRollup: { by: "visitor", operation: "sum" } },
      "statisticRollup",
    ],
    [
      "duplicate column IDs",
      { measures: [...base.measures, ...base.measures] },
      "measures",
    ],
    [
      "a sort on a missing column",
      { sort: { id: "gone", direction: "asc" } },
      "sort.id",
    ],
    ["an interval without a time dimension", { interval: "day" }, "interval"],
    ["event rows at visit grain", { grain: "visit" }, "measures"],
    [
      "event dimensions at visit grain",
      {
        grain: "visit",
        dimensions: [{ id: "k", field: { kind: "event", field: "key" } }],
      },
      "dimensions",
    ],
    [
      "average money",
      { measures: [{ id: "a", operation: "avg", field: amount }] },
      "measures",
    ],
    [
      "money statistics that need rounding",
      { statistics: [{ id: "m", operation: "median", field: amount }] },
      "statistics",
    ],
    [
      "a money rollup average",
      {
        statistics: [{ id: "m", operation: "first", field: amount }],
        statisticRollup: { by: "visitor", operation: "avg" },
      },
      "statisticRollup",
    ],
  ])("rejects %s", (_label, extra, path) => {
    expect(paths(extra)).toContain(path);
  });
});
