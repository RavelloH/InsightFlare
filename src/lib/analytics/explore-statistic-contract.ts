import { z } from "zod";

export const EXPLORE_MAX_STATS_AND_MEASURES = 5;
export const EXPLORE_MAX_DISTRIBUTION_CELLS = 1_000;
export const EXPLORE_MAX_1D_EDGES = 33;
export const EXPLORE_MAX_2D_EDGES = 21;
/** Auto bins: the server picks round edges shared by every group. */
export const EXPLORE_MIN_AUTO_BINS = 2;
export const EXPLORE_MAX_AUTO_BINS = EXPLORE_MAX_1D_EDGES - 1;

const statisticId = z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,31}$/);
export const scalarExploreStatisticSchema = z.enum([
  "median",
  "percentile",
  "variance_population",
  "variance_sample",
  "stddev_population",
  "stddev_sample",
  "weighted_avg",
  "first",
  "last",
  "range",
  "iqr",
]);
const scalarWithoutExtra = scalarExploreStatisticSchema.exclude([
  "percentile",
  "weighted_avg",
]);
const distributionKind = z.enum([
  "histogram",
  "histogram_2d",
  "density",
  "cdf",
  "box_summary",
]);

function edges(max: number) {
  return z
    .array(z.number().finite())
    .min(2)
    .max(max)
    .refine(
      (values) =>
        values.every(
          (value, i) =>
            i === 0 ||
            (value > values[i - 1]! && Number.isFinite(value - values[i - 1]!)),
        ),
      { message: "Edges must be strictly increasing with finite widths." },
    );
}

export function exploreStatisticSchema<F extends z.ZodType>(field: F) {
  const base = { id: statisticId, field };
  return z.discriminatedUnion("operation", [
    z.strictObject({ ...base, operation: scalarWithoutExtra }),
    z.strictObject({
      ...base,
      operation: z.literal("percentile"),
      percentile: z.number().min(0).max(1),
    }),
    z.strictObject({
      ...base,
      operation: z.literal("weighted_avg"),
      weight: field,
    }),
    z.strictObject({
      ...base,
      operation: z.enum(["histogram", "density", "cdf"]),
      edges: edges(EXPLORE_MAX_1D_EDGES).optional(),
      bins: z
        .number()
        .int()
        .min(EXPLORE_MIN_AUTO_BINS)
        .max(EXPLORE_MAX_AUTO_BINS)
        .optional(),
    }),
    z.strictObject({
      ...base,
      operation: z.literal("histogram_2d"),
      y: field,
      edges: edges(EXPLORE_MAX_2D_EDGES),
      yEdges: edges(EXPLORE_MAX_2D_EDGES),
    }),
    z.strictObject({ ...base, operation: z.literal("box_summary") }),
  ]);
}

export type ExploreStatistic<F> = (
  | { readonly operation: z.infer<typeof scalarWithoutExtra> }
  | { readonly operation: "percentile"; readonly percentile: number }
  | { readonly operation: "weighted_avg"; readonly weight: F }
  | {
      readonly operation: "histogram" | "density" | "cdf";
      /** Exactly one of edges (explicit) or bins (auto, shared across groups). */
      readonly edges?: readonly number[];
      readonly bins?: number;
      /** Set with the edges that auto bins resolve to, never by a request. */
      readonly spacing?: "widening";
    }
  | {
      readonly operation: "histogram_2d";
      readonly y: F;
      readonly edges: readonly number[];
      readonly yEdges: readonly number[];
    }
  | { readonly operation: "box_summary" }
) & { readonly id: string; readonly field: F };

/** Optional per-visitor rollup: each visitor's facts in a group are first
 * reduced (count of values, sum, avg, min, max), then every statistic is
 * computed across visitors, e.g. purchases per visitor. Facts without a
 * visitor form one missing observation per group. */
export const exploreStatisticRollupSchema = z.strictObject({
  by: z.literal("visitor"),
  operation: z.enum(["count", "sum", "avg", "min", "max"]),
});
export type ExploreStatisticRollup = z.infer<
  typeof exploreStatisticRollupSchema
>;

export function exploreStatisticFields<F>(
  statistics: readonly ExploreStatistic<F>[] = [],
) {
  return statistics.flatMap((stat) =>
    stat.operation === "weighted_avg"
      ? [stat.field, stat.weight]
      : stat.operation === "histogram_2d"
        ? [stat.field, stat.y]
        : [stat.field],
  );
}

