import { z } from "zod";

import type { PageResult } from "@/lib/pagination";

import { dashboardConfigV2Schema } from "./config-v2";

export const CUSTOM_ANALYSIS_KIND = "custom_analysis";

const name = z.string().trim().min(1).max(120);
const description = z.string().trim().max(500);
export const customAnalysisIdSchema = z.string().min(1).max(120);
export const customAnalysisVersionSchema = z.string().regex(/^[a-f0-9]{64}$/);

export const createCustomAnalysisSchema = z.strictObject({
  name,
  description: description.default(""),
  config: dashboardConfigV2Schema,
});

export const updateCustomAnalysisSchema = z
  .strictObject({
    name: name.optional(),
    description: description.optional(),
    config: dashboardConfigV2Schema.optional(),
  })
  .refine((input) => Object.values(input).some((value) => value !== undefined));

export const copyCustomAnalysisSchema = z.strictObject({ name });
export const listCustomAnalysesSchema = z.strictObject({
  search: z.string().trim().max(120).default(""),
  sort: z.enum(["recent", "name"]).default("recent"),
  limit: z.number().int().min(1).max(100).default(30),
  cursor: z.string().optional(),
});

export type CustomAnalysisSummary = {
  readonly id: string;
  readonly siteId: string;
  readonly name: string;
  readonly description: string;
  readonly updatedAt: number;
};

export type CustomAnalysisDetail = CustomAnalysisSummary & {
  readonly config: z.output<typeof dashboardConfigV2Schema>;
  readonly configVersion: 2;
  readonly version: string;
  readonly createdAt: number;
  readonly canEdit: boolean;
};

export type CustomAnalysisList = PageResult<CustomAnalysisSummary> & {
  readonly canCreate: boolean;
};
