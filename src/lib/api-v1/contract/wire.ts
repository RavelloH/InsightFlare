import { z } from "zod";

import { TRAFFIC_CHANNEL_IDS } from "@/lib/analytics/traffic-channel-rules";
import { TypedBatchItemSchema } from "@/lib/api-v1/contract/dto/batch";
import {
  SCOPED_EXPLORE_SUBJECT_TYPES,
  ScopedEventHourlyCapabilitySchema,
  ScopedEventSiteRankingCapabilitySchema,
  ScopedExploreCapabilitySchema,
  ScopedExploreScalarCapabilitySchema,
  ScopedObservedSessionHistogramCapabilitySchema,
  ScopedObservedVisitorHistogramCapabilitySchema,
  ScopedPageEventConversionCapabilitySchema,
  ScopedVisitHourlyCapabilitySchema,
  ScopedVisitSiteRankingCapabilitySchema,
} from "@/lib/api-v1/contract/dto/explore";
import {
  SavedFilterDefinitionSchema,
  SavedFilterPageSchema,
} from "@/lib/api-v1/contract/resources";
import {
  EXPLORE_SOURCES,
  ExploreColumnSchema,
  ExploreRowSchema,
  SCOPED_SITE_RANKING_MAX_SITES,
  SCOPED_VISIT_HOURLY_MAX_BUCKETS,
} from "@/lib/edge/analytics/contract/operations/explore";
import { REVENUE_DIMENSIONS } from "@/lib/revenue/report";
import {
  ActiveVisitorsSchema,
  RealtimeEventSchema,
  RealtimeSnapshotDataSchema,
  RealtimeVisitSchema,
} from "@/schemas/realtime";
export const ApiV1ResponseMetaSchema = z
  .object({
    requestId: z.string().min(1),
    generatedAt: z.string().datetime({ offset: true }).optional(),
  })
  .strict();
export const FilterScopeMetadataSchema = z
  .object({
    requested: z.enum(["auto", "event", "session", "visitor"]),
    resolved: z.enum(["event", "session", "visitor"]),
  })
  .strict();
