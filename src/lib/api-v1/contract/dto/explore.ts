import { z } from "zod";

import {
  ExploreEventParamsSchema,
  ExploreVisitParamsSchema,
  SCOPED_VISIT_DISTINCT_METRICS,
} from "@/lib/edge/analytics/contract/operations/explore";

import {
  AnalyticsTimeRangeInputDtoSchema,
  SiteAnalyticsQueryBaseDtoSchema,
} from "./analytics";

export const SiteExploreQueryDtoSchema = z.discriminatedUnion("source", [
  ExploreEventParamsSchema.safeExtend(SiteAnalyticsQueryBaseDtoSchema.shape),
  ExploreVisitParamsSchema.safeExtend(SiteAnalyticsQueryBaseDtoSchema.shape),
]);

export type SiteExploreQueryDto = z.infer<typeof SiteExploreQueryDtoSchema>;

/** Only canonical unfiltered raw Visit scalars; not Session or Visitor facts. */
const scopedVisitScalar = {
  source: "visit",
  grain: "visit",
  shape: "scalar",
  provenance: "raw",
  precision: "exact",
  filters: false,
  comparison: false,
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
export const SCOPED_EXPLORE_CAPABILITIES = {
  [scopedVisitViews.id]: scopedVisitViews,
  [scopedVisitSessions.id]: scopedVisitSessions,
  [scopedVisitVisitors.id]: scopedVisitVisitors,
} as const;
type ScopedExploreCapability =
  (typeof SCOPED_EXPLORE_CAPABILITIES)[keyof typeof SCOPED_EXPLORE_CAPABILITIES];
const sharedCapabilityFields = {
  source: z.literal(scopedVisitScalar.source),
  grain: z.literal(scopedVisitScalar.grain),
  shape: z.literal(scopedVisitScalar.shape),
  provenance: z.literal(scopedVisitScalar.provenance),
  precision: z.literal(scopedVisitScalar.precision),
  filters: z.literal(scopedVisitScalar.filters),
  comparison: z.literal(scopedVisitScalar.comparison),
};
function capabilitySchema<const T extends ScopedExploreCapability>(value: T) {
  return z.strictObject({
    ...sharedCapabilityFields,
    id: z.literal(value.id),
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
export const ScopedExploreCapabilitySchema = z.discriminatedUnion("id", [
  capabilitySchema(scopedVisitViews),
  capabilitySchema(scopedVisitSessions),
  capabilitySchema(scopedVisitVisitors),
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
      .refine((ids) => new Set(ids).size === ids.length, {
        message: "Choose between 2 and 50 distinct sites.",
      }),
  }),
  z.strictObject({ type: z.literal("team") }),
]);
const scopedExploreQuery = z.strictObject({
  capability: z.enum([
    scopedVisitViews.id,
    scopedVisitSessions.id,
    scopedVisitVisitors.id,
  ]),
  timeRange: AnalyticsTimeRangeInputDtoSchema.describe(
    "Half-open raw Visit report window, up to 90 days. Execution also checks the actual volume of Visit facts.",
  ),
});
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
