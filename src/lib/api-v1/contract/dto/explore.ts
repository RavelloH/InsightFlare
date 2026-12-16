import { z } from "zod";

import {
  ExploreEventParamsSchema,
  ExploreVisitParamsSchema,
} from "@/lib/edge/analytics/contract/operations/explore";

import { SiteAnalyticsQueryBaseDtoSchema } from "./analytics";

export const SiteExploreQueryDtoSchema = z.discriminatedUnion("source", [
  ExploreEventParamsSchema.safeExtend(SiteAnalyticsQueryBaseDtoSchema.shape),
  ExploreVisitParamsSchema.safeExtend(SiteAnalyticsQueryBaseDtoSchema.shape),
]);

export type SiteExploreQueryDto = z.infer<typeof SiteExploreQueryDtoSchema>;