export const ApiV1AnalyticsResponseMetaSchema = ApiV1ResponseMetaSchema.extend({
  generatedAt: z.string().datetime({ offset: true }),
  timeRange: z
    .object({
      from: z.string().datetime({ offset: true }),
      to: z.string().datetime({ offset: true }),
      timeZone: z.string().min(1),
    })
    .strict(),
  source: z.enum(["raw", "rollup", "realtime", "mixed", "mock"]),
  accuracy: z.enum(["exact", "approximate"]),
  filterScope: FilterScopeMetadataSchema.optional(),
});
export const ApiV1ErrorSchema = z
  .object({
    code: z.string().min(1),
    message: z.string(),
    retryable: z.boolean().optional(),
    issues: z
      .array(
        z
          .object({
            path: z.string(),
            code: z.string(),
            message: z.string(),
          })
          .strict(),
      )
      .optional(),
    details: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();
export const ApiV1ErrorEnvelopeSchema = z
  .object({
    error: ApiV1ErrorSchema,
    meta: ApiV1ResponseMetaSchema,
  })
  .strict();
export function apiV1SuccessEnvelopeSchema<
  Data extends z.ZodType,
  Meta extends z.ZodType = typeof ApiV1ResponseMetaSchema,
>(data: Data, meta?: Meta) {
  return z
    .object({
      data,
      meta: (meta ?? ApiV1ResponseMetaSchema) as Meta,
    })
    .strict();
}
const scopedExploreSubject = {
  subjectType: z.enum(SCOPED_EXPLORE_SUBJECT_TYPES),
};
const scopedPossibleHourBuckets = z
  .number()
  .int()
  .min(1)
  .max(SCOPED_VISIT_HOURLY_MAX_BUCKETS)
  .describe(
    "All possible complete reporting-hour buckets in the requested window, including omitted intervals.",
  );
const scopedRankRowSchema = z.strictObject({ siteId: z.string().min(1) });
const scopedExploreWindow = {
  ...scopedExploreSubject,
  capability: ScopedExploreCapabilitySchema,
  eventKey: z
    .string()
    .optional()
    .describe("Exact requested key for scoped Event queries only."),
  timeRange: ApiV1AnalyticsResponseMetaSchema.shape.timeRange,
};
const scopedHistogramObservationScope = {
  observationScope: z
    .literal("matching-report-pages")
    .optional()
    .describe(
      "Present only for a histogram qualified by pageObservations. Counts describe the matching raw Pages, not complete entities. The path value is not returned.",
    ),
};
const scopedSessionHistogram = {
  ...scopedExploreSubject,
  ...scopedHistogramObservationScope,
  mode: z.literal("execute"),
  timeRange: scopedExploreWindow.timeRange,
  capability: ScopedObservedSessionHistogramCapabilitySchema,
};
const scopedVisitorHistogram = {
  ...scopedSessionHistogram,
  capability: ScopedObservedVisitorHistogramCapabilitySchema,
};
const scopedPageEventConversionWindow = {
  ...scopedExploreSubject,
  mode: z.literal("execute"),
  timeRange: scopedExploreWindow.timeRange,
  capability: ScopedPageEventConversionCapabilitySchema,
  eventKey: z.string(),
  countsPrecision: z
    .literal("exact")
    .describe("E, D and N are exact safe-integer counts."),
};
const observedEntityBandCount = z.number().int().nonnegative();
export const ScopedExploreResponseSchema = apiV1SuccessEnvelopeSchema(
  z.union([
    z.strictObject({
      ...scopedExploreSubject,
      mode: z.literal("discover"),
      capabilities: z.array(ScopedExploreCapabilitySchema),
    }),
    z.strictObject({
      ...scopedExploreWindow,
      ...scopedHistogramObservationScope,
      mode: z.literal("validate"),
      possibleBuckets: scopedPossibleHourBuckets.optional(),
      valid: z.literal(true),
    }),
    z.strictObject({
      ...scopedExploreWindow,
      ...scopedHistogramObservationScope,
      mode: z.literal("explain"),
      possibleBuckets: scopedPossibleHourBuckets.optional(),
      plannedFactStatements: z.number().int().nonnegative(),
      checksFactVolumeAtExecution: z.literal(true),
    }),
    z.strictObject({
      ...scopedExploreWindow,
      mode: z.literal("execute"),
      capability: ScopedExploreScalarCapabilitySchema,
      value: z.number().int().nonnegative().nullable(),
    }),
    z.strictObject({
      ...scopedExploreSubject,
      timeRange: scopedExploreWindow.timeRange,
      mode: z.literal("execute"),
      capability: ScopedVisitSiteRankingCapabilitySchema,
      rows: z
        .array(
          scopedRankRowSchema.extend({ views: z.number().int().positive() }),
        )
        .max(SCOPED_SITE_RANKING_MAX_SITES)
        .describe(
          "Complete ranked set of sites with observed views. Missing sites are not zero-filled; no page or cursor.",
        ),
    }),
    z.strictObject({
      ...scopedExploreSubject,
      timeRange: scopedExploreWindow.timeRange,
      mode: z.literal("execute"),
      capability: ScopedVisitHourlyCapabilitySchema,
      possibleBuckets: scopedPossibleHourBuckets,
      rows: z
        .array(
          z.strictObject({
            bucketStart: z.string().datetime(),
            bucketEndExclusive: z.string().datetime(),
            utcOffsetSeconds: z.number().int(),
            views: z.number().int().positive(),
          }),
        )
        .max(SCOPED_VISIT_HOURLY_MAX_BUCKETS)
        .nullable()
        .describe(
          "Positive observed raw counts ordered by UTC. Missing buckets are not zero-filled. Null means the verified team has no authorized sites.",
        ),
    }),
    z.strictObject({
      ...scopedPageEventConversionWindow,
      status: z.literal("empty-subject"),
      eventCount: z.literal(0),
      observedPageVisitors: z.literal(0),
      convertedPageVisitors: z.literal(0),
      ratePrecision: z.literal("not-applicable"),
      conversionRate: z.null(),
    }),
    z.strictObject({
      ...scopedPageEventConversionWindow,
      status: z.literal("observed"),
      eventCount: observedEntityBandCount.describe(
        "Selected raw Event occurrences, including repeats and events without a usable visitor.",
      ),
      observedPageVisitors: observedEntityBandCount.describe(
        "Distinct (site, Visitor) pairs observed on raw Pages inside this report.",
      ),
      convertedPageVisitors: observedEntityBandCount.describe(
        "Observed Page visitor pairs also identified on at least one selected Event inside the same report. No ordering or causation is implied.",
      ),
      ratePrecision: z
        .enum(["exact", "binary64", "not-applicable"])
        .describe(
          "Binary64 indicates a rounded finite IEEE-754 quotient, not an estimated visitor count. Not-applicable only when D=0.",
        ),
      conversionRate: z
        .number()
        .finite()
        .min(0)
        .max(1)
        .nullable()
        .describe(
          "Intersection divided by observed Page visitors. Null when the denominator is zero, measured zero when the denominator is positive but the intersection is empty.",
        ),
    }),
    z.strictObject({
      ...scopedExploreSubject,
      timeRange: scopedExploreWindow.timeRange,
      mode: z.literal("execute"),
      capability: ScopedEventHourlyCapabilitySchema,
      eventKey: z.string(),
      possibleBuckets: scopedPossibleHourBuckets,
      rows: z
        .array(
          z.strictObject({
            bucketStart: z.string().datetime(),
            bucketEndExclusive: z.string().datetime(),
            utcOffsetSeconds: z.number().int(),
            events: z.number().int().positive(),
          }),
        )
        .max(SCOPED_VISIT_HOURLY_MAX_BUCKETS)
        .nullable()
        .describe(
          "Positive observed raw counts ordered by UTC. Missing buckets are not zero-filled. Null means the verified team has no authorized sites.",
        ),
    }),
    z.strictObject({
      ...scopedSessionHistogram,
      status: z.literal("empty"),
      reason: z.enum(["empty_subject", "no_observed_sessions"]),
      observedSessionCount: z.literal(0),
      buckets: z.null(),
    }),
    z.strictObject({
      ...scopedSessionHistogram,
      status: z.literal("observed"),
      observedSessionCount: z.number().int().positive(),
      buckets: z.strictObject({
        one: observedEntityBandCount,
        two: observedEntityBandCount,
        threeToFive: observedEntityBandCount,
        sixPlus: observedEntityBandCount,
      }),
    }),
    z.strictObject({
      ...scopedVisitorHistogram,
      status: z.literal("empty"),
      reason: z.enum(["empty_subject", "no_observed_visitors"]),
      observedVisitorCount: z.literal(0),
      buckets: z.null(),
    }),
    z.strictObject({
      ...scopedVisitorHistogram,
      status: z.literal("observed"),
      observedVisitorCount: z.number().int().positive(),
      buckets: z.strictObject({
        zero: observedEntityBandCount,
        one: observedEntityBandCount,
        two: observedEntityBandCount,
        threePlus: observedEntityBandCount,
      }),
    }),
    z.strictObject({
      ...scopedExploreSubject,
      timeRange: scopedExploreWindow.timeRange,
      mode: z.literal("execute"),
      capability: ScopedEventSiteRankingCapabilitySchema,
      eventKey: z.string(),
      rows: z
        .array(
          scopedRankRowSchema.extend({ events: z.number().int().positive() }),
        )
        .max(SCOPED_SITE_RANKING_MAX_SITES)
        .describe(
          "Complete ranking of sites with observations of the requested event. No zero fill, names, page or cursor.",
        ),
    }),
  ]),
);
export type ScopedExploreResponse = z.output<
  typeof ScopedExploreResponseSchema
>["data"];

/** Cursor pagination metadata shared by all newly paginated collections. */
export const AnalyticsPaginationSchema = z
  .object({
    limit: z.number().int().positive(),
    returned: z.number().int().nonnegative(),
    hasMore: z.boolean(),
    nextCursor: z.string().nullable(),
  })
  .strict();
export type AnalyticsPagination = z.infer<typeof AnalyticsPaginationSchema>;
const ExploreResultSchema = z.strictObject({
  source: z.enum(EXPLORE_SOURCES),
  columns: z.array(ExploreColumnSchema),
  rows: z.array(ExploreRowSchema),
  pagination: AnalyticsPaginationSchema,
  comparison: z
    .strictObject({
      referenceTime: z.strictObject({
        range: z.strictObject({
          startMs: z.number().int(),
          endExclusiveMs: z.number().int(),
        }),
        reportingTimeZone: z.string(),
        capturedAtMs: z.number().int(),
      }),
      rows: z.array(ExploreRowSchema),
    })
    .optional(),
});
export const AnalyticsExploreResponseSchema = apiV1SuccessEnvelopeSchema(
  ExploreResultSchema,
  ApiV1AnalyticsResponseMetaSchema,
);
export const TypedBatchItemResponseSchema = z
  .object({
    id: z.string().min(1),
    status: z.number().int().min(100).max(599),
    body: z.unknown(),
  })
  .strict();
export const TypedBatchDataSchema = z
  .object({ responses: z.array(TypedBatchItemResponseSchema) })
  .strict();
export type TypedBatchData = z.infer<typeof TypedBatchDataSchema>;
export const TypedBatchResponseSchema = apiV1SuccessEnvelopeSchema(
  TypedBatchDataSchema,
  ApiV1ResponseMetaSchema.extend({ partialFailure: z.boolean() }),
);
export { TypedBatchItemSchema };
const AnalyticsTrafficTotalsSchema = z
  .object({
    views: z.number(),
    sessions: z.number(),
    visitors: z.number(),
    bounces: z.number(),
    totalDurationMs: z.number(),
    avgDurationMs: z.number(),
    bounceRate: z.number(),
    approximateVisitors: z.boolean(),
  })
  .strict();
export const AnalyticsOverviewDataSchema = AnalyticsTrafficTotalsSchema.extend({
  /** These two only when `metrics` lists them. */
  viewsPerSession: z.number().nonnegative().optional(),
  events: z.number().int().nonnegative().optional(),
}).strict();
export type AnalyticsOverviewData = z.infer<typeof AnalyticsOverviewDataSchema>;
export const AnalyticsOverviewResponseSchema = apiV1SuccessEnvelopeSchema(
  AnalyticsOverviewDataSchema,
  ApiV1AnalyticsResponseMetaSchema,
);
export const TeamAnalyticsOverviewResponseSchema =
  AnalyticsOverviewResponseSchema;
const AnalyticsOverviewDeltaSchema = z
  .object({
    views: z.number().nullable(),
    sessions: z.number().nullable(),
    visitors: z.number().nullable(),
    bounces: z.number().nullable(),
    totalDurationMs: z.number().nullable(),
    durationViews: z.number().nullable(),
  })
  .strict();
export const AnalyticsComparisonOverviewDataSchema = z
  .object({
    a: AnalyticsTrafficTotalsSchema,
    b: AnalyticsTrafficTotalsSchema,
    delta: AnalyticsOverviewDeltaSchema,
  })
  .strict();
export const ApiV1ComparisonAnalyticsResponseMetaSchema =
  ApiV1ResponseMetaSchema.extend({
    generatedAt: z.string().datetime({ offset: true }),
    aTimeRange: ApiV1AnalyticsResponseMetaSchema.shape.timeRange,
    bTimeRange: ApiV1AnalyticsResponseMetaSchema.shape.timeRange,
    source: z.enum(["raw", "rollup", "realtime", "mixed", "mock"]),
    accuracy: z.enum(["exact", "approximate"]),
    filterScope: FilterScopeMetadataSchema.optional(),
  });
export const AnalyticsComparisonOverviewResponseSchema =
  apiV1SuccessEnvelopeSchema(
    AnalyticsComparisonOverviewDataSchema,
    ApiV1ComparisonAnalyticsResponseMetaSchema,
  );
export type AnalyticsComparisonOverviewData = z.infer<
  typeof AnalyticsComparisonOverviewDataSchema
>;
export const AnalyticsTimeseriesPointSchema = z
  .object({
    timestamp: z.string().datetime({ offset: true }),
    views: z.number(),
    sessions: z.number(),
    visitors: z.number(),
    bounces: z.number(),
    totalDurationMs: z.number(),
    avgDurationMs: z.number(),
    bounceRate: z.number(),
  })
  .strict();
export const AnalyticsTimeseriesDataSchema = z
  .object({
    interval: z.enum(["minute", "hour", "day", "week", "month"]),
    points: z.array(AnalyticsTimeseriesPointSchema),
  })
  .strict();
export type AnalyticsTimeseriesData = z.infer<
  typeof AnalyticsTimeseriesDataSchema
>;
export const AnalyticsTimeseriesResponseSchema = apiV1SuccessEnvelopeSchema(
  AnalyticsTimeseriesDataSchema,
  ApiV1AnalyticsResponseMetaSchema,
);
const AnalyticsComparisonTimeseriesDeltaPointSchema = z
  .object({
    ordinal: z.number().int().nonnegative(),
    aTimestamp: z.string().datetime({ offset: true }),
    bTimestamp: z.string().datetime({ offset: true }),
    views: z.number().nullable(),
    sessions: z.number().nullable(),
    visitors: z.number().nullable(),
    bounces: z.number().nullable(),
    totalDurationMs: z.number().nullable(),
    durationViews: z.number().nullable(),
  })
  .strict();
export const AnalyticsComparisonTimeseriesDataSchema = z
  .object({
    interval: AnalyticsTimeseriesDataSchema.shape.interval,
    a: AnalyticsTimeseriesDataSchema,
    b: AnalyticsTimeseriesDataSchema,
    delta: z
      .object({
        points: z.array(AnalyticsComparisonTimeseriesDeltaPointSchema),
      })
      .strict(),
  })
  .strict();
export const AnalyticsComparisonTimeseriesResponseSchema =
  apiV1SuccessEnvelopeSchema(
    AnalyticsComparisonTimeseriesDataSchema,
    ApiV1ComparisonAnalyticsResponseMetaSchema,
  );
export type AnalyticsComparisonTimeseriesData = z.infer<
  typeof AnalyticsComparisonTimeseriesDataSchema
>;
export const TeamAnalyticsSiteSchema = z
  .object({
    siteId: z.string().min(1),
    name: z.string(),
    domain: z.string(),
    publicEnabled: z.boolean(),
    publicSlug: z.string().nullable(),
    createdAt: z.number().int(),
    updatedAt: z.number().int(),
    metrics: AnalyticsTrafficTotalsSchema,
    trend: z.array(AnalyticsTimeseriesPointSchema).optional(),
    lastEventAt: z.string().datetime({ offset: true }).nullable(),
  })
  .strict();
export type TeamAnalyticsSite = z.infer<typeof TeamAnalyticsSiteSchema>;
export const TeamAnalyticsSitesDataSchema = z
  .object({
    items: z.array(TeamAnalyticsSiteSchema),
    pagination: AnalyticsPaginationSchema,
  })
  .strict();
export type TeamAnalyticsSitesData = z.infer<
  typeof TeamAnalyticsSitesDataSchema
>;
export const TeamAnalyticsSitesResponseSchema = apiV1SuccessEnvelopeSchema(
  TeamAnalyticsSitesDataSchema,
  ApiV1AnalyticsResponseMetaSchema,
);
export const AnalyticsBreakdownItemSchema = z
  .object({
    key: z.string(),
    label: z.string(),
    views: z.number(),
    sessions: z.number(),
    visitors: z.number(),
  })
  .strict();
export const AnalyticsBreakdownDataSchema = z
  .object({
    dimension: z.string().min(1),
    items: z.array(AnalyticsBreakdownItemSchema),
    pagination: AnalyticsPaginationSchema.optional(),
  })
  .strict();
export type AnalyticsBreakdownData = z.infer<
  typeof AnalyticsBreakdownDataSchema
>;
export const AnalyticsBreakdownResponseSchema = apiV1SuccessEnvelopeSchema(
  AnalyticsBreakdownDataSchema,
  ApiV1AnalyticsResponseMetaSchema,
);
const AnalyticsComparisonBreakdownMetricSchema = z
  .object({
    absolute: z.number(),
    relative: z.number().nullable(),
  })
  .strict();
export const AnalyticsComparisonBreakdownDataSchema = z
  .object({
    dimension: z.string().min(1),
    items: z.array(
      z
        .object({
          key: z.string(),
          label: z.string(),
          a: AnalyticsBreakdownItemSchema,
          b: AnalyticsBreakdownItemSchema,
          delta: z
            .object({
              views: AnalyticsComparisonBreakdownMetricSchema,
              sessions: AnalyticsComparisonBreakdownMetricSchema,
              visitors: AnalyticsComparisonBreakdownMetricSchema,
            })
            .strict(),
        })
        .strict(),
    ),
  })
  .strict();
export const AnalyticsComparisonBreakdownResponseSchema =
  apiV1SuccessEnvelopeSchema(
    AnalyticsComparisonBreakdownDataSchema,
    ApiV1ComparisonAnalyticsResponseMetaSchema,
  );
export type AnalyticsComparisonBreakdownData = z.infer<
  typeof AnalyticsComparisonBreakdownDataSchema
>;
const ComparisonMetricValuesV2Schema = z
  .object({
    views: z.number().nullable().optional(),
    sessions: z.number().nullable().optional(),
    visitors: z.number().nullable().optional(),
    bounces: z.number().nullable().optional(),
    totalDurationMs: z.number().nullable().optional(),
    durationViews: z.number().nullable().optional(),
    bounceRate: z.number().nullable().optional(),
    avgDurationMs: z.number().nullable().optional(),
    viewsPerSession: z.number().nullable().optional(),
    events: z.number().nullable().optional(),
  })
  .strict();
const ComparisonMetricChangeV2Schema = z
  .object({ absolute: z.number().nullable(), relative: z.number().nullable() })
  .strict();
const ComparisonChangesV2Schema = z
  .object({
    views: ComparisonMetricChangeV2Schema.optional(),
    sessions: ComparisonMetricChangeV2Schema.optional(),
    visitors: ComparisonMetricChangeV2Schema.optional(),
    bounces: ComparisonMetricChangeV2Schema.optional(),
    totalDurationMs: ComparisonMetricChangeV2Schema.optional(),
    durationViews: ComparisonMetricChangeV2Schema.optional(),
    bounceRate: ComparisonMetricChangeV2Schema.optional(),
    avgDurationMs: ComparisonMetricChangeV2Schema.optional(),
    viewsPerSession: ComparisonMetricChangeV2Schema.optional(),
    events: ComparisonMetricChangeV2Schema.optional(),
  })
  .strict();
const ComparisonTrendSideV2Schema = z
  .object({
    from: z.string().datetime({ offset: true }),
    to: z.string().datetime({ offset: true }),
    metrics: ComparisonMetricValuesV2Schema,
  })
  .strict();
const ComparisonTrendV2Schema = z
  .object({
    interval: z.enum(["minute", "hour", "day", "week", "month"]),
    alignment: z.literal("period_index"),
    points: z.array(
      z
        .object({
          index: z.number().int().nonnegative(),
          current: ComparisonTrendSideV2Schema,
          reference: ComparisonTrendSideV2Schema,
          change: ComparisonChangesV2Schema,
        })
        .strict(),
    ),
  })
  .strict();
export const AnalyticsComparisonDataSchema = z
  .object({
    current: z.object({ metrics: ComparisonMetricValuesV2Schema }).strict(),
    reference: z.object({ metrics: ComparisonMetricValuesV2Schema }).strict(),
    change: ComparisonChangesV2Schema,
    trend: ComparisonTrendV2Schema.optional(),
  })
  .strict();
const ComparisonSideMetaV2Schema = z
  .object({
    range: ApiV1AnalyticsResponseMetaSchema.shape.timeRange,
    source: z.enum(["raw", "rollup", "realtime", "mixed", "mock"]),
    accuracy: z.enum(["exact", "approximate"]),
  })
  .strict();
export const ApiV1ComparisonResponseMetaSchema = ApiV1ResponseMetaSchema.extend(
  {
    generatedAt: z.string().datetime({ offset: true }),
    current: ComparisonSideMetaV2Schema,
    reference: ComparisonSideMetaV2Schema,
  },
);
export const AnalyticsComparisonResponseSchema = apiV1SuccessEnvelopeSchema(
  AnalyticsComparisonDataSchema,
  ApiV1ComparisonResponseMetaSchema,
);
export type AnalyticsComparisonData = z.infer<
  typeof AnalyticsComparisonDataSchema
>;
const ComparisonBreakdownItemV2Schema = z
  .object({
    key: z.string(),
    label: z.string(),
    current: ComparisonMetricValuesV2Schema,
    reference: ComparisonMetricValuesV2Schema,
    change: ComparisonChangesV2Schema,
  })
  .strict();
export const AnalyticsComparisonBreakdownDataV2Schema = z
  .object({
    dimension: z.string().min(1),
    items: z.array(ComparisonBreakdownItemV2Schema),
    pagination: AnalyticsPaginationSchema.optional(),
    coverage: z
      .object({
        complete: z.boolean(),
        strategy: z.literal("full_comparison_aggregate"),
      })
      .strict(),
  })
  .strict();
export const AnalyticsComparisonBreakdownV2ResponseSchema =
  apiV1SuccessEnvelopeSchema(
    AnalyticsComparisonBreakdownDataV2Schema,
    ApiV1ComparisonResponseMetaSchema,
  );
export type AnalyticsComparisonBreakdownDataV2 = z.infer<
  typeof AnalyticsComparisonBreakdownDataV2Schema
>;
export const AnalyticsCrossBreakdownRowSchema =
  AnalyticsBreakdownItemSchema.extend({
    cells: z.array(AnalyticsBreakdownItemSchema),
  }).strict();
export const AnalyticsCrossBreakdownDataSchema = z
  .object({
    columns: z.array(AnalyticsBreakdownItemSchema),
    rows: z.array(AnalyticsCrossBreakdownRowSchema),
    totalVisitors: z.number(),
  })
  .strict();
export type AnalyticsCrossBreakdownData = z.infer<
  typeof AnalyticsCrossBreakdownDataSchema
>;
export const AnalyticsCrossBreakdownResponseSchema = apiV1SuccessEnvelopeSchema(
  AnalyticsCrossBreakdownDataSchema,
  ApiV1AnalyticsResponseMetaSchema,
);
export const AnalyticsPageItemSchema = z
  .object({
    pathname: z.string(),
    query: z.string(),
    hash: z.string(),
    views: z.number(),
    sessions: z.number(),
  })
  .strict();
export const AnalyticsPagesDataSchema = z
  .object({
    items: z.array(AnalyticsPageItemSchema),
    pagination: AnalyticsPaginationSchema,
  })
  .strict();
export type AnalyticsPagesData = z.infer<typeof AnalyticsPagesDataSchema>;
export const AnalyticsPagesResponseSchema = apiV1SuccessEnvelopeSchema(
  AnalyticsPagesDataSchema,
  ApiV1AnalyticsResponseMetaSchema,
);
export const AnalyticsReferrerItemSchema = z
  .object({
    referrer: z.string(),
    views: z.number(),
    sessions: z.number(),
    visitors: z.number(),
  })
  .strict();
export const AnalyticsReferrersDataSchema = z
  .object({
    items: z.array(AnalyticsReferrerItemSchema),
    pagination: AnalyticsPaginationSchema,
  })
  .strict();
export type AnalyticsReferrersData = z.infer<
  typeof AnalyticsReferrersDataSchema
>;
export const AnalyticsReferrersResponseSchema = apiV1SuccessEnvelopeSchema(
  AnalyticsReferrersDataSchema,
  ApiV1AnalyticsResponseMetaSchema,
);
export const AnalyticsChannelItemSchema = z
  .object({
    channel: z.enum(TRAFFIC_CHANNEL_IDS),
    views: z.number(),
    sessions: z.number(),
    visitors: z.number(),
  })
  .strict();
export const AnalyticsChannelsDataSchema = z
  .object({ items: z.array(AnalyticsChannelItemSchema) })
  .strict();
export type AnalyticsChannelsData = z.infer<typeof AnalyticsChannelsDataSchema>;
export const AnalyticsChannelsResponseSchema = apiV1SuccessEnvelopeSchema(
  AnalyticsChannelsDataSchema,
  ApiV1AnalyticsResponseMetaSchema,
);
export const AnalyticsFilterValueSchema = z
  .object({
    value: z.string(),
    label: z.string(),
    occurrences: z.number(),
  })
  .strict();
export const AnalyticsFilterValuesDataSchema = z
  .object({
    field: z.string().min(1),
    items: z.array(AnalyticsFilterValueSchema),
    pagination: AnalyticsPaginationSchema,
  })
  .strict();
export type AnalyticsFilterValuesData = z.infer<
  typeof AnalyticsFilterValuesDataSchema
>;
export const AnalyticsFilterValuesResponseSchema = apiV1SuccessEnvelopeSchema(
  AnalyticsFilterValuesDataSchema,
  ApiV1AnalyticsResponseMetaSchema,
);
export const AnalyticsRetentionCohortPeriodSchema = z
  .object({
    index: z.number().int().nonnegative(),
    visitors: z.number(),
    rate: z.number(),
  })
  .strict();
export const AnalyticsRetentionCohortSchema = z
  .object({
    start: z.string().datetime({ offset: true }),
    size: z.number(),
    periods: z.array(AnalyticsRetentionCohortPeriodSchema),
  })
  .strict();
export const AnalyticsRetentionCohortsDataSchema = z
  .object({
    granularity: z.enum(["minute", "hour", "day", "week", "month"]),
    cohorts: z.array(AnalyticsRetentionCohortSchema),
  })
  .strict();
export type AnalyticsRetentionCohortsData = z.infer<
  typeof AnalyticsRetentionCohortsDataSchema
>;
export const AnalyticsRetentionCohortsResponseSchema =
  apiV1SuccessEnvelopeSchema(
    AnalyticsRetentionCohortsDataSchema,
    ApiV1AnalyticsResponseMetaSchema,
  );
const AnalyticsFunnelStepSchema = z
  .object({
    id: z.string().min(1).max(128),
    name: z.string().max(120).optional(),
    filterDsl: z.string().min(1),
  })
  .strict();
const AnalyticsFunnelDefinitionSchema = z
  .object({
    id: z.string().min(1).max(512),
    siteId: z.string().min(1).max(512),
    name: z.string(),
    filterDslVersion: z.literal(1),
    progressionScope: z.enum(["session", "visitor"]),
    conversionWindowMs: z.number().finite().nullable(),
    steps: z.array(AnalyticsFunnelStepSchema),
    semanticFingerprint: z.string().min(1),
    createdAt: z.number().int(),
    updatedAt: z.number().int(),
  })
  .strict();
const AnalyticsFunnelAnalysisStepSchema = z
  .object({
    stepId: z.string().min(1).max(128),
    index: z.number().int(),
    sessions: z.number().int(),
    visitors: z.number().int(),
    progression: z
      .object({
        count: z.number().int(),
        conversionRate: z.number(),
        stepConversionRate: z.number(),
        dropOffCount: z.number().int(),
        dropOffRate: z.number(),
      })
      .strict(),
  })
  .strict();
const AnalyticsFunnelAnalysisSummarySchema = z
  .object({
    totalProgressions: z.number().int(),
    convertedProgressions: z.number().int(),
    overallConversionRate: z.number(),
    largestDropOffStepIndex: z.number().int().nullable(),
  })
  .strict();
export const AnalyticsFunnelAnalysisDataSchema = z
  .object({
    funnel: AnalyticsFunnelDefinitionSchema,
    analysis: z
      .object({
        progressionScope: z.enum(["session", "visitor"]),
        steps: z.array(AnalyticsFunnelAnalysisStepSchema),
        summary: AnalyticsFunnelAnalysisSummarySchema,
      })
      .strict(),
  })
  .strict();
export type AnalyticsFunnelAnalysisData = z.infer<
  typeof AnalyticsFunnelAnalysisDataSchema
>;
export const AnalyticsFunnelAnalysisResponseSchema = apiV1SuccessEnvelopeSchema(
  AnalyticsFunnelAnalysisDataSchema,
  ApiV1AnalyticsResponseMetaSchema,
);
const AnalyticsGoalDefinitionSchema = z
  .object({
    id: z.string().min(1).max(512),
    siteId: z.string().min(1).max(512),
    name: z.string(),
    filterDslVersion: z.literal(1),
    filterDsl: z.string().min(1),
    semanticFingerprint: z.string().min(1),
    createdAt: z.number().int(),
    updatedAt: z.number().int(),
  })
  .strict();
const AnalyticsGoalMetricSchema = z
  .object({
    total: z.number().int().nonnegative(),
    converted: z.number().int().nonnegative(),
    conversionRate: z.number().finite().nonnegative(),
  })
  .strict();
export const AnalyticsGoalSummaryDataSchema = z
  .object({
    /** Null for a condition that is not saved. */
    goal: AnalyticsGoalDefinitionSchema.nullable(),
    summary: z
      .object({
        sessions: AnalyticsGoalMetricSchema,
        visitors: AnalyticsGoalMetricSchema,
      })
      .strict(),
  })
  .strict();
export type AnalyticsGoalSummaryData = z.infer<
  typeof AnalyticsGoalSummaryDataSchema
>;
export const AnalyticsGoalSummaryResponseSchema = apiV1SuccessEnvelopeSchema(
  AnalyticsGoalSummaryDataSchema,
  ApiV1AnalyticsResponseMetaSchema,
);
const AnalyticsGoalTimeseriesPointSchema = z
  .object({
    timestampMs: z.number().int(),
    sessions: AnalyticsGoalMetricSchema,
    visitors: AnalyticsGoalMetricSchema,
  })
  .strict();
export const AnalyticsGoalTimeseriesDataSchema = z
  .object({
    goal: AnalyticsGoalDefinitionSchema.nullable(),
    interval: z.enum(["minute", "hour", "day", "week", "month"]),
    timeseries: z.array(AnalyticsGoalTimeseriesPointSchema),
  })
  .strict();
export type AnalyticsGoalTimeseriesData = z.infer<
  typeof AnalyticsGoalTimeseriesDataSchema
>;
export const AnalyticsGoalTimeseriesResponseSchema = apiV1SuccessEnvelopeSchema(
  AnalyticsGoalTimeseriesDataSchema,
  ApiV1AnalyticsResponseMetaSchema,
);
export const AnalyticsPerformanceMetricSummarySchema = z
  .object({
    avg: z.number().nullable(),
    p50: z.number().nullable(),
    p75: z.number().nullable(),
    p95: z.number().nullable(),
    samples: z.number().int().nonnegative(),
  })
  .strict();
export const AnalyticsPerformanceMetricsSchema = z
  .object({
    ttfb: AnalyticsPerformanceMetricSummarySchema,
    fcp: AnalyticsPerformanceMetricSummarySchema,
    lcp: AnalyticsPerformanceMetricSummarySchema,
    cls: AnalyticsPerformanceMetricSummarySchema,
    inp: AnalyticsPerformanceMetricSummarySchema,
  })
  .strict();
export const AnalyticsPerformanceSummaryDataSchema = z
  .object({ metrics: AnalyticsPerformanceMetricsSchema })
  .strict();
export type AnalyticsPerformanceSummaryData = z.infer<
  typeof AnalyticsPerformanceSummaryDataSchema
>;
export const AnalyticsPerformanceSummaryResponseSchema =
  apiV1SuccessEnvelopeSchema(
    AnalyticsPerformanceSummaryDataSchema,
    ApiV1AnalyticsResponseMetaSchema,
  );
export const AnalyticsPerformanceTimeseriesPointSchema =
  AnalyticsPerformanceMetricSummarySchema.extend({
    timestamp: z.string().datetime({ offset: true }),
  }).strict();
export const AnalyticsPerformanceTimeseriesDataSchema = z
  .object({
    interval: z.enum(["minute", "hour", "day", "week", "month"]),
    series: z
      .object({
        ttfb: z.array(AnalyticsPerformanceTimeseriesPointSchema),
        fcp: z.array(AnalyticsPerformanceTimeseriesPointSchema),
        lcp: z.array(AnalyticsPerformanceTimeseriesPointSchema),
        cls: z.array(AnalyticsPerformanceTimeseriesPointSchema),
        inp: z.array(AnalyticsPerformanceTimeseriesPointSchema),
      })
      .strict(),
  })
  .strict();
export type AnalyticsPerformanceTimeseriesData = z.infer<
  typeof AnalyticsPerformanceTimeseriesDataSchema
>;
export const AnalyticsPerformanceTimeseriesResponseSchema =
  apiV1SuccessEnvelopeSchema(
    AnalyticsPerformanceTimeseriesDataSchema,
    ApiV1AnalyticsResponseMetaSchema,
  );
export const AnalyticsPerformanceBreakdownItemSchema = z
  .object({
    key: z.string(),
    label: z.string(),
    views: z.number(),
    avg: z.number().nullable(),
    p50: z.number().nullable(),
    p75: z.number().nullable(),
    p95: z.number().nullable(),
    samples: z.number().int().nonnegative(),
  })
  .strict();
export const AnalyticsPerformanceBreakdownDataSchema = z
  .object({
    dimension: z.string().min(1),
    metric: z.enum(["ttfb", "fcp", "lcp", "cls", "inp"]),
    items: z.array(AnalyticsPerformanceBreakdownItemSchema),
    pagination: AnalyticsPaginationSchema.optional(),
  })
  .strict();
export type AnalyticsPerformanceBreakdownData = z.infer<
  typeof AnalyticsPerformanceBreakdownDataSchema
>;
export const AnalyticsPerformanceBreakdownResponseSchema =
  apiV1SuccessEnvelopeSchema(
    AnalyticsPerformanceBreakdownDataSchema,
    ApiV1AnalyticsResponseMetaSchema,
  );
/** Event namespace: ordinary names, "#" observation or "@" business system events. */
const AnalyticsEventKindSchema = z.enum(["custom", "observation", "business"]);
const AnalyticsEventSummaryTabItemSchema = z
  .object({
    label: z.string(),
    /** Present on event-name rows; a stable identity, see `eventKey`. */
    kind: AnalyticsEventKindSchema.optional(),
    /** `custom:<name>` or `system:<name>`; never merges same-named events. */
    eventKey: z.string().optional(),
    views: z.number(),
    sessions: z.number(),
    visitors: z.number(),
  })
  .strict();
/** Exact decimal string of an integer amount in minor currency units. */
const MinorAmountStringSchema = z.string().regex(/^-?(?:0|[1-9][0-9]*)$/);
const revenueCurrencyFields = {
  currency: z.string().length(3),
  /** Digits of the minor unit: 0 for JPY, 2 for USD, 3 for KWD. */
  exponent: z.number().int().nonnegative().nullable(),
};
const revenueAmountFields = {
  grossMinor: MinorAmountStringSchema,
  refundsMinor: MinorAmountStringSchema,
  netMinor: MinorAmountStringSchema,
  orders: z.number().int().nonnegative(),
};
const RevenueOrderLinkSchema = z.enum(["visit", "direct", "missing", "none"]);
/** How the amounts of a revenue response relate to what was paid. */
export const RevenueCurrencyConversionSchema = z
  .object({
    convertedTo: z.string().length(3).nullable(),
    originalCurrencies: z.array(z.string().length(3)).optional(),
    provisionalRates: z.boolean().optional(),
  })
  .strict();
const ApiV1RevenueResponseMetaSchema = ApiV1AnalyticsResponseMetaSchema.extend({
  currencyConversion: RevenueCurrencyConversionSchema,
});
export const AnalyticsRevenueSummaryDataSchema = z
  .object({
    visitors: z.number().int().nonnegative().nullable(),
    currencies: z.array(
      z
        .object({
          ...revenueCurrencyFields,
          ...revenueAmountFields,
          refunds: z.number().int().nonnegative(),
          averageOrderValueMinor: MinorAmountStringSchema.nullable(),
          refundRate: z.number().nonnegative().nullable(),
          buyers: z.number().int().nonnegative(),
          /** Buyers with an order that is not a renewal. */
          conversionBuyers: z.number().int().nonnegative(),
          conversionRate: z.number().nonnegative().nullable(),
          /** Orders without a visitor ID, which no buyer count includes. */
          ordersWithoutVisitor: z.number().int().nonnegative(),
          /** Orders by their link to a visitor. */
          orderLinks: z
            .object({
              visit: z.number().int().nonnegative(),
              direct: z.number().int().nonnegative(),
              missing: z.number().int().nonnegative(),
              none: z.number().int().nonnegative(),
            })
            .strict(),
        })
        .strict(),
    ),
    diagnostics: z
      .object({
        unmatchedRefunds: z.number().int().nonnegative(),
        currencyMismatchedRefunds: z.number().int().nonnegative(),
        overRefundedOrders: z.number().int().nonnegative(),
        conflictingReports: z.number().int().nonnegative(),
        issues: z.array(
          z
            .object({
              issue: z.enum([
                "unmatched",
                "currency_mismatch",
                "over_refunded",
                "conflicting_report",
              ]),
              eventId: z.string().nullable(),
              conflictId: z.number().int().positive().nullable(),
              recorded: z
                .object({
                  currency: z.string(),
                  exponent: z.number().int().nonnegative().nullable(),
                  amountMinor: z.string(),
                })
                .strict()
                .nullable(),
              orderId: z.string(),
              currency: z.string(),
              exponent: z.number().int().nonnegative().nullable(),
              amountMinor: z.string(),
              occurredAt: z.string(),
            })
            .strict(),
        ),
      })
      .strict()
      .nullable(),
  })
  .strict();
export const AnalyticsRevenueSummaryResponseSchema = apiV1SuccessEnvelopeSchema(
  AnalyticsRevenueSummaryDataSchema,
  ApiV1RevenueResponseMetaSchema,
);
export const AnalyticsRevenueTimeseriesDataSchema = z
  .object({
    interval: z.enum(["minute", "hour", "day", "week", "month"]),
    currencies: z.array(
      z
        .object({
          ...revenueCurrencyFields,
          ...revenueAmountFields,
          points: z.array(
            z
              .object({
                timestamp: z.string().datetime({ offset: true }),
                ...revenueAmountFields,
                /** Distinct within the bucket, so they do not add up. */
                buyers: z.number().int().nonnegative(),
                conversionBuyers: z.number().int().nonnegative(),
                visitors: z.number().int().nonnegative().nullable(),
              })
              .strict(),
          ),
        })
        .strict(),
    ),
  })
  .strict();
export const AnalyticsRevenueTimeseriesResponseSchema =
  apiV1SuccessEnvelopeSchema(
    AnalyticsRevenueTimeseriesDataSchema,
    ApiV1RevenueResponseMetaSchema,
  );
export const AnalyticsRevenueBreakdownDataSchema = z
  .object({
    dimension: z.enum(REVENUE_DIMENSIONS),
    currencies: z.array(
      z
        .object({
          ...revenueCurrencyFields,
          items: z.array(
            z
              .object({
                value: z.string(),
                ...revenueAmountFields,
                visitors: z.number().int().nonnegative().nullable(),
                buyers: z.number().int().nonnegative(),
                conversionBuyers: z.number().int().nonnegative(),
              })
              .strict(),
          ),
          /** The values beyond the limit, added up. */
          other: z
            .object({
              values: z.number().int().positive(),
              ...revenueAmountFields,
            })
            .strict()
            .nullable(),
          /** Orders and refunds without the data of this dimension. */
          unknown: z.object(revenueAmountFields).strict().nullable(),
        })
        .strict(),
    ),
  })
  .strict();
export const AnalyticsRevenueBreakdownResponseSchema =
  apiV1SuccessEnvelopeSchema(
    AnalyticsRevenueBreakdownDataSchema,
    ApiV1RevenueResponseMetaSchema,
  );
const RevenueOrderSchema = z
  .object({
    eventId: z.string(),
    orderId: z.string(),
    occurredAt: z.string().datetime({ offset: true }),
    ...revenueCurrencyFields,
    amountMinor: MinorAmountStringSchema,
    refundedMinor: MinorAmountStringSchema,
    converted: z
      .object({
        amountMinor: MinorAmountStringSchema,
        refundedMinor: MinorAmountStringSchema,
      })
      .strict()
      .nullable(),
    kind: z.string().nullable(),
    link: RevenueOrderLinkSchema,
    sessionId: z.string().nullable(),
    visitorId: z.string().nullable(),
    userId: z.string().nullable(),
    channel: z.string().nullable(),
    referrer: z.string().nullable(),
    campaign: z.string().nullable(),
    pathname: z.string().nullable(),
    country: z.string().nullable(),
    region: z.string().nullable(),
    device: z.string().nullable(),
    browser: z.string().nullable(),
    os: z.string().nullable(),
  })
  .strict();
export const AnalyticsRevenueOrdersSearchDataSchema = z
  .object({
    items: z.array(RevenueOrderSchema),
    pagination: AnalyticsPaginationSchema,
  })
  .strict();
export const AnalyticsRevenueOrdersSearchResponseSchema =
  apiV1SuccessEnvelopeSchema(
    AnalyticsRevenueOrdersSearchDataSchema,
    ApiV1RevenueResponseMetaSchema,
  );
const attributionAmountFields = {
  grossMinor: MinorAmountStringSchema.optional(),
  refundsMinor: MinorAmountStringSchema.optional(),
  netMinor: MinorAmountStringSchema.optional(),
};
/** Purchases have one group for each currency, others one without amounts. */
const attributionGroupFields = {
  currency: z.string().length(3).optional(),
  exponent: revenueCurrencyFields.exponent.optional(),
  conversions: z.number().int().nonnegative(),
  /** Conversions with at least one known session. */
  attributed: z.number().int().nonnegative(),
};
const AttributionCreditSchema = z
  .object({
    /** The linear model divides conversions between sessions. */
    conversions: z.number().nonnegative(),
    ...attributionAmountFields,
  })
  .strict();
/** By the models of the request. */
const AttributionCreditsSchema = z
  .object({
    last_non_direct: AttributionCreditSchema.optional(),
    last: AttributionCreditSchema.optional(),
    first: AttributionCreditSchema.optional(),
    linear: AttributionCreditSchema.optional(),
  })
  .strict();
/** Conversions of anything but orders have no currency to tell about. */
const ApiV1AttributionResponseMetaSchema =
  ApiV1AnalyticsResponseMetaSchema.extend({
    currencyConversion: RevenueCurrencyConversionSchema.optional(),
  });
export const AnalyticsAttributionReportDataSchema = z
  .object({
    visitors: z.number().int().nonnegative().nullable(),
    groups: z.array(
      z
        .object({
          ...attributionGroupFields,
          ...attributionAmountFields,
          convertedVisitors: z.number().int().nonnegative(),
          conversionRate: z.number().nonnegative().nullable(),
          averageSessions: z.number().nonnegative().nullable(),
          /** From the first session to the conversion. */
          averageDelayMs: z.number().nonnegative().nullable(),
          items: z.array(
            z
              .object({ value: z.string(), credits: AttributionCreditsSchema })
              .strict(),
          ),
          /** The values beyond the limit, added up. */
          other: z
            .object({
              values: z.number().int().positive(),
              credits: AttributionCreditsSchema,
            })
            .strict()
            .nullable(),
          /** Conversions without a known session. */
          unattributed: z
            .object({ credits: AttributionCreditsSchema })
            .strict()
            .nullable(),
        })
        .strict(),
    ),
  })
  .strict();
export const AnalyticsAttributionReportResponseSchema =
  apiV1SuccessEnvelopeSchema(
    AnalyticsAttributionReportDataSchema,
    ApiV1AttributionResponseMetaSchema,
  );
const attributionPathFields = {
  conversions: z.number().int().nonnegative(),
  ...attributionAmountFields,
  averageDelayMs: z.number().nonnegative().nullable(),
};
export const AnalyticsAttributionPathsDataSchema = z
  .object({
    groups: z.array(
      z
        .object({
          ...attributionGroupFields,
          paths: z.array(
            z
              .object({
                /** Oldest first; empty without a known session. */
                steps: z.array(z.string()),
                /** There were more sessions before these. */
                earlier: z.boolean(),
                ...attributionPathFields,
              })
              .strict(),
          ),
          /** The paths beyond the limit, added up. */
          other: z
            .object({
              paths: z.number().int().positive(),
              ...attributionPathFields,
            })
            .strict()
            .nullable(),
          /** Conversions by their number of sessions; `to` is exclusive. */
          sessions: z.array(
            z
              .object({
                from: z.number().int().nonnegative(),
                to: z.number().int().positive().nullable(),
                conversions: z.number().int().nonnegative(),
              })
              .strict(),
          ),
          /** Conversions by the time from their first session. */
          delays: z.array(
            z
              .object({
                fromMs: z.number().int().nonnegative(),
                toMs: z.number().int().positive().nullable(),
                conversions: z.number().int().nonnegative(),
              })
              .strict(),
          ),
        })
        .strict(),
    ),
  })
  .strict();
export const AnalyticsAttributionPathsResponseSchema =
  apiV1SuccessEnvelopeSchema(
    AnalyticsAttributionPathsDataSchema,
    ApiV1AttributionResponseMetaSchema,
  );
/** `page:/path` or `event:<event key>`. */
const SessionPathStepSchema = z.string();
export const AnalyticsSessionPathsDataSchema = z
  .object({
    /** All sessions that the filter selects. */
    totalSessions: z.number().int().nonnegative(),
    /** Sessions with the start; all sessions if none is chosen. */
    startedSessions: z.number().int().nonnegative(),
    /** Sessions with a path; the other numbers are about these. */
    sessions: z.number().int().nonnegative(),
    averageSteps: z.number().nonnegative().nullable(),
    singleStepSessions: z.number().int().nonnegative(),
    twoStepSessions: z.number().int().nonnegative(),
    paths: z.array(
      z
        .object({
          /** In the order in which they happened. */
          steps: z.array(SessionPathStepSchema),
          /** The path has more steps than it shows. */
          more: z.boolean(),
          sessions: z.number().int().positive(),
        })
        .strict(),
    ),
    /** The paths beyond the limit, added up. */
    other: z
      .object({
        paths: z.number().int().positive(),
        sessions: z.number().int().positive(),
      })
      .strict()
      .nullable(),
    /** From one step to the next one, over all paths. */
    flows: z.array(
      z
        .object({
          step: z.number().int().positive(),
          /** A page or event, or "other" for those a step does not name. */
          node: SessionPathStepSchema,
          /** Also "more" for steps left out before the last one. Null if the
           * path is over. */
          next: SessionPathStepSchema.nullable(),
          sessions: z.number().int().positive(),
        })
        .strict(),
    ),
  })
  .strict();
export const AnalyticsSessionPathsResponseSchema = apiV1SuccessEnvelopeSchema(
  AnalyticsSessionPathsDataSchema,
  ApiV1AnalyticsResponseMetaSchema,
);
export const AnalyticsEventsSummaryDataSchema = z
  .object({
    summary: z
      .object({
        events: z.number(),
        eventTypes: z.number(),
        sessions: z.number(),
        visitors: z.number(),
        avgEventsPerSession: z.number(),
      })
      .strict(),
    cards: z
      .object({
        event: z
          .object({ name: z.array(AnalyticsEventSummaryTabItemSchema) })
          .strict(),
        page: z
          .object({
            path: z.array(AnalyticsEventSummaryTabItemSchema),
            title: z.array(AnalyticsEventSummaryTabItemSchema),
            hostname: z.array(AnalyticsEventSummaryTabItemSchema),
          })
          .strict(),
      })
      .strict(),
  })
  .strict();
export type AnalyticsEventsSummaryData = z.infer<
  typeof AnalyticsEventsSummaryDataSchema
>;
export const AnalyticsEventsSummaryResponseSchema = apiV1SuccessEnvelopeSchema(
  AnalyticsEventsSummaryDataSchema,
  ApiV1AnalyticsResponseMetaSchema,
);
const AnalyticsEventsTimeseriesSeriesSchema = z
  .object({
    key: z.string(),
    eventName: z.string(),
    kind: AnalyticsEventKindSchema.optional(),
    eventKey: z.string().optional(),
    label: z.string(),
    events: z.number(),
    sessions: z.number(),
    visitors: z.number(),
    isOther: z.boolean().optional(),
  })
  .strict();
export const AnalyticsEventsTimeseriesDataSchema = z
  .object({
    interval: z.enum(["minute", "hour", "day", "week", "month"]),
    series: z.array(AnalyticsEventsTimeseriesSeriesSchema),
    points: z.array(
      z
        .object({
          bucket: z.number().int().nonnegative(),
          timestamp: z.string().datetime({ offset: true }),
          totalEvents: z.number(),
          eventsBySeries: z.record(z.string(), z.number()),
        })
        .strict(),
    ),
  })
  .strict();
export type AnalyticsEventsTimeseriesData = z.infer<
  typeof AnalyticsEventsTimeseriesDataSchema
>;
export const AnalyticsEventsTimeseriesResponseSchema =
  apiV1SuccessEnvelopeSchema(
    AnalyticsEventsTimeseriesDataSchema,
    ApiV1AnalyticsResponseMetaSchema,
  );
const AnalyticsEventRecordSchema = z
  .object({
    userId: z.string().optional(),
    eventId: z.string(),
    eventName: z.string(),
    eventKind: z.literal("custom_event").optional(),
    system: z.boolean().optional(),
    kind: AnalyticsEventKindSchema.optional(),
    eventKey: z.string().optional(),
    occurredAt: z.number(),
    receivedAt: z.number(),
    sequence: z.number().nullable(),
    visitId: z.string().nullable(),
    sessionId: z.string(),
    visitorId: z.string(),
    pathname: z.string(),
    title: z.string(),
    hostname: z.string(),
    referrerHost: z.string(),
    country: z.string(),
    region: z.string(),
    city: z.string(),
    browser: z.string(),
    browserVersion: z.string(),
    os: z.string(),
    osVersion: z.string(),
    deviceType: z.string(),
    nodeCount: z.number(),
    valueCount: z.number(),
  })
  .strict();
export const AnalyticsEventsSearchDataSchema = z
  .object({
    items: z.array(AnalyticsEventRecordSchema),
    pagination: AnalyticsPaginationSchema,
  })
  .strict();
export type AnalyticsEventsSearchData = z.infer<
  typeof AnalyticsEventsSearchDataSchema
>;
export const AnalyticsEventsSearchResponseSchema = apiV1SuccessEnvelopeSchema(
  AnalyticsEventsSearchDataSchema,
  ApiV1AnalyticsResponseMetaSchema,
);
export const AnalyticsEventDetailDataSchema = z
  .object({
    event: AnalyticsEventRecordSchema,
    context: z
      .object({
        visitId: z.string().nullable(),
        sessionId: z.string(),
        visitorId: z.string(),
        userId: z.string().optional(),
        userName: z.string().optional(),
        pathname: z.string(),
        queryString: z.string().optional(),
        hash: z.string().optional(),
        title: z.string(),
        hostname: z.string(),
        referrerUrl: z.string().optional(),
        referrerHost: z.string(),
        utmSource: z.string().optional(),
        utmMedium: z.string().optional(),
        utmCampaign: z.string().optional(),
        utmTerm: z.string().optional(),
        utmContent: z.string().optional(),
        country: z.string(),
        region: z.string(),
        regionCode: z.string().optional(),
        city: z.string().optional(),
        continent: z.string().optional(),
        latitude: z.number().nullable().optional(),
        longitude: z.number().nullable().optional(),
        postalCode: z.string().optional(),
        metroCode: z.string().optional(),
        timezone: z.string().optional(),
        organization: z.string().optional(),
        isEU: z.boolean().optional(),
        browser: z.string(),
        browserVersion: z.string(),
        os: z.string(),
        osVersion: z.string(),
        deviceType: z.string(),
        userAgent: z.string().optional(),
        language: z.string().optional(),
        screenWidth: z.number().nullable().optional(),
        screenHeight: z.number().nullable().optional(),
        status: z.string().optional(),
        startedAt: z.number().optional(),
        previousVisitId: z.string().optional(),
        previousVisitStartedAt: z.number().nullable().optional(),
        lastActivityAt: z.number().optional(),
        endedAt: z.number().nullable().optional(),
        finalizedAt: z.number().nullable().optional(),
        durationMs: z.number().nullable().optional(),
        durationSource: z.string().optional(),
        exitReason: z.string().optional(),
        performance: z
          .object({
            ttfb: z.number().nullable(),
            fcp: z.number().nullable(),
            lcp: z.number().nullable(),
            cls: z.number().nullable(),
            inp: z.number().nullable(),
          })
          .strict()
          .optional(),
      })
      .strict(),
    eventData: z.record(z.string(), z.unknown()),
  })
  .strict();
export type AnalyticsEventDetailData = z.infer<
  typeof AnalyticsEventDetailDataSchema
>;
export const AnalyticsEventDetailResponseSchema = apiV1SuccessEnvelopeSchema(
  AnalyticsEventDetailDataSchema,
  ApiV1AnalyticsResponseMetaSchema,
);
const AnalyticsEventTypeItemSchema = z
  .object({
    key: z.string(),
    label: z.string(),
    kind: AnalyticsEventKindSchema.optional(),
    eventKey: z.string().optional(),
    events: z.number(),
    sessions: z.number(),
    visitors: z.number(),
  })
  .strict();
export const AnalyticsEventTypesDataSchema = z
  .object({
    items: z.array(AnalyticsEventTypeItemSchema),
    pagination: AnalyticsPaginationSchema,
  })
  .strict();
export type AnalyticsEventTypesData = z.infer<
  typeof AnalyticsEventTypesDataSchema
>;
export const AnalyticsEventTypesResponseSchema = apiV1SuccessEnvelopeSchema(
  AnalyticsEventTypesDataSchema,
  ApiV1AnalyticsResponseMetaSchema,
);
const AnalyticsEventFieldSchema = z
  .object({
    path: z.string(),
    valueType: z.enum([
      "string",
      "number",
      "boolean",
      "null",
      "object",
      "array",
    ]),
    events: z.number(),
    occurrences: z.number(),
    firstSeenAt: z.number(),
    lastSeenAt: z.number(),
    exampleValue: z.union([z.string(), z.number(), z.boolean(), z.null()]),
  })
  .strict();
export const AnalyticsEventFieldsDataSchema = z
  .object({
    eventName: z.string(),
    items: z.array(AnalyticsEventFieldSchema),
    pagination: AnalyticsPaginationSchema,
  })
  .strict();
export type AnalyticsEventFieldsData = z.infer<
  typeof AnalyticsEventFieldsDataSchema
>;
export const AnalyticsEventFieldsResponseSchema = apiV1SuccessEnvelopeSchema(
  AnalyticsEventFieldsDataSchema,
  ApiV1AnalyticsResponseMetaSchema,
);
const AnalyticsEventFieldValueSchema = z
  .object({
    value: z.union([z.string(), z.number(), z.boolean(), z.null()]),
    events: z.number(),
    occurrences: z.number(),
    firstSeenAt: z.number(),
    lastSeenAt: z.number(),
  })
  .strict();
export const AnalyticsEventFieldValuesDataSchema = z
  .object({
    eventName: z.string(),
    fieldPath: z.string(),
    fieldValueType: z.enum([
      "string",
      "number",
      "boolean",
      "null",
      "object",
      "array",
    ]),
    items: z.array(AnalyticsEventFieldValueSchema),
    pagination: AnalyticsPaginationSchema,
  })
  .strict();
export type AnalyticsEventFieldValuesData = z.infer<
  typeof AnalyticsEventFieldValuesDataSchema
>;
export const AnalyticsEventFieldValuesResponseSchema =
  apiV1SuccessEnvelopeSchema(
    AnalyticsEventFieldValuesDataSchema,
    ApiV1AnalyticsResponseMetaSchema,
  );
const AnalyticsEventContextTabItemSchema = AnalyticsEventSummaryTabItemSchema;
const AnalyticsEventContextGeoTabItemSchema = z
  .object({
    value: z.string(),
    label: z.string(),
    views: z.number(),
    sessions: z.number(),
    visitors: z.number(),
  })
  .strict();
const AnalyticsEventContextTabSchema = z.array(
  AnalyticsEventContextTabItemSchema,
);
const AnalyticsEventContextGeoTabSchema = z.array(
  AnalyticsEventContextGeoTabItemSchema,
);
const AnalyticsEventContextCardsSchema = z
  .object({
    page: z
      .object({
        path: AnalyticsEventContextTabSchema,
        query: AnalyticsEventContextTabSchema,
        title: AnalyticsEventContextTabSchema,
        hostname: AnalyticsEventContextTabSchema,
        entry: AnalyticsEventContextTabSchema,
        exit: AnalyticsEventContextTabSchema,
      })
      .strict(),
    source: z
      .object({
        domain: AnalyticsEventContextTabSchema,
        link: AnalyticsEventContextTabSchema,
      })
      .strict(),
    client: z
      .object({
        browser: AnalyticsEventContextTabSchema,
        osVersion: AnalyticsEventContextTabSchema,
        deviceType: AnalyticsEventContextTabSchema,
        language: AnalyticsEventContextTabSchema,
        screenSize: AnalyticsEventContextTabSchema,
      })
      .strict(),
    geo: z
      .object({
        country: AnalyticsEventContextGeoTabSchema,
        region: AnalyticsEventContextGeoTabSchema,
        city: AnalyticsEventContextGeoTabSchema,
        continent: AnalyticsEventContextGeoTabSchema,
        timezone: AnalyticsEventContextGeoTabSchema,
        organization: AnalyticsEventContextGeoTabSchema,
      })
      .strict(),
  })
  .strict();
export const AnalyticsEventTypeDetailDataSchema = z
  .object({
    eventName: z.string(),
    summary: z
      .object({
        events: z.number(),
        eventTypes: z.number(),
        sessions: z.number(),
        visitors: z.number(),
        avgEventsPerSession: z.number(),
        shareOfAllEvents: z.number(),
      })
      .strict(),
    trend: z
      .object({
        data: z.array(
          z
            .object({
              bucket: z.number().int().nonnegative(),
              timestamp: z.string().datetime({ offset: true }),
              events: z.number(),
              visitors: z.number(),
            })
            .strict(),
        ),
      })
      .strict(),
    breakdowns: z
      .object({
        pages: z.array(AnalyticsEventSummaryTabItemSchema),
        countries: z.array(AnalyticsEventSummaryTabItemSchema),
        devices: z.array(AnalyticsEventSummaryTabItemSchema),
        browsers: z.array(AnalyticsEventSummaryTabItemSchema),
      })
      .strict(),
    cards: AnalyticsEventContextCardsSchema,
  })
  .strict();
export type AnalyticsEventTypeDetailData = z.infer<
  typeof AnalyticsEventTypeDetailDataSchema
>;
export const AnalyticsEventTypeDetailResponseSchema =
  apiV1SuccessEnvelopeSchema(
    AnalyticsEventTypeDetailDataSchema,
    ApiV1AnalyticsResponseMetaSchema,
  );
const AnalyticsVisitPerformanceSchema = z
  .object({
    ttfb: z.number().nullable(),
    fcp: z.number().nullable(),
    lcp: z.number().nullable(),
    cls: z.number().nullable(),
    inp: z.number().nullable(),
  })
  .strict();
const AnalyticsJourneyPerformanceMetricSchema = z
  .object({
    avg: z.number().nullable(),
    p75: z.number().nullable(),
    min: z.number().nullable(),
    max: z.number().nullable(),
    samples: z.number().int().nonnegative(),
  })
  .strict();
const AnalyticsJourneyPerformanceSchema = z
  .object({
    ttfb: AnalyticsJourneyPerformanceMetricSchema,
    fcp: AnalyticsJourneyPerformanceMetricSchema,
    lcp: AnalyticsJourneyPerformanceMetricSchema,
    cls: AnalyticsJourneyPerformanceMetricSchema,
    inp: AnalyticsJourneyPerformanceMetricSchema,
  })
  .strict();
const AnalyticsVisitorSchema = z
  .object({
    visitorId: z.string(),
    sessionId: z.string(),
    userId: z.string(),
    userName: z.string(),
    firstSeenAt: z.number(),
    lastSeenAt: z.number(),
    views: z.number(),
    sessions: z.number(),
    events: z.number(),
    country: z.string(),
    region: z.string(),
    regionCode: z.string(),
    city: z.string(),
    referrerHost: z.string(),
    referrerUrl: z.string(),
    browser: z.string(),
    browserVersion: z.string(),
    os: z.string(),
    osVersion: z.string(),
    deviceType: z.string(),
    screenWidth: z.number().nullable(),
    screenHeight: z.number().nullable(),
  })
  .strict();
const AnalyticsSessionSchema = z
  .object({
    sessionId: z.string(),
    visitorId: z.string(),
    userId: z.string(),
    userName: z.string(),
    startedAt: z.number(),
    endedAt: z.number(),
    durationMs: z.number(),
    active: z.boolean(),
    views: z.number(),
    events: z.number(),
    bounce: z.boolean(),
    entryPath: z.string(),
    exitPath: z.string(),
    referrerHost: z.string(),
    referrerUrl: z.string(),
    country: z.string(),
    region: z.string(),
    regionCode: z.string(),
    city: z.string(),
    latitude: z.number().nullable(),
    longitude: z.number().nullable(),
    browser: z.string(),
    browserVersion: z.string(),
    os: z.string(),
    osVersion: z.string(),
    deviceType: z.string(),
    screenWidth: z.number().nullable(),
    screenHeight: z.number().nullable(),
    performance: AnalyticsVisitPerformanceSchema,
  })
  .strict();
const AnalyticsJourneyEventSchema = z
  .object({
    id: z.string(),
    kind: z.enum(["session_start", "pageview", "leave", "custom"]),
    eventType: z.string(),
    occurredAt: z.number(),
    visitId: z.string(),
    sessionId: z.string(),
    visitorId: z.string(),
    pathname: z.string(),
    hash: z.string(),
    title: z.string(),
    hostname: z.string(),
    referrerHost: z.string(),
    referrerUrl: z.string(),
    country: z.string(),
    region: z.string(),
    city: z.string(),
    browser: z.string(),
    browserVersion: z.string(),
    os: z.string(),
    osVersion: z.string(),
    deviceType: z.string(),
    screenWidth: z.number().nullable(),
    screenHeight: z.number().nullable(),
    durationMs: z.number(),
    performance: AnalyticsVisitPerformanceSchema,
  })
  .strict();
const AnalyticsJourneyPageSchema = z
  .object({ pathname: z.string(), views: z.number() })
  .strict();
const AnalyticsJourneyEventCountSchema = z
  .object({ eventType: z.string(), count: z.number() })
  .strict();
export const AnalyticsVisitorDetailDataSchema = z
  .object({
    visitor: AnalyticsVisitorSchema,
    metrics: z
      .object({
        totalEvents: z.number(),
        sessions: z.number(),
        views: z.number(),
        avgEventsPerSession: z.number(),
        bounceRate: z.number(),
        avgDurationMs: z.number(),
        p90DurationMs: z.number(),
        firstSeenAt: z.number(),
        lastSeenAt: z.number(),
        daysActive: z.number(),
        conversionEvents: z.number(),
        avgTimeBetweenSessionsMs: z.number(),
      })
      .strict(),
    visitedPages: z.array(AnalyticsJourneyPageSchema),
    eventDistribution: z.array(AnalyticsJourneyEventCountSchema),
    activity: z.array(
      z.object({ date: z.string(), count: z.number() }).strict(),
    ),
    performance: AnalyticsJourneyPerformanceSchema,
  })
  .strict();
export type AnalyticsVisitorDetailData = z.infer<
  typeof AnalyticsVisitorDetailDataSchema
>;
export const AnalyticsVisitorDetailResponseSchema = apiV1SuccessEnvelopeSchema(
  AnalyticsVisitorDetailDataSchema,
  ApiV1AnalyticsResponseMetaSchema,
);
export const AnalyticsSessionDetailDataSchema = z
  .object({
    session: AnalyticsSessionSchema,
    locationPoints: z.array(
      z
        .object({
          latitude: z.number(),
          longitude: z.number(),
          timestampMs: z.number(),
          country: z.string(),
          region: z.string(),
          regionCode: z.string(),
          city: z.string(),
          pointCount: z.number(),
        })
        .strict(),
    ),
    visitedPages: z.array(AnalyticsJourneyPageSchema),
    eventDistribution: z.array(AnalyticsJourneyEventCountSchema),
    performance: AnalyticsJourneyPerformanceSchema,
  })
  .strict();
export type AnalyticsSessionDetailData = z.infer<
  typeof AnalyticsSessionDetailDataSchema
>;
export const AnalyticsSessionDetailResponseSchema = apiV1SuccessEnvelopeSchema(
  AnalyticsSessionDetailDataSchema,
  ApiV1AnalyticsResponseMetaSchema,
);
export const AnalyticsVisitorsSearchDataSchema = z
  .object({
    items: z.array(AnalyticsVisitorSchema),
    pagination: AnalyticsPaginationSchema,
  })
  .strict();
export type AnalyticsVisitorsSearchData = z.infer<
  typeof AnalyticsVisitorsSearchDataSchema
>;
export const AnalyticsVisitorsSearchResponseSchema = apiV1SuccessEnvelopeSchema(
  AnalyticsVisitorsSearchDataSchema,
  ApiV1AnalyticsResponseMetaSchema,
);
export const AnalyticsSessionsSearchDataSchema = z
  .object({
    items: z.array(AnalyticsSessionSchema),
    pagination: AnalyticsPaginationSchema,
  })
  .strict();
export type AnalyticsSessionsSearchData = z.infer<
  typeof AnalyticsSessionsSearchDataSchema
>;
export const AnalyticsSessionsSearchResponseSchema = apiV1SuccessEnvelopeSchema(
  AnalyticsSessionsSearchDataSchema,
  ApiV1AnalyticsResponseMetaSchema,
);
export const AnalyticsJourneyEventsDataSchema = z
  .object({
    items: z.array(AnalyticsJourneyEventSchema),
    pagination: AnalyticsPaginationSchema,
  })
  .strict();
export type AnalyticsJourneyEventsData = z.infer<
  typeof AnalyticsJourneyEventsDataSchema
>;
export const AnalyticsJourneyEventsResponseSchema = apiV1SuccessEnvelopeSchema(
  AnalyticsJourneyEventsDataSchema,
  ApiV1AnalyticsResponseMetaSchema,
);
const AnalyticsJourneyEventDetailEventSchema = AnalyticsEventRecordSchema.omit({
  eventKind: true,
})
  .extend({
    eventKind: z.enum(["pageview", "session_start", "leave"]),
  })
  .strict();
export const AnalyticsJourneyEventDetailDataSchema = z
  .object({
    event: AnalyticsJourneyEventDetailEventSchema,
    context: AnalyticsEventDetailDataSchema.shape.context,
  })
  .strict();
export type AnalyticsJourneyEventDetailData = z.infer<
  typeof AnalyticsJourneyEventDetailDataSchema
>;
export const AnalyticsJourneyEventDetailResponseSchema =
  apiV1SuccessEnvelopeSchema(
    AnalyticsJourneyEventDetailDataSchema,
    ApiV1AnalyticsResponseMetaSchema,
  );
export const AnalyticsJourneySessionsDataSchema = z
  .object({
    items: z.array(AnalyticsSessionSchema),
    pagination: AnalyticsPaginationSchema,
  })
  .strict();
export type AnalyticsJourneySessionsData = z.infer<
  typeof AnalyticsJourneySessionsDataSchema
>;
export const AnalyticsJourneySessionsResponseSchema =
  apiV1SuccessEnvelopeSchema(
    AnalyticsJourneySessionsDataSchema,
    ApiV1AnalyticsResponseMetaSchema,
  );
export const AnalyticsRealtimeSnapshotDataSchema = RealtimeSnapshotDataSchema;
export type AnalyticsRealtimeSnapshotData = z.infer<
  typeof AnalyticsRealtimeSnapshotDataSchema
>;
export const AnalyticsRealtimeSnapshotResponseSchema =
  apiV1SuccessEnvelopeSchema(
    AnalyticsRealtimeSnapshotDataSchema,
    ApiV1AnalyticsResponseMetaSchema,
  );
export const AnalyticsRealtimeActiveVisitorsDataSchema = ActiveVisitorsSchema;
export type AnalyticsRealtimeActiveVisitorsData = z.infer<
  typeof AnalyticsRealtimeActiveVisitorsDataSchema
>;
export const AnalyticsRealtimeActiveVisitorsResponseSchema =
  apiV1SuccessEnvelopeSchema(
    AnalyticsRealtimeActiveVisitorsDataSchema,
    ApiV1AnalyticsResponseMetaSchema,
  );
export const AnalyticsRealtimeEventsDataSchema = z
  .object({ items: z.array(RealtimeEventSchema) })
  .strict();
export type AnalyticsRealtimeEventsData = z.infer<
  typeof AnalyticsRealtimeEventsDataSchema
>;
export const AnalyticsRealtimeEventsResponseSchema = apiV1SuccessEnvelopeSchema(
  AnalyticsRealtimeEventsDataSchema,
  ApiV1AnalyticsResponseMetaSchema,
);
export const AnalyticsRealtimeSessionsDataSchema = z
  .object({ items: z.array(RealtimeVisitSchema) })
  .strict();
export type AnalyticsRealtimeSessionsData = z.infer<
  typeof AnalyticsRealtimeSessionsDataSchema
>;
export const AnalyticsRealtimeSessionsResponseSchema =
  apiV1SuccessEnvelopeSchema(
    AnalyticsRealtimeSessionsDataSchema,
    ApiV1AnalyticsResponseMetaSchema,
  );
const AnalyticsSchemaMetricSchema = z
  .object({
    key: z.string().min(1),
    label: z.string().min(1),
    type: z.enum(["integer", "rate", "duration_ms"]),
    description: z.string().min(1),
  })
  .strict();
const AnalyticsSchemaDimensionSchema = z
  .object({
    key: z.string().min(1),
    label: z.string().min(1),
    type: z.literal("string"),
    description: z.string().min(1),
  })
  .strict();
const AnalyticsSchemaFilterFieldSchema = z
  .object({
    id: z.string().min(1),
    valueKind: z.enum([
      "string",
      "enum",
      "number",
      "boolean",
      "date",
      "datetime",
      "json-scalar",
    ]),
    operators: z.array(z.string().min(1)).min(1),
    group: z.enum([
      "page",
      "session",
      "visitor",
      "acquisition",
      "device",
      "geo",
      "event",
      "performance",
      "user",
    ]),
    nativeEntity: z.enum(["visit", "event", "session", "visitor"]),
    nullable: z.boolean(),
    unit: z.enum(["ms", "px", "ratio"]).optional(),
    suggestionMode: z.enum(["discrete", "search", "boolean", "none"]),
    number: z
      .object({
        min: z.number().finite().optional(),
        max: z.number().finite().optional(),
        step: z.number().positive().finite().optional(),
      })
      .strict()
      .optional(),
  })
  .strict();
const AnalyticsSchemaFilterProtocolJsonSchema = z
  .object({
    documentVersion: z.number().int().positive(),
    fields: z.array(AnalyticsSchemaFilterFieldSchema),
    operators: z.array(z.string().min(1)).min(1),
  })
  .strict();
const AnalyticsSchemaFilterProtocolDslSchema = z
  .object({
    version: z.number().int().positive(),
    maxLength: z.number().int().positive(),
    operators: z.array(z.string().min(1)).min(1),
    syntax: z
      .object({
        condition: z.string().min(1),
        targetExpression: z.string().min(1),
        boolean: z.string().min(1),
        grouping: z.string().min(1),
        value: z.string().min(1),
        list: z.string().min(1),
        selector: z.string().min(1),
        reducer: z.string().min(1),
        temporal: z.string().min(1),
        relation: z.string().min(1),
        payloadTarget: z.string().min(1),
        caseSensitivity: z.string().min(1),
      })
      .strict(),
    examples: z.array(z.string().min(1)).min(1),
  })
  .strict();
export const AnalyticsSchemaDataSchema = z
  .object({
    metrics: z.array(AnalyticsSchemaMetricSchema),
    dimensions: z.array(AnalyticsSchemaDimensionSchema),
    filters: z.array(z.string().min(1)),
    operators: z.array(z.string().min(1)),
    filterProtocol: z
      .object({
        version: z.number().int().positive(),
        fields: z.array(AnalyticsSchemaFilterFieldSchema),
        json: AnalyticsSchemaFilterProtocolJsonSchema,
        dsl: AnalyticsSchemaFilterProtocolDslSchema,
      })
      .strict(),
    intervals: z.array(z.enum(["minute", "hour", "day", "week", "month"])),
    presets: z.array(
      z.enum([
        "today",
        "yesterday",
        "last_7_days",
        "last_30_days",
        "this_week",
        "last_week",
        "this_month",
        "last_month",
      ]),
    ),
    timeRange: z
      .object({
        earliestAvailableAt: z.string().datetime({ offset: true }).nullable(),
        latestAvailableAt: z.string().datetime({ offset: true }),
      })
      .strict(),
    // Route IDs are owned by ApiV1RouteRegistry. Keeping a literal union here
    // would be a second route registry that silently drifts as routes change.
    operations: z
      .array(
        z
          .object({
            id: z.string().min(1),
            method: z.enum(["GET", "POST"]),
            path: z.string().min(1),
          })
          .strict(),
      )
      .min(1),
    links: z.object({ overview: z.string().min(1) }).strict(),
  })
  .strict();
export type AnalyticsSchemaData = z.infer<typeof AnalyticsSchemaDataSchema>;
export const AnalyticsSchemaResponseSchema = apiV1SuccessEnvelopeSchema(
  AnalyticsSchemaDataSchema,
);
export const SavedFilterPageResponseSchema = apiV1SuccessEnvelopeSchema(
  SavedFilterPageSchema,
);
export const SavedFilterDefinitionResponseSchema = apiV1SuccessEnvelopeSchema(
  SavedFilterDefinitionSchema,
);
