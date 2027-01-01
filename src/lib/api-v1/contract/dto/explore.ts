import { z } from "zod";

import { eventTargetFromKey } from "@/lib/edge/analytics/contract/event-identity";
import { isReportingTimeZone } from "@/lib/edge/analytics/contract/helpers";
import { EventTargetInputSchema } from "@/lib/edge/analytics/contract/operations/events";
import {
  CanvasExploreEventParamsSchema,
  ExploreEventParamsSchema,
  ExploreSessionParamsSchema,
  ExploreVisitorParamsSchema,
  ExploreVisitParamsSchema,
  OBSERVED_SESSION_VIEW_BANDS,
  OBSERVED_VISITOR_SESSION_BANDS,
  SCOPED_SITE_RANKING_MAX_SITES,
  SCOPED_VISIT_DISTINCT_METRICS,
  SCOPED_VISIT_HOURLY_MAX_BUCKETS,
} from "@/lib/edge/analytics/contract/operations/explore";
import { DEFAULT_FILTER_LIMITS } from "@/lib/filter-contract/filters";

import {
  AbsoluteTimeRangeDtoSchema,
  AnalyticsTimeRangeInputDtoSchema,
  SiteAnalyticsQueryBaseDtoSchema,
} from "./analytics";
import { publicRule } from "./public-rule";

export const SiteExploreQueryDtoSchema = z.discriminatedUnion("source", [
  ExploreEventParamsSchema.safeExtend(SiteAnalyticsQueryBaseDtoSchema.shape),
  ExploreVisitParamsSchema.safeExtend(SiteAnalyticsQueryBaseDtoSchema.shape),
  ExploreSessionParamsSchema.safeExtend(SiteAnalyticsQueryBaseDtoSchema.shape),
  ExploreVisitorParamsSchema.safeExtend(SiteAnalyticsQueryBaseDtoSchema.shape),
]);

export type SiteExploreQueryDto = z.infer<typeof SiteExploreQueryDtoSchema>;
/** What a card's query becomes. Not a public request: only the server builds
 * it, from a config that was already checked. */
export const CanvasExploreQueryDtoSchema = z.discriminatedUnion("source", [
  CanvasExploreEventParamsSchema.safeExtend(
    SiteAnalyticsQueryBaseDtoSchema.shape,
  ),
  ExploreVisitParamsSchema.safeExtend(SiteAnalyticsQueryBaseDtoSchema.shape),
  ExploreSessionParamsSchema.safeExtend(SiteAnalyticsQueryBaseDtoSchema.shape),
  ExploreVisitorParamsSchema.safeExtend(SiteAnalyticsQueryBaseDtoSchema.shape),
]);
export type CanvasExploreQueryDto = z.infer<typeof CanvasExploreQueryDtoSchema>;

