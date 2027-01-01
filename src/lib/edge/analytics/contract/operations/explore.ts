import { z } from "zod";

import {
  eventTargetFromKey,
  type EventTargetInput,
} from "@/lib/edge/analytics/contract/event-identity";
import type { BaseQuery } from "@/lib/edge/analytics/contract/types";
import type { FilterScopePreference } from "@/lib/filter-contract/scope-preference";

import {
  CanvasEventExploreBaseParamsSchema,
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

/** count_present counts the rows that have a value. With sum it is the exact
 * state of an average, and over all rows it is the coverage of that average. */
const exploreReducer = z.enum(["sum", "avg", "min", "max", "count_present"]);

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
      operation: exploreReducer,
      field: visitNumericField,
    })
    .strict(),
]);

/** What a Session or Visitor inherits from its first Visit in the window. */
const ENTRY_CONTEXT_DIMENSIONS = [
  "site",
  "hostname",
  "referrerHost",
  "utmSource",
  "utmMedium",
  "utmCampaign",
  "country",
  "region",
  "city",
  "browser",
  "os",
  "deviceType",
] as const;
export const SESSION_EXPLORE_DIMENSIONS = [
  "startedAt",
  "entryPage",
  "exitPage",
  ...ENTRY_CONTEXT_DIMENSIONS,
] as const;
export const VISITOR_EXPLORE_DIMENSIONS = [
  "firstSeenAt",
  "lastSeenAt",
  ...ENTRY_CONTEXT_DIMENSIONS,
] as const;
export const SESSION_EXPLORE_NUMERIC_FIELDS = [
  "views",
  "events",
  "durationMs",
] as const;
export const VISITOR_EXPLORE_NUMERIC_FIELDS = [
  "sessions",
  "views",
  "events",
  "durationMs",
  "activeSpanMs",
] as const;
export const SESSION_EXPLORE_METRICS = [
  "sessions",
  "views",
  "bounces",
  "bounceRate",
  "viewsPerSession",
] as const;
export const VISITOR_EXPLORE_METRICS = [
  "visitors",
  "sessions",
  "views",
] as const;
/** Every kind of row Explore reads. */
export const EXPLORE_SOURCES = [
  "visit",
  "event",
  "session",
  "visitor",
] as const;
export type ExploreSource = (typeof EXPLORE_SOURCES)[number];
const ENTITY_TIME_FIELDS: ReadonlySet<string> = new Set([
  "startedAt",
  "firstSeenAt",
  "lastSeenAt",
]);
/** Session and Visitor times that an interval buckets. */
export function isEntityTimeField(field: string): boolean {
  return ENTITY_TIME_FIELDS.has(field);
}

const ENTITY_WINDOW =
  "Read from the Visits and Events inside the report window. Activity outside it is not known, so a first or last value is never a lifetime one.";
const sessionDimensionField = z
  .object({
    kind: z.literal("session"),
    field: z.enum(SESSION_EXPLORE_DIMENSIONS).describe(ENTITY_WINDOW),
  })
  .strict();
const sessionNumericField = z
  .object({
    kind: z.literal("session"),
    field: z.enum(SESSION_EXPLORE_NUMERIC_FIELDS),
  })
  .strict();
const visitorDimensionField = z
  .object({
    kind: z.literal("visitor"),
    field: z.enum(VISITOR_EXPLORE_DIMENSIONS).describe(ENTITY_WINDOW),
  })
  .strict();
const visitorNumericField = z
  .object({
    kind: z.literal("visitor"),
    field: z.enum(VISITOR_EXPLORE_NUMERIC_FIELDS),
  })
  .strict();
