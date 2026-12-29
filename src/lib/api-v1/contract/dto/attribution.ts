import { z } from "zod";

import {
  ATTRIBUTION_COUNTINGS,
  ATTRIBUTION_DIMENSIONS,
  ATTRIBUTION_LOOKBACKS,
  ATTRIBUTION_MODELS,
  DEFAULT_ATTRIBUTION_COUNTING,
  DEFAULT_ATTRIBUTION_LOOKBACK,
} from "@/lib/attribution/report";
import { eventTargetFromKey } from "@/lib/edge/analytics/contract/event-identity";

import {
  oneRevenueCurrency,
  revenueCurrencyShape,
  SiteAnalyticsQueryBaseDtoSchema,
} from "./analytics";
import { publicRule } from "./public-rule";

export const AttributionConversionDtoSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("purchase"),
    includeRenewals: z.boolean().default(false),
  }),
  z.strictObject({
    kind: z.literal("event"),
    eventKey: z
      .string()
      .max(200)
      .refine(
        (key) => Boolean(eventTargetFromKey(key)),
        publicRule(
          "Use custom:<name> or system:<registered name>",
          "invalid event key",
        ),
      ),
  }),
  z.strictObject({
    kind: z.literal("page"),
    path: z.string().startsWith("/").max(2048),
  }),
  z.strictObject({
    kind: z.literal("goal"),
    goalId: z.string().min(1).max(120),
  }),
  z.strictObject({
    kind: z.literal("filter"),
    expression: z.string().trim().min(1).max(16_384),
  }),
]);

export const attributionShape = {
  conversion: AttributionConversionDtoSchema,
  dimension: z.enum(ATTRIBUTION_DIMENSIONS).default("channel"),
  counting: z.enum(ATTRIBUTION_COUNTINGS).default(DEFAULT_ATTRIBUTION_COUNTING),
  lookbackDays: z
    .literal([...ATTRIBUTION_LOOKBACKS])
    .default(DEFAULT_ATTRIBUTION_LOOKBACK),
  ...revenueCurrencyShape,
};
export const attributionReportShape = {
  models: z
    .array(z.enum(ATTRIBUTION_MODELS))
    .min(1)
    .max(ATTRIBUTION_MODELS.length)
    .refine(
      (models) => new Set(models).size === models.length,
      publicRule("Use each model once", "duplicate models"),
    )
    .default([ATTRIBUTION_MODELS[0]]),
  creditedTo: z
    .strictObject({
      dimension: z.enum(ATTRIBUTION_DIMENSIONS),
      value: z.string().max(4000),
    })
    .optional(),
};

/** Only orders have an amount that can be selected or converted. */
export const hasCurrencyWithoutOrders = ({
  conversion,
  currency,
  convertTo,
}: {
  readonly conversion: { readonly kind: string };
  readonly currency?: string;
  readonly convertTo?: string;
}) =>
  conversion.kind !== "purchase" &&
  (currency !== undefined || convertTo !== undefined);
const currencyOfOrders = [
  (input: Parameters<typeof hasCurrencyWithoutOrders>[0]) =>
    !hasCurrencyWithoutOrders(input),
  {
    path: ["conversion"],
    ...publicRule(
      "currency and convertTo are only for the conversion purchase",
    ),
  },
] satisfies [unknown, unknown];

const SiteAttributionQueryDtoSchema = SiteAnalyticsQueryBaseDtoSchema.extend({
  ...attributionShape,
  limit: z.number().int().min(1).max(200).default(20),
}).strict();
export const SiteAttributionReportQueryDtoSchema =
  SiteAttributionQueryDtoSchema.extend(attributionReportShape)
    .strict()
    .refine(...oneRevenueCurrency)
    .refine(...currencyOfOrders);
export const SiteAttributionPathsQueryDtoSchema =
  SiteAttributionQueryDtoSchema.refine(...oneRevenueCurrency).refine(
    ...currencyOfOrders,
  );
