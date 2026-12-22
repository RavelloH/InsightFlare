import { z } from "zod";

import {
  eventTargetFromKey,
  type EventTargetInput,
} from "@/lib/edge/analytics/contract/event-identity";
import type { BaseQuery } from "@/lib/edge/analytics/contract/types";

import {
  EventExploreBaseParamsSchema,
  type EventExploreColumn,
  EventExploreParamsSchema,
  type EventExploreQuery,
  type EventExploreResult,
  type EventExploreRow,
  type EventFieldRef,
  EventFieldRefSchema,
} from "./events";
import {
  type ExploreStatistic,
  exploreStatisticSchema,
  exploreStatisticValueSchema,
  scalarExploreStatisticSchema,
  validateExploreStatistics,
} from "./explore-statistics";

export const VISIT_EXPLORE_METRICS = [
  "views",
  "sessions",
  "visitors",
  "bounces",
  "totalDurationMs",
  "durationViews",
  "avgDurationMs",
  "bounceRate",
  "viewsPerSession",
] as const;

/** Stable identity semantics for the scoped Visit scalar consumer.
 * The provider counts (site_pk, local ID) pairs in the full requested window;
 * these values can never be summed across overlapping identity time buckets. */
export const SCOPED_VISIT_DISTINCT_METRICS = {
  sessions: "site-local-distinct-session-count-sum",
  visitors: "site-local-distinct-visitor-count-sum",
} as const;

export function scopedVisitDistinctSemanticType(metric: string) {
  return metric === "sessions" || metric === "visitors"
    ? SCOPED_VISIT_DISTINCT_METRICS[metric]
    : null;
}

export {
  OBSERVED_SESSION_VIEW_BANDS,
  OBSERVED_VISITOR_SESSION_BANDS,
} from "@/lib/analytics/calculation";

// Closed site-rank projection shared by the provider and private schema inference.
// This is not a public EventFieldRef.
export const EVENT_SITE_RANKING_COLUMN = {
  id: "site",
  role: "dimension",
  valueType: "string",
  nullable: false,
  unit: null,
} as const satisfies EventExploreColumn;
export const SCOPED_SITE_RANKING_MAX_SITES = 50;
export const SCOPED_VISIT_HOURLY_MAX_BUCKETS = 100;

export function canRankScopedSites(siteCount: number): boolean {
  return siteCount > 0 && siteCount <= SCOPED_SITE_RANKING_MAX_SITES;
}

export const VISIT_EXPLORE_DIMENSIONS = [
  "pathname",
  "title",
  "hostname",
  "referrerHost",
  "utmSource",
  "utmMedium",
  "utmCampaign",
  "utmTerm",
  "utmContent",
  "country",
  "region",
  "city",
  "browser",
  "os",
  "deviceType",
  "visitedAt",
  "site",
] as const;
export const VISIT_EXPLORE_NUMERIC_FIELDS = ["durationMs"] as const;

const columnId = z
  .string()
  .min(1)
  .max(32)
  .regex(/^[A-Za-z][A-Za-z0-9_]*$/);
const visitDimensionField = z
  .object({ kind: z.literal("visit"), field: z.enum(VISIT_EXPLORE_DIMENSIONS) })
  .strict();
const visitNumericField = z
  .object({
    kind: z.literal("visit"),
    field: z.enum(VISIT_EXPLORE_NUMERIC_FIELDS),
  })
  .strict();

const visitMeasure = z.discriminatedUnion("operation", [
  z
    .object({
      id: columnId,
      operation: z.literal("metric"),
      metric: z
        .enum(VISIT_EXPLORE_METRICS)
        .describe(
          "Bounce eligibility uses exactly one Visit in the unfiltered half-open report window. The rate divides bounces by distinct Visit sessions in each group and is null if no session qualifies; this is not the Pages entry bounce rate.",
        ),
    })
    .strict(),
  z
    .object({
      id: columnId,
      operation: z.literal("count_distinct"),
      field: visitDimensionField,
    })
    .strict(),
  z
    .object({
      id: columnId,
      operation: z.enum(["sum", "avg", "min", "max"]),
      field: visitNumericField,
    })
    .strict(),
]);