export function validateExploreStatistics<F>(
  query: {
    readonly measures: readonly { readonly id: string }[];
    readonly dimensions?: readonly { readonly id: string }[];
    readonly statistics?: readonly ExploreStatistic<F>[];
    readonly sort?: { readonly id: string };
  },
  context: z.RefinementCtx,
) {
  const statistics = query.statistics ?? [];
  if (
    query.measures.length + statistics.length < 1 ||
    query.measures.length + statistics.length > EXPLORE_MAX_STATS_AND_MEASURES
  )
    context.addIssue({
      code: "custom",
      path: [statistics.length ? "statistics" : "measures"],
      message: "Choose one to five measures and statistics combined.",
    });
  if (
    statistics.filter((s) => distributionKind.safeParse(s.operation).success)
      .length > 1
  )
    context.addIssue({
      code: "custom",
      path: ["statistics"],
      message: "At most one distribution may be requested.",
    });
  for (const [i, stat] of statistics.entries())
    if (
      (stat.operation === "histogram" ||
        stat.operation === "density" ||
        stat.operation === "cdf") &&
      (stat.edges === undefined) === (stat.bins === undefined)
    )
      context.addIssue({
        code: "custom",
        path: ["statistics", i],
        message: "Give either explicit edges or an auto bin count.",
      });
  const ids = [
    ...query.measures,
    ...(query.dimensions ?? []),
    ...statistics,
  ].map(({ id }) => id);
  if (new Set(ids).size !== ids.length)
    context.addIssue({
      code: "custom",
      path: ["statistics"],
      message: "Measure, statistic, and dimension IDs must be unique.",
    });
  if (query.sort) {
    const id = query.sort.id;
    if (
      !(query.dimensions ?? []).some((d) => d.id === id) &&
      !query.measures.some((m) => m.id === id) &&
      !statistics.some(
        (s) =>
          s.id === id &&
          scalarExploreStatisticSchema.safeParse(s.operation).success,
      )
    )
      context.addIssue({
        code: "custom",
        path: ["sort", "id"],
        message: "Sort by a selected dimension, measure, or scalar statistic.",
      });
  }
}

const count = z.number().int().nonnegative();
const numberText = z.string().regex(/^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/);
const sampleCounts = z.strictObject({
  total: count,
  valid: count,
  null: count,
  missing: count,
});
const interval = z.strictObject({
  lower: z.number().finite(),
  upper: z.number().finite(),
  upperInclusive: z.boolean(),
});
const oneDimensionalBin = z.strictObject({
  interval,
  count,
  value: z.number().finite().nullable(),
});
const pairedBin = z.strictObject({
  x: interval,
  y: interval,
  count,
  density: z.number().finite().nullable(),
});
const precision = z.enum(["exact", "binary64", "histogram-derived"]);
export const exploreStatisticValueSchema = z.discriminatedUnion("operation", [
  z.strictObject({
    operation: scalarExploreStatisticSchema,
    sample: sampleCounts,
    pairedSample: sampleCounts.optional(),
    pairedValid: count.optional(),
    precision,
    value: numberText.nullable(),
  }),
  z.strictObject({
    operation: z.literal("box_summary"),
    sample: sampleCounts,
    precision,
    whiskers: z.literal("min_max"),
    lower: numberText.nullable(),
    q1: numberText.nullable(),
    median: numberText.nullable(),
    q3: numberText.nullable(),
    upper: numberText.nullable(),
  }),
  z.strictObject({
    operation: z.enum(["histogram", "density", "cdf"]),
    sample: sampleCounts,
    precision,
    inRange: count,
    underflow: count,
    overflow: count,
    /** Auto bins that grow wider away from zero, instead of even ones. */
    spacing: z.literal("widening").optional(),
    bins: z.array(oneDimensionalBin).max(EXPLORE_MAX_1D_EDGES - 1),
  }),
  z.strictObject({
    operation: z.literal("histogram_2d"),
    sample: sampleCounts,
    pairedSample: sampleCounts,
    pairedValid: count,
    precision,
    inRange: count,
    densityPrecision: z.literal("histogram-derived"),
    xUnderflow: count,
    xOverflow: count,
    yUnderflow: count,
    yOverflow: count,
    bins: z.array(pairedBin).max((EXPLORE_MAX_2D_EDGES - 1) ** 2),
  }),
]);

export type ExploreStatisticValue = z.infer<typeof exploreStatisticValueSchema>;
export type ExploreStatisticResults = Readonly<
  Record<string, ExploreStatisticValue>
>;