/** Only canonical unfiltered raw Visit scalars; not Session or Visitor facts. */
const scopedRawScalar = {
  shape: "scalar",
  provenance: "raw",
  precision: "exact",
  filters: false,
  comparison: false,
} as const;
const scopedVisitScalar = {
  ...scopedRawScalar,
  source: "visit",
  grain: "visit",
} as const;
const scopedVisitViews = {
  ...scopedVisitScalar,
  id: "visit.views",
  metric: "views",
  label: "Views",
  semanticType: "visit-count",
  additiveAcrossTime: true,
} as const;
const scopedVisitSessions = {
  ...scopedVisitScalar,
  id: "visit.sessions",
  metric: "sessions",
  label: "Sum of unique sessions per site",
  semanticType: SCOPED_VISIT_DISTINCT_METRICS.sessions,
  additiveAcrossTime: false,
} as const;
const scopedVisitVisitors = {
  ...scopedVisitScalar,
  id: "visit.site_local_visitors",
  metric: "visitors",
  label: "Sum of unique visitors per site",
  semanticType: SCOPED_VISIT_DISTINCT_METRICS.visitors,
  additiveAcrossTime: false,
} as const;
const scopedEventCount = {
  ...scopedRawScalar,
  id: "event.count",
  source: "event",
  grain: "event",
  metric: "events",
  label: "Occurrences of one named event",
  semanticType: "named-event-observation-count",
  additiveAcrossTime: true,
  eventKeyRequired: true,
} as const;
const scopedSiteRanking = {
  shape: "ranking",
  dimension: "site",
  additiveAcrossTime: false,
  maxSites: SCOPED_SITE_RANKING_MAX_SITES,
  zeroCountRows: false,
} as const;
const scopedVisitSiteRanking = {
  ...scopedVisitScalar,
  ...scopedSiteRanking,
  id: "visit.views_by_site",
  metric: "views",
  order: "views-desc-site-id-asc",
  label: "Views ranked by site",
  semanticType: "visit-count-by-stable-site",
} as const;
const scopedEventSiteRanking = {
  ...scopedEventCount,
  ...scopedSiteRanking,
  id: "event.count_by_site",
  order: "events-desc-site-id-asc",
  label: "Occurrences of one named event ranked by site",
  semanticType: "named-event-observation-count-by-stable-site",
} as const;
const scopedVisitHourly = {
  ...scopedVisitScalar,
  id: "visit.views_by_hour",
  shape: "series",
  metric: "views",
  dimension: "visitedAt",
  granularity: "hour",
  bucketKey: "utc",
  timeZoneRequired: true,
  missingBuckets: "omitted",
  maxBuckets: SCOPED_VISIT_HOURLY_MAX_BUCKETS,
  label: "Views by reporting hour",
  semanticType: "visit-count-by-reporting-hour",
  additiveAcrossTime: true,
} as const;
const scopedEventHourly = {
  ...scopedVisitHourly,
  ...scopedEventCount,
  id: "event.count_by_hour",
  shape: "series",
  dimension: "occurredAt",
  label: "Occurrences of one named event by reporting hour",
  semanticType: "named-event-observation-count-by-reporting-hour",
} as const;
const scopedPageObservations = {
  field: "page.path",
  operator: "eq",
  normalization: "trim",
  comparison: "case-sensitive",
  stage: "before-entity-grouping",
  candidateBudget: "all-report-pages",
} as const;
const scopedObservedSessionHistogram = {
  ...scopedRawScalar,
  id: "session.observed_views_histogram",
  shape: "histogram",
  source: "visit",
  grain: "session",
  metric: "observedViews",
  label: "Observed views per session",
  semanticType: "observed-view-distribution-by-site-local-session",
  additiveAcrossTime: false,
  evidence: "report-only",
  outsideReport: "unknown",
  pageObservations: scopedPageObservations,
  bands: OBSERVED_SESSION_VIEW_BANDS,
} as const;
const scopedObservedVisitorHistogram = {
  ...scopedObservedSessionHistogram,
  id: "visitor.observed_sessions_histogram",
  grain: "visitor",
  metric: "observedDistinctSessions",
  label: "Observed distinct session keys per visitor",
  semanticType:
    "observed-session-membership-distribution-by-site-local-visitor",
  additiveAcrossVisitors: false,
  bands: OBSERVED_VISITOR_SESSION_BANDS,
} as const;
const scopedPageEventConversion = {
  ...scopedRawScalar,
  id: "visitor.page_event_conversion",
  shape: "conversion",
  source: "visit+event",
  grain: "visitor",
  metric: "convertedPageVisitors",
  label: "Observed Page visitors with the selected event",
  semanticType: "site-local-page-event-visitor-intersection",
  additiveAcrossTime: false,
  eventKeyRequired: true,
  evidence: "report-only",
  sequence: "not-required",
} as const;
export const SCOPED_EXPLORE_CAPABILITIES = {
  [scopedVisitViews.id]: scopedVisitViews,
  [scopedVisitSessions.id]: scopedVisitSessions,
  [scopedVisitVisitors.id]: scopedVisitVisitors,
  [scopedEventCount.id]: scopedEventCount,
  [scopedVisitSiteRanking.id]: scopedVisitSiteRanking,
  [scopedVisitHourly.id]: scopedVisitHourly,
  [scopedEventHourly.id]: scopedEventHourly,
  [scopedEventSiteRanking.id]: scopedEventSiteRanking,
  [scopedObservedSessionHistogram.id]: scopedObservedSessionHistogram,
  [scopedObservedVisitorHistogram.id]: scopedObservedVisitorHistogram,
  [scopedPageEventConversion.id]: scopedPageEventConversion,
} as const;
type ScopedExploreCapability =
  (typeof SCOPED_EXPLORE_CAPABILITIES)[keyof typeof SCOPED_EXPLORE_CAPABILITIES];