/** Tagged inputs are only normalized at the new Explore boundary. */
export function normalizeExploreEventTarget(
  target: EventTargetInput,
): EventTargetInput | null {
  if (typeof target !== "string" || !/^(custom|system):/.test(target))
    return target;
  return eventTargetFromKey(target);
}

export const ExploreEventParamsSchema = EventExploreBaseParamsSchema.extend({
  source: z.literal("event"),
}).superRefine((input, context) => {
  const query = Object.fromEntries(
    Object.keys(EventExploreBaseParamsSchema.shape).map((key) => [
      key,
      input[key as keyof typeof input],
    ]),
  );
  const eventTargets = input.eventTargets?.map(normalizeExploreEventTarget);
  const checked = EventExploreParamsSchema.safeParse({
    ...query,
    eventTargets,
  });
  if (!checked.success) {
    for (const issue of checked.error.issues)
      context.addIssue({
        code: "custom",
        path: issue.path,
        message: issue.message,
      });
  }
});
export const ExploreVisitParamsSchema = z
  .object({
    source: z.literal("visit"),
    grain: z.literal("visit").default("visit"),
    measures: z.array(visitMeasure).max(5),
    statistics: z
      .array(exploreStatisticSchema(visitNumericField))
      .max(5)
      .optional(),
    dimensions: z
      .array(z.object({ id: columnId, field: visitDimensionField }).strict())
      .max(3)
      .default([]),
    ...EventExploreBaseParamsSchema.pick({
      interval: true,
      page: true,
      sort: true,
      comparison: true,
    }).shape,
  })
  .strict()
  .superRefine((query, ctx) => {
    validateExploreStatistics(query, ctx);
    const ids = [
      ...query.measures,
      ...query.dimensions,
      ...(query.statistics ?? []),
    ].map((field) => field.id);
    if (new Set(ids).size !== ids.length)
      ctx.addIssue({
        code: "custom",
        path: ["measures"],
        message: "Measure and dimension IDs must be unique.",
      });
    if (query.sort && !ids.includes(query.sort.id))
      ctx.addIssue({
        code: "custom",
        path: ["sort", "id"],
        message: "Sort must address a declared column.",
      });
    const hasTime = query.dimensions.some(
      ({ field }) => field.field === "visitedAt",
    );
    if (hasTime !== Boolean(query.interval))
      ctx.addIssue({
        code: "custom",
        path: ["interval"],
        message:
          "Interval is required exactly when a visitedAt dimension is requested.",
      });
    if (query.comparison && query.page?.cursor)
      ctx.addIssue({
        code: "custom",
        path: ["page", "cursor"],
        message: "Comparison is a bounded first-page query.",
      });
  });

export const ExploreParamsSchema = z.discriminatedUnion("source", [
  ExploreEventParamsSchema,
  ExploreVisitParamsSchema,
]);
export type ExploreParams = z.infer<typeof ExploreParamsSchema>;
/** This private scalar shape reuses the selected-event V2 raw path. The
 * untargeted V2 scalar can read hourly rollups, so it is not portable to the
 * current team raw provider. Do not turn this into a public schema variant. */
export function isTargetedEventCount(
  input: Extract<ExploreParams, { source: "event" }>,
): boolean {
  const [measure] = input.measures;
  return (
    input.grain === "event" &&
    Boolean(input.eventTargets?.length) &&
    input.measures.length === 1 &&
    measure?.operation === "count" &&
    measure.entity === "event" &&
    !input.dimensions.length &&
    !input.statistics?.length &&
    !input.statisticRollup &&
    !input.interval &&
    !input.sort
  );
}
/** Closed scoped series. No grouping by delivery, Visit, property or raw timestamp. */
export const SCOPED_EVENT_HOUR = {
  dimensions: [{ id: "hour", field: { kind: "event", field: "occurredAt" } }],
  interval: "hour",
  sort: { id: "hour", direction: "asc" },
} as const;

