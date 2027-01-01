import { z } from "zod";

import { SUPPORTED_LOCALES } from "@/lib/i18n/config";

export const EXPLAIN_MAX_ROWS = 20;
export const EXPLAIN_MAX_METRICS = 6;
export const EXPLAIN_MAX_SERIES = 8;
export const EXPLAIN_MAX_POINTS = 800;
export const EXPLAIN_MAX_LABEL = 160;
export const AI_CHART_FEATURE = "chart_explanation";

const label = z.string().trim().min(1).max(EXPLAIN_MAX_LABEL);
const amount = z.number().finite();
const timestamp = z.number().int().min(0).max(8_640_000_000_000_000);
const rangeSchema = z
  .strictObject({ from: timestamp, to: timestamp })
  .refine((range) => range.from <= range.to);

const metricSchema = z.strictObject({
  label,
  /** Row values add up to a meaningful total, as page views do. */
  additive: z.boolean(),
});

const cellSchema = z.strictObject({
  value: amount,
  /** The value as the card shows it, when that is not the plain number. */
  text: z.string().trim().min(1).max(64).optional(),
  /** In the same unit as `value`. */
  previous: amount.optional(),
  previousText: z.string().trim().min(1).max(64).optional(),
});

/** Rows that collect visits without a real name. */
const rowKindSchema = z.enum(["direct", "unknown", "other"]);
export type ChartRowKind = z.infer<typeof rowKindSchema>;

/** What the card already shows. The server never reads analytics for this. */
export const ChartExplainInputSchema = z
  .strictObject({
    locale: z.enum(SUPPORTED_LOCALES),
    title: label,
    dimension: label.optional(),
    timeZone: z.string().min(1).max(64),
    period: rangeSchema,
    comparison: rangeSchema.optional(),
    filtered: z.boolean(),
    metrics: z.array(metricSchema).max(EXPLAIN_MAX_METRICS),
    rows: z
      .array(
        z.strictObject({
          label,
          kind: rowKindSchema.optional(),
          values: z.array(cellSchema).max(EXPLAIN_MAX_METRICS),
        }),
      )
      .max(EXPLAIN_MAX_ROWS),
    /** The card has more rows than the ones sent here. */
    truncated: z.boolean(),
    /** The rows name places, or addresses with personal data in them.
     * Taken for true when it is missing. */
    detailed: z.boolean().optional(),
    trend: z
      .strictObject({
        interval: z.enum(["minute", "hour", "day", "week", "month"]),
        series: z.array(metricSchema).min(1).max(EXPLAIN_MAX_SERIES),
        points: z
          .array(
            z.strictObject({
              at: timestamp,
              values: z.array(amount).max(EXPLAIN_MAX_SERIES),
            }),
          )
          .min(1)
          .max(EXPLAIN_MAX_POINTS),
        /** Totals of the comparison period, for additive series only. */
        previousTotals: z
          .array(amount.nullable())
          .max(EXPLAIN_MAX_SERIES)
          .optional(),
      })
      .optional(),
  })
  .refine(
    (input) =>
      input.rows.every((row) => row.values.length === input.metrics.length) &&
      (input.rows.length === 0 || input.metrics.length > 0),
  )
  .refine(
    ({ trend }) =>
      !trend ||
      (trend.points.every(
        (point) => point.values.length === trend.series.length,
      ) &&
        (!trend.previousTotals ||
          trend.previousTotals.length === trend.series.length)),
  )
  .refine((input) => input.rows.length > 0 || input.trend !== undefined);

export type ChartExplainInput = z.infer<typeof ChartExplainInputSchema>;

export type AiFailure =
  | "disabled"
  | "daily_limit"
  | "user_limit"
  | "provider_exhausted"
  | "timeout"
  | "failed"
  /** The answer quoted numbers that are not in the data. */
  | "unreliable";

/** `not_shared` is for what may not be sent to the connected model service. */
export type AssistFailure = AiFailure | "not_shared";

export type ChartExplainResult =
  | { status: "ok"; findings: string[] }
  | { status: "error"; reason: AssistFailure };

export interface ChartExplainStatus {
  available: boolean;
  /** Whether questions can be asked in a conversation. */
  conversations: boolean;
  /** False when charts with `detailed` rows cannot be explained. */
  detailed: boolean;
}