const sharedCapabilityFields = {
  provenance: z.literal(scopedVisitScalar.provenance),
  precision: z.literal(scopedVisitScalar.precision),
  filters: z.literal(scopedVisitScalar.filters),
  comparison: z.literal(scopedVisitScalar.comparison),
};
function capabilitySchema<const T extends ScopedExploreCapability>(value: T) {
  return z.strictObject({
    ...sharedCapabilityFields,
    id: z.literal(value.id),
    shape: z.literal(value.shape),
    source: z.literal(value.source),
    grain: z.literal(value.grain),
    metric: z.literal(value.metric),
    label: z.literal(value.label),
    semanticType: z.literal(value.semanticType),
    additiveAcrossTime: z
      .literal(value.additiveAcrossTime)
      .describe(
        "Whether to sum this metric across non-overlapping time buckets. Read one full window for distinct counts.",
      ),
  });
}
export const ScopedExploreScalarCapabilitySchema = z.discriminatedUnion("id", [
  capabilitySchema(scopedVisitViews),
  capabilitySchema(scopedVisitSessions),
  capabilitySchema(scopedVisitVisitors),
  capabilitySchema(scopedEventCount).extend({
    eventKeyRequired: z.literal(scopedEventCount.eventKeyRequired),
  }),
]);
const sharedRankingSchema = {
  shape: z.literal(scopedSiteRanking.shape),
  dimension: z.literal(scopedSiteRanking.dimension),
  maxSites: z.literal(scopedSiteRanking.maxSites),
  zeroCountRows: z.literal(scopedSiteRanking.zeroCountRows),
};
export const ScopedVisitSiteRankingCapabilitySchema = capabilitySchema(
  scopedVisitSiteRanking,
).extend({
  ...sharedRankingSchema,
  id: z.literal(scopedVisitSiteRanking.id),
  order: z.literal(scopedVisitSiteRanking.order),
});
export const ScopedEventSiteRankingCapabilitySchema = capabilitySchema(
  scopedEventSiteRanking,
).extend({
  ...sharedRankingSchema,
  id: z.literal(scopedEventSiteRanking.id),
  order: z.literal(scopedEventSiteRanking.order),
  eventKeyRequired: z.literal(scopedEventSiteRanking.eventKeyRequired),
});
export const ScopedVisitHourlyCapabilitySchema = capabilitySchema(
  scopedVisitHourly,
).extend({
  id: z.literal(scopedVisitHourly.id),
  shape: z.literal(scopedVisitHourly.shape),
  dimension: z.literal(scopedVisitHourly.dimension),
  granularity: z.literal(scopedVisitHourly.granularity),
  bucketKey: z.literal(scopedVisitHourly.bucketKey),
  timeZoneRequired: z.literal(scopedVisitHourly.timeZoneRequired),
  missingBuckets: z.literal(scopedVisitHourly.missingBuckets),
  maxBuckets: z.literal(scopedVisitHourly.maxBuckets),
});
export const ScopedEventHourlyCapabilitySchema = capabilitySchema(
  scopedEventHourly,
).extend({
  eventKeyRequired: z.literal(true),
  id: z.literal(scopedEventHourly.id),
  shape: z.literal(scopedEventHourly.shape),
  dimension: z.literal(scopedEventHourly.dimension),
  granularity: z.literal(scopedEventHourly.granularity),
  bucketKey: z.literal(scopedEventHourly.bucketKey),
  timeZoneRequired: z.literal(scopedEventHourly.timeZoneRequired),
  missingBuckets: z.literal(scopedEventHourly.missingBuckets),
  maxBuckets: z.literal(scopedEventHourly.maxBuckets),
});
const scopedPageObservationsCapabilitySchema = z.strictObject({
  field: z.literal(scopedPageObservations.field),
  operator: z.literal(scopedPageObservations.operator),
  normalization: z.literal(scopedPageObservations.normalization),
  comparison: z.literal(scopedPageObservations.comparison),
  stage: z.literal(scopedPageObservations.stage),
  candidateBudget: z.literal(scopedPageObservations.candidateBudget),
});
export const ScopedObservedSessionHistogramCapabilitySchema = capabilitySchema(
  scopedObservedSessionHistogram,
).extend({
  evidence: z.literal("report-only"),
  outsideReport: z.literal("unknown"),
  pageObservations: scopedPageObservationsCapabilitySchema,
  bands: z.strictObject({
    one: z.strictObject({
      min: z.literal(OBSERVED_SESSION_VIEW_BANDS.one.min),
      max: z.literal(OBSERVED_SESSION_VIEW_BANDS.one.max),
    }),
    two: z.strictObject({
      min: z.literal(OBSERVED_SESSION_VIEW_BANDS.two.min),
      max: z.literal(OBSERVED_SESSION_VIEW_BANDS.two.max),
    }),
    threeToFive: z.strictObject({
      min: z.literal(OBSERVED_SESSION_VIEW_BANDS.threeToFive.min),
      max: z.literal(OBSERVED_SESSION_VIEW_BANDS.threeToFive.max),
    }),
    sixPlus: z.strictObject({
      min: z.literal(OBSERVED_SESSION_VIEW_BANDS.sixPlus.min),
      max: z.literal(OBSERVED_SESSION_VIEW_BANDS.sixPlus.max),
    }),
  }),
});
export const ScopedObservedVisitorHistogramCapabilitySchema = capabilitySchema(
  scopedObservedVisitorHistogram,
).extend({
  evidence: z.literal("report-only"),
  outsideReport: z.literal("unknown"),
  pageObservations: scopedPageObservationsCapabilitySchema,
  additiveAcrossVisitors: z.literal(false),
  bands: z.strictObject({
    zero: z.strictObject({
      min: z.literal(OBSERVED_VISITOR_SESSION_BANDS.zero.min),
      max: z.literal(OBSERVED_VISITOR_SESSION_BANDS.zero.max),
    }),
    one: z.strictObject({
      min: z.literal(OBSERVED_VISITOR_SESSION_BANDS.one.min),
      max: z.literal(OBSERVED_VISITOR_SESSION_BANDS.one.max),
    }),
    two: z.strictObject({
      min: z.literal(OBSERVED_VISITOR_SESSION_BANDS.two.min),
      max: z.literal(OBSERVED_VISITOR_SESSION_BANDS.two.max),
    }),
    threePlus: z.strictObject({
      min: z.literal(OBSERVED_VISITOR_SESSION_BANDS.threePlus.min),
      max: z.literal(OBSERVED_VISITOR_SESSION_BANDS.threePlus.max),
    }),
  }),
});
export const ScopedPageEventConversionCapabilitySchema = capabilitySchema(
  scopedPageEventConversion,
).extend({
  eventKeyRequired: z.literal(true),
  evidence: z.literal("report-only"),
  sequence: z.literal("not-required"),
});
export const ScopedExploreCapabilitySchema = z.discriminatedUnion("id", [
  ScopedExploreScalarCapabilitySchema,
  ScopedVisitSiteRankingCapabilitySchema,
  ScopedVisitHourlyCapabilitySchema,
  ScopedEventHourlyCapabilitySchema,
  ScopedEventSiteRankingCapabilitySchema,
  ScopedObservedSessionHistogramCapabilitySchema,
  ScopedObservedVisitorHistogramCapabilitySchema,
  ScopedPageEventConversionCapabilitySchema,
]);
export const SCOPED_EXPLORE_SUBJECT_TYPES = ["site", "sites", "team"] as const;
const scopedSiteId = z.string().min(1).max(120);
export const ScopedExploreSubjectSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("site"), siteId: scopedSiteId }),
  z.strictObject({
    type: z.literal("sites"),
    siteIds: z
      .array(scopedSiteId)
      .min(2)
      .max(50)
      .refine(
        (ids) => new Set(ids).size === ids.length,
        publicRule("Choose between 2 and 50 distinct sites."),
      ),
  }),
  z.strictObject({ type: z.literal("team") }),
]);
export function scopedExploreEventTarget(key: string) {
  const parsed = EventTargetInputSchema.safeParse(eventTargetFromKey(key));
  return parsed.success ? parsed.data : null;
}

