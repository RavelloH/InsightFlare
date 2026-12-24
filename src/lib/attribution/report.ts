import { currencyExponent } from "@insightflare/sdk-core/currencies";

import type { RevenueReporting } from "@/lib/revenue/report";

/**
 * Attribution page data. A touch is the start of a session of the visitor who
 * converted, at most `lookback` days before the conversion. Every model hands
 * out each conversion and its amounts exactly once, so all of them add up to
 * the same totals.
 */

export const ATTRIBUTION_MODELS = [
  "last_non_direct",
  "last",
  "first",
  "linear",
] as const;
export type AttributionModel = (typeof ATTRIBUTION_MODELS)[number];

export const ATTRIBUTION_DIMENSIONS = [
  "channel",
  "referrer",
  "landing",
  "campaign",
  "source",
  "medium",
  "term",
  "content",
] as const;
export type AttributionDimension = (typeof ATTRIBUTION_DIMENSIONS)[number];

export const ATTRIBUTION_LOOKBACKS = [7, 30, 90] as const;
export type AttributionLookback = (typeof ATTRIBUTION_LOOKBACKS)[number];
export const DEFAULT_ATTRIBUTION_LOOKBACK: AttributionLookback = 30;

/**
 * What counts as a conversion: each order, or each visitor who views a page,
 * triggers an event or reaches a goal, at the first time in the window.
 */
export type AttributionConversion =
  | { readonly kind: "purchase" }
  | { readonly kind: "event"; readonly eventKey: string }
  | { readonly kind: "page"; readonly path: string }
  | { readonly kind: "goal"; readonly goalId: string };

/** `purchase`, `event:<event key>`, `page:<path>` or `goal:<id>`, else null. */
export function parseAttributionConversion(
  value: string,
): AttributionConversion | null {
  if (value === "purchase") return { kind: "purchase" };
  const split = value.indexOf(":");
  const rest = value.slice(split + 1);
  if (split < 0 || !rest) return null;
  const kind = value.slice(0, split);
  if (kind === "goal") return { kind, goalId: rest };
  if (kind === "page")
    return rest.startsWith("/") ? { kind, path: rest } : null;
  return kind === "event" && /^(?:custom|system):./su.test(rest)
    ? { kind, eventKey: rest }
    : null;
}

export interface AttributionCredit {
  /** Not a whole number if a model shares conversions between touches. */
  readonly conversions: number;
  readonly grossMinor: string;
  /** All refunds of the orders until now, credited like the orders. */
  readonly refundsMinor: string;
  readonly netMinor: string;
}

export interface AttributionRow {
  /** Null if no session of the visitor is known; "" if the value is empty. */
  readonly value: string | null;
  readonly models: Readonly<Record<AttributionModel, AttributionCredit>>;
}

export interface AttributionGroup {
  /** Null for conversions without an amount. */
  readonly currency: string | null;
  readonly exponent: number | null;
  readonly conversions: number;
  readonly visitors: number;
  /** Conversions with at least one touch. */
  readonly attributed: number;
  readonly grossMinor: string;
  readonly refundsMinor: string;
  readonly netMinor: string;
  /** Averages over the attributed conversions. */
  readonly averageTouches: number | null;
  /** From the first touch to the conversion. */
  readonly averageDelayMs: number | null;
  /** Most conversions first; the row without a touch comes last. */
  readonly items: readonly AttributionRow[];
  /** The values that did not fit, added up. */
  readonly other: (AttributionRow & { readonly values: number }) | null;
}

export interface AttributionReport {
  /** Null for conversions without an amount. */
  readonly reporting: RevenueReporting | null;
  /** One per currency, most conversions first. */
  readonly groups: readonly AttributionGroup[];
}

/** Credits of one value, already added up. */
export interface AttributionValueCredits {
  readonly currency: string | null;
  readonly value: string | null;
  readonly models: Readonly<
    Record<
      AttributionModel,
      {
        readonly conversions: number;
        readonly gross: bigint;
        readonly refunds: bigint;
      }
    >
  >;
}

export interface AttributionTotals {
  readonly currency: string | null;
  readonly conversions: number;
  readonly visitors: number;
  readonly attributed: number;
  readonly gross: bigint;
  readonly refunds: bigint;
  /** Sums over the attributed conversions. */
  readonly touches: number;
  readonly delayMs: number;
}

const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

function creditsOf(rows: readonly AttributionValueCredits[]) {
  return Object.fromEntries(
    ATTRIBUTION_MODELS.map((model) => {
      let conversions = 0;
      let gross = 0n;
      let refunds = 0n;
      for (const { models } of rows) {
        conversions += models[model].conversions;
        gross += models[model].gross;
        refunds += models[model].refunds;
      }
      return [
        model,
        {
          // Shares such as 1/3 do not add up exactly.
          conversions: Math.round(conversions * 1e6) / 1e6,
          grossMinor: gross.toString(),
          refundsMinor: refunds.toString(),
          netMinor: (gross - refunds).toString(),
        },
      ];
    }),
  ) as Record<AttributionModel, AttributionCredit>;
}

const weight = ({ models }: AttributionValueCredits) =>
  Math.max(...ATTRIBUTION_MODELS.map((model) => models[model].conversions));

export function buildAttributionReport(
  totals: readonly AttributionTotals[],
  credits: readonly AttributionValueCredits[],
  reporting: RevenueReporting | null,
  limit: number,
): AttributionReport {
  return {
    reporting,
    groups: [...totals]
      .sort(
        (a, b) =>
          b.conversions - a.conversions ||
          byText(a.currency ?? "", b.currency ?? ""),
      )
      .map((total): AttributionGroup => {
        const own = credits.filter((row) => row.currency === total.currency);
        const unknown = own.filter((row) => row.value === null);
        const known = own
          .filter((row) => row.value !== null)
          .sort((a, b) => weight(b) - weight(a) || byText(a.value!, b.value!));
        const rest = known.slice(limit);
        return {
          currency: total.currency,
          exponent:
            total.currency === null ? null : currencyExponent(total.currency),
          conversions: total.conversions,
          visitors: total.visitors,
          attributed: total.attributed,
          grossMinor: total.gross.toString(),
          refundsMinor: total.refunds.toString(),
          netMinor: (total.gross - total.refunds).toString(),
          averageTouches: total.attributed
            ? total.touches / total.attributed
            : null,
          averageDelayMs: total.attributed
            ? total.delayMs / total.attributed
            : null,
          items: [...known.slice(0, limit), ...unknown].map((row) => ({
            value: row.value,
            models: creditsOf([row]),
          })),
          other: rest.length
            ? { value: null, models: creditsOf(rest), values: rest.length }
            : null,
        };
      }),
  };
}
