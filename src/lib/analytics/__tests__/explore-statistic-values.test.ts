import { describe, expect, it } from "vitest";

import {
  autoExploreEdges,
  decodeExploreStatisticSample,
  evaluateExploreStatistic,
  type ExploreStatisticSample,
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
    expect(parse({ bins: 1 })).toBe(false);
    expect(parse({ bins: 33 })).toBe(false);
  });
});
