import { z } from "zod";

import {
  ExploreEventParamsSchema,
  ExploreVisitParamsSchema,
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

/** A closed, subject-aware Explore capability, separate from the shipped
 * general single-site DTO. More capabilities can be deliberately registered
 * here after provider, policy and discovery parity, not inferred by keys. */
export const SCOPED_VISIT_VIEWS = "visit.views";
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
  capability: z.literal(SCOPED_VISIT_VIEWS),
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