export function isTargetedEventHourly(
  input: Pick<
    EventExploreQuery,
    | "grain"
    | "measures"
    | "dimensions"
    | "statistics"
    | "statisticRollup"
    | "interval"
    | "sort"
  > & { readonly eventTargets?: readonly unknown[] },
): boolean {
  const dim = input.dimensions?.[0];
  const measure = input.measures[0];
  return (
    input.grain === "event" &&
    input.eventTargets?.length === 1 &&
    input.measures.length === 1 &&
    measure?.id === "events" &&
    measure.operation === "count" &&
    measure.entity === "event" &&
    input.dimensions?.length === 1 &&
    dim?.id === "hour" &&
    dim.field.kind === "event" &&
    dim.field.field === "occurredAt" &&
    input.interval === "hour" &&
    input.sort?.id === "hour" &&
    input.sort.direction === "asc" &&
    !input.statistics?.length &&
    !input.statisticRollup
  );
}
export type VisitExploreParams = z.infer<typeof ExploreVisitParamsSchema>;
export type VisitExploreMeasure = z.infer<typeof visitMeasure>;
export type VisitExploreField =
  z.infer<typeof visitDimensionField> | z.infer<typeof visitNumericField>;

export type ExploreEventQuery = EventExploreQuery & {
  readonly source: "event";
};
export type VisitExploreQuery = BaseQuery &
  Omit<
    EventExploreQuery,
    | keyof BaseQuery
    | "eventTargets"
    | "grain"
    | "dimensions"
    | "measures"
    | "statistics"
  > & {
    readonly source: "visit";
    readonly grain: "visit";
    readonly measures: readonly VisitExploreMeasure[];
    readonly statistics?: readonly ExploreStatistic<
      z.infer<typeof visitNumericField>
    >[];
    readonly dimensions?: readonly VisitExploreParams["dimensions"][number][];
  };
export type ExploreQuery = ExploreEventQuery | VisitExploreQuery;

export type ExploreField = EventFieldRef | VisitExploreField;
export interface ExploreColumn extends Omit<
  EventExploreColumn,
  "field" | "operation"
> {
  readonly field?: ExploreField;
  readonly operation?: EventExploreColumn["operation"] | "metric";
}
export interface ExploreResult extends Omit<EventExploreResult, "columns"> {
  readonly source: ExploreQuery["source"];
  readonly columns: readonly ExploreColumn[];
}
export type ExploreRow = EventExploreRow;

const exploreField = z.union([
  EventFieldRefSchema,
  visitDimensionField,
  visitNumericField,
]);
export const ExploreColumnSchema = z
  .object({
    id: z.string(),
    role: z.enum(["dimension", "measure"]),
    field: exploreField.optional(),
    operation: z
      .enum(["count", "count_distinct", "sum", "avg", "min", "max", "metric"])
      .optional(),
    statistic: scalarExploreStatisticSchema.optional(),
    valueType: z.enum(["string", "number", "boolean", "integer", "decimal"]),
    nullable: z.boolean(),
    unit: z.string().nullable(),
  })
  .strict();
export const ExploreRowSchema = z
  .object({
    key: z.string(),
    dimensions: z.record(
      z.string(),
      z.discriminatedUnion("kind", [
        z
          .object({
            kind: z.literal("value"),
            value: z.union([z.string(), z.number(), z.boolean()]),
          })
          .strict(),
        z.object({ kind: z.literal("null") }).strict(),
        z.object({ kind: z.literal("missing") }).strict(),
      ]),
    ),
    measures: z.record(z.string(), z.union([z.number(), z.string(), z.null()])),
    statistics: z.record(z.string(), exploreStatisticValueSchema).optional(),
  })
  .strict();
