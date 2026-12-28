import { z } from "zod";

import { ANALYSIS_PRESET_LIMITS } from "@/lib/custom-dashboards/presets/analyses";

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

const eventKeys = z
  .array(z.string().min(1).max(255))
  .max(ANALYSIS_PRESET_LIMITS.eventTargets);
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
  z.strictObject({ kind: z.literal("events"), eventKeys: eventKeys.min(1) }),
]);