const scopedExploreTimeRange = AnalyticsTimeRangeInputDtoSchema.describe(
  "Half-open raw report window, up to 90 days. Execution also checks actual fact volume.",
);
const scopedHourlyTimeRange = AbsoluteTimeRangeDtoSchema.extend({
  kind: z.literal("absolute"),
  timeZone: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .refine(
      (zone) => !/^[+-]/.test(zone) && isReportingTimeZone(zone),
      publicRule(
        "Use an explicit IANA time zone, such as America/New_York or UTC.",
      ),
    ),
}).describe(
  "Half-open absolute window of at most 100 complete reporting-hour buckets.",
);
const scopedPageObservationsQuery = z
  .strictObject({
    field: z.literal(scopedPageObservations.field),
    operator: z.literal(scopedPageObservations.operator),
    value: z.string().max(DEFAULT_FILTER_LIMITS.maxValueLength),
  })
  .describe(
    "Optional, histogram-only. Match one case-sensitive page.path equality after trimming. Only matching report Pages contribute to an entity's observed counts; all report Pages still count against the execution budget. This is not a session or visitor eligibility condition.",
  );
export type ScopedPageObservations = z.output<
  typeof scopedPageObservationsQuery
>;
const scopedEventKey = z
  .string()
  .max(262)
  .refine(
    (key) => scopedExploreEventTarget(key) !== null,
    publicRule("Use one custom:<name> or system:<registered name> key."),
  )
  .describe(
    "One exact namespaced key: custom:<name> or system:<registered name>.",
  );
