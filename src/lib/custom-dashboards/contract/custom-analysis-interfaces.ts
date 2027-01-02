import { z } from "zod";

import { AnalyticsTimeRangeInputDtoSchema } from "@/lib/api-v1/contract/dto/analytics";
import { ANALYSIS_PRESET_LIMITS } from "@/lib/custom-dashboards/presets/analyses";
import { eventTargetFromKey } from "@/lib/edge/analytics/contract/event-identity";
import { EventTargetInputSchema } from "@/lib/edge/analytics/contract/operations/events";

import {
  createCustomAnalysisSchema,
  customAnalysisIdSchema,
  customAnalysisVersionSchema,
} from "./custom-analysis";
import {
  canvasCardSelectionSchema,
  previewCanvasCardSchema,
} from "./resource-v2";

export const customAnalysisCardIds = z
  .array(z.string().min(1).max(64))
  .min(1)
  .max(4)
  .refine((ids) => new Set(ids).size === ids.length, "Duplicate card IDs");
export const customAnalysisCardReadSchema = canvasCardSelectionSchema.extend({
  cardIds: customAnalysisCardIds,
});
export const customAnalysisDraftReadSchema = previewCanvasCardSchema.extend({
  cardIds: customAnalysisCardIds,
});

export const analysisEventKey = z
  .string()
  .min(1)
  .max(255)
  .refine(
    (key) => EventTargetInputSchema.safeParse(eventTargetFromKey(key)).success,
  );
const eventKeys = z
  .array(analysisEventKey)
  .max(ANALYSIS_PRESET_LIMITS.eventTargets)
  .refine((keys) => new Set(keys).size === keys.length, "Duplicate event keys");
export const prepareCustomAnalysisSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("preset"),
    preset: z.string().min(1).max(64),
    eventKeys,
    values: z
      .record(
        z.string().min(1).max(64),
        z.union([z.string().max(512), z.number().finite()]),
      )
      .optional(),
  }),
  z.strictObject({
    kind: z.literal("events"),
    eventKeys: eventKeys.min(1),
    timeRange: AnalyticsTimeRangeInputDtoSchema.optional(),
  }),
]);

export const guidedFieldsSchema = z.strictObject({
  eventKey: analysisEventKey,
  timeRange: AnalyticsTimeRangeInputDtoSchema,
});

export const generationCatalogSchema = z.array(
  z.strictObject({
    eventKey: z.string(),
    status: z.enum([
      "available",
      "empty",
      "permission_denied",
      "budget_exceeded",
      "unavailable",
    ]),
    fields: z.number().int().nonnegative(),
    truncated: z.boolean(),
  }),
);

export const mcpCreateCustomAnalysisSchema = z.union([
  createCustomAnalysisSchema.extend({
    preview: customAnalysisCardReadSchema.optional(),
  }),
  createCustomAnalysisSchema.omit({ config: true }).extend({
    prepare: prepareCustomAnalysisSchema,
    preview: customAnalysisCardReadSchema.optional(),
  }),
  createCustomAnalysisSchema.pick({ name: true }).extend({
    copyFrom: z.strictObject({
      id: customAnalysisIdSchema,
      version: customAnalysisVersionSchema,
    }),
  }),
]);
