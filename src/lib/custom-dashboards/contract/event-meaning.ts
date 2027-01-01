import { z } from "zod";

import {
  KEPT_KINDS,
  MEANING_LIMITS,
} from "@/lib/custom-dashboards/generator/meaning";
import { personalText } from "@/lib/custom-dashboards/presets/examples";

import { analysisEventKey } from "./custom-analysis-interfaces";

const text = z.string().min(1).max(MEANING_LIMITS.text);
const questionId = text.regex(
  new RegExp(`^(object|carrier|(${KEPT_KINDS.join("|")}):/.*)$`, "s"),
);
const keptAnswer = z.strictObject({
  values: z
    .array(text.refine((value) => !personalText(value)))
    .min(1)
    .max(MEANING_LIMITS.values),
  types: z
    .array(z.tuple([text, z.string().min(1).max(16)]))
    .max(MEANING_LIMITS.values),
  seen: z.array(z.string().regex(/^[a-z\d]{1,8}$/)).max(MEANING_LIMITS.seen),
});

export const eventMeaningSchema = z.record(questionId, keptAnswer);
export const saveEventMeaningSchema = z.strictObject({
  eventKey: analysisEventKey,
  change: z.record(questionId, keptAnswer.nullable()).refine((change) => {
    const { length } = Object.keys(change);
    return length > 0 && length <= MEANING_LIMITS.answers;
  }),
});