const sessionMeasure = z.discriminatedUnion("operation", [
  z
    .object({
      id: columnId,
      operation: z.literal("metric"),
      metric: z.enum(SESSION_EXPLORE_METRICS),
    })
    .strict(),
  z
    .object({
      id: columnId,
      operation: exploreReducer,
      field: sessionNumericField,
    })
    .strict(),
]);
const visitorMeasure = z.discriminatedUnion("operation", [
  z
    .object({
      id: columnId,
      operation: z.literal("metric"),
      metric: z
        .enum(VISITOR_EXPLORE_METRICS)
        .describe(
          "Visitors are counted per site. One person seen on two sites is two visitors.",
        ),
    })
    .strict(),
  z
    .object({
      id: columnId,
      operation: exploreReducer,
      field: visitorNumericField,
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

function checkEventExplore(
  input: { readonly eventTargets?: readonly EventTargetInput[] },
  context: z.RefinementCtx,
) {
  const query = Object.fromEntries(
    Object.entries(input).filter(
      ([key]) => key in CanvasEventExploreBaseParamsSchema.shape,
    ),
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
}
export const ExploreEventParamsSchema = EventExploreBaseParamsSchema.extend({
  source: z.literal("event"),
}).superRefine(checkEventExplore);
/** The same for a card, which may also reduce events per object. */
export const CanvasExploreEventParamsSchema =
  CanvasEventExploreBaseParamsSchema.extend({
    source: z.literal("event"),
  }).superRefine(checkEventExplore);
/** Rules shared by every Explore whose rows are Visits or built from them. */
function checkVisitExplore(
  query: {
    readonly measures: readonly { readonly id: string }[];
    readonly dimensions: readonly {
      readonly id: string;
      readonly field: { readonly field: string };
    }[];
    readonly statistics?: readonly { readonly id: string }[];
    readonly sort?: { readonly id: string };
    readonly interval?: string;
    readonly comparison?: unknown;
    readonly page?: { readonly cursor?: string | null };
  },
  ctx: z.RefinementCtx,
  isTime: (field: string) => boolean,
) {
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
  const times = query.dimensions.filter(({ field }) => isTime(field.field));
  if (times.length > 0 !== Boolean(query.interval))
    ctx.addIssue({
      code: "custom",
      path: ["interval"],
      message:
        "Interval is required exactly when a time dimension is requested.",
    });
  if (query.comparison && query.page?.cursor)
    ctx.addIssue({
      code: "custom",
      path: ["page", "cursor"],
      message: "Comparison is a bounded first-page query.",
    });
}
const visitExploreBase = EventExploreBaseParamsSchema.pick({
  interval: true,
  page: true,
  sort: true,
  comparison: true,
}).shape;
/** One row per Session, assembled before anything is grouped. */
export const ExploreSessionParamsSchema = z
  .object({
    source: z.literal("session"),
    grain: z.literal("session").default("session"),
    measures: z.array(sessionMeasure).max(5),
    statistics: z
      .array(exploreStatisticSchema(sessionNumericField))
      .max(5)
      .optional(),
    dimensions: z
      .array(z.object({ id: columnId, field: sessionDimensionField }).strict())
      .max(3)
      .default([]),
    ...visitExploreBase,
  })
  .strict()
  .superRefine((query, ctx) => {
    validateExploreStatistics(query, ctx);
    checkVisitExplore(query, ctx, isEntityTimeField);
  });
/** One row per site-local Visitor, assembled before anything is grouped. */
export const ExploreVisitorParamsSchema = z
  .object({
    source: z.literal("visitor"),
    grain: z.literal("visitor").default("visitor"),
    measures: z.array(visitorMeasure).max(5),
    statistics: z
      .array(exploreStatisticSchema(visitorNumericField))
      .max(5)
      .optional(),
    dimensions: z
      .array(z.object({ id: columnId, field: visitorDimensionField }).strict())
      .max(3)
      .default([]),
    ...visitExploreBase,
  })
  .strict()
  .superRefine((query, ctx) => {
    validateExploreStatistics(query, ctx);
    checkVisitExplore(query, ctx, isEntityTimeField);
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
    ...visitExploreBase,
  })
  .strict()
  .superRefine((query, ctx) => {
    validateExploreStatistics(query, ctx);
    checkVisitExplore(query, ctx, (field) => field === "visitedAt");
  });

export const ExploreParamsSchema = z.discriminatedUnion("source", [
  ExploreEventParamsSchema,
  ExploreVisitParamsSchema,
  ExploreSessionParamsSchema,
  ExploreVisitorParamsSchema,
]);
export type ExploreParams =
  | z.infer<typeof ExploreParamsSchema>
  | z.infer<typeof CanvasExploreEventParamsSchema>;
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
    | "perObject"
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
    !input.statisticRollup &&
    !input.perObject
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
    /** Trusted Canvas reads can consume all bounded groups in one result. */
    readonly canvasGroups?: boolean;
    readonly pageSeriesLimit?: number;
    readonly grain: "visit";
    readonly measures: readonly VisitExploreMeasure[];
    readonly statistics?: readonly ExploreStatistic<
      z.infer<typeof visitNumericField>
    >[];
    readonly dimensions?: readonly VisitExploreParams["dimensions"][number][];
  };
type SessionExploreParams = z.infer<typeof ExploreSessionParamsSchema>;
type VisitorExploreParams = z.infer<typeof ExploreVisitorParamsSchema>;
type EntityExploreQueryOf<
  P extends SessionExploreParams | VisitorExploreParams,
  F,
> = Omit<
  VisitExploreQuery,
  "source" | "grain" | "measures" | "statistics" | "dimensions" | "factBrush"
> & {
  readonly source: P["source"];
  readonly grain: P["grain"];
  readonly measures: readonly P["measures"][number][];
  readonly statistics?: readonly ExploreStatistic<F>[];
  readonly dimensions?: readonly P["dimensions"][number][];
};
export type SessionExploreQuery = EntityExploreQueryOf<
  SessionExploreParams,
  z.infer<typeof sessionNumericField>
>;
export type VisitorExploreQuery = EntityExploreQueryOf<
  VisitorExploreParams,
  z.infer<typeof visitorNumericField>
>;
/** Rows are whole Sessions or Visitors rather than single observations. */
export type EntityExploreQuery = SessionExploreQuery | VisitorExploreQuery;
export type ExploreQuery =
  ExploreEventQuery | VisitExploreQuery | EntityExploreQuery;
export function isEntityExplore<T extends { readonly source: string }>(
  query: T,
): query is Extract<T, { readonly source: "session" | "visitor" }> {
  return query.source === "session" || query.source === "visitor";
}
/** A filter on single observations would leave partial Sessions or Visitors.
 * It must select whole entities at least as wide as one row. */
export function entityExploreScope(
  source: EntityExploreQuery["source"],
  preference: FilterScopePreference,
): FilterScopePreference | null {
  if (preference === "auto") return source;
  if (preference === "visitor" || preference === source) return preference;
  return null;
}

export type ExploreField =
  | EventFieldRef
  | VisitExploreField
  | z.infer<typeof sessionDimensionField>
  | z.infer<typeof sessionNumericField>
  | z.infer<typeof visitorDimensionField>
  | z.infer<typeof visitorNumericField>;
export interface ExploreColumn extends Omit<
  EventExploreColumn,
  "field" | "operation"
> {
  readonly field?: ExploreField;
  readonly operation?: EventExploreColumn["operation"] | "metric";
}
export interface ExploreResult extends Omit<EventExploreResult, "columns"> {
  /** Private Canvas ranking over the full window, with no continuation. */
  readonly canvasPageSeries?: boolean;
  readonly canvasRankTruncated?: {
    readonly current: boolean;
    readonly reference: boolean;
  };
  readonly source: ExploreQuery["source"];
  readonly columns: readonly ExploreColumn[];
}
export type ExploreRow = EventExploreRow;

const exploreField = z.union([
  EventFieldRefSchema,
  visitDimensionField,
  visitNumericField,
  sessionDimensionField,
  sessionNumericField,
  visitorDimensionField,
  visitorNumericField,
]);
export const ExploreColumnSchema = z
  .object({
    id: z.string(),
    role: z.enum(["dimension", "measure"]),
    field: exploreField.optional(),
    operation: z
      .enum([
        "count",
        "count_distinct",
        "count_present",
        "sum",
        "avg",
        "min",
        "max",
        "metric",
      ])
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