const scopedExploreQuery = z.discriminatedUnion("capability", [
  z.strictObject({
    capability: z.enum([
      scopedVisitViews.id,
      scopedVisitSessions.id,
      scopedVisitVisitors.id,
      scopedVisitSiteRanking.id,
    ]),
    timeRange: scopedExploreTimeRange,
  }),
  z.strictObject({
    capability: z.enum([
      scopedObservedSessionHistogram.id,
      scopedObservedVisitorHistogram.id,
    ]),
    timeRange: scopedExploreTimeRange,
    pageObservations: scopedPageObservationsQuery.optional(),
  }),
  z.strictObject({
    capability: z.literal(scopedVisitHourly.id),
    timeRange: scopedHourlyTimeRange,
  }),
  z.strictObject({
    capability: z.literal(scopedEventHourly.id),
    eventKey: scopedEventKey,
    timeRange: scopedHourlyTimeRange,
  }),
  z.strictObject({
    capability: z.enum([
      scopedEventCount.id,
      scopedEventSiteRanking.id,
      scopedPageEventConversion.id,
    ]),
    eventKey: scopedEventKey,
    timeRange: scopedExploreTimeRange,
  }),
]);
export const ScopedExploreExecutionRequestSchema = z.strictObject({
  mode: z.enum(["validate", "explain", "execute"]),
  subject: ScopedExploreSubjectSchema,
  query: scopedExploreQuery,
});
export const ScopedExploreRequestSchema = z.discriminatedUnion("mode", [
  z.strictObject({
    mode: z.literal("discover"),
    subject: ScopedExploreSubjectSchema,
  }),
  ScopedExploreExecutionRequestSchema,
]);
export type ScopedExploreRequest = z.output<typeof ScopedExploreRequestSchema>;
