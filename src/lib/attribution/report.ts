import { currencyExponent } from "@insightflare/sdk-core/currencies";

import type { VisitorIdentity } from "@/lib/dashboard/visitor-identity";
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
  /** The referrer with all domains of a known site in one. */
  "referrer_site",
  "referrer",
  "platform",
  "landing",
  "source",
  "medium",
  "campaign",
  "term",
  "content",
  "country",
  "device",
] as const;
export type AttributionDimension = (typeof ATTRIBUTION_DIMENSIONS)[number];

export const ATTRIBUTION_LOOKBACKS = [7, 30, 90] as const;
export type AttributionLookback = (typeof ATTRIBUTION_LOOKBACKS)[number];
export const DEFAULT_ATTRIBUTION_LOOKBACK: AttributionLookback = 30;

/** How often one visitor can convert. Orders always count one by one. */
export const ATTRIBUTION_COUNTINGS = ["visitor", "session", "every"] as const;
export type AttributionCounting = (typeof ATTRIBUTION_COUNTINGS)[number];
export const DEFAULT_ATTRIBUTION_COUNTING: AttributionCounting = "visitor";

/**
 * What counts as a conversion: an order, an event, the view of a page, or
 * whatever a goal or a condition of the same kind selects.
 */
export type AttributionConversion =
  | { readonly kind: "purchase" }
  | { readonly kind: "event"; readonly eventKey: string }
  | { readonly kind: "page"; readonly path: string }
  | { readonly kind: "goal"; readonly goalId: string }
  | { readonly kind: "filter"; readonly filterDsl: string };

/** `purchase`, `event:<event key>`, `page:<path>`, `goal:<id>` or
 * `filter:<condition>`, else null. The condition itself is not checked. */
export function parseAttributionConversion(
  value: string,
): AttributionConversion | null {
  if (value === "purchase") return { kind: "purchase" };
  const split = value.indexOf(":");
  const rest = value.slice(split + 1);
  if (split < 0 || !rest) return null;
  const kind = value.slice(0, split);
  if (kind === "goal") return { kind, goalId: rest };
  if (kind === "filter") return rest.trim() ? { kind, filterDsl: rest } : null;
  if (kind === "page")
    return rest.startsWith("/") ? { kind, path: rest } : null;
  return kind === "event" && /^(?:custom|system):./su.test(rest)
    ? { kind, eventKey: rest }
    : null;
}

/** The sessions with this value of a dimension; "" if it is empty. */
export interface AttributionMatch {
  readonly dimension: AttributionDimension;
  readonly value: string;
}

/** `<dimension>:<value>`, else null. */
export function parseAttributionMatch(value: string): AttributionMatch | null {
  const split = value.indexOf(":");
  const dimension = ATTRIBUTION_DIMENSIONS.find(
    (item) => item === value.slice(0, Math.max(split, 0)),
  );
  return dimension && value.length <= 4096
    ? { dimension, value: value.slice(split + 1) }
    : null;
}

export const formatAttributionMatch = ({
  dimension,
  value,
}: AttributionMatch): string => `${dimension}:${value}`;

export interface AttributionCredit {
  /** Not a whole number if a model shares conversions between touches. */
  readonly conversions: number;
  readonly grossMinor: string;
  /** All refunds of the orders until now, credited like the orders. */
  readonly refundsMinor: string;
  readonly netMinor: string;
}

/** What a value is credited with in one bucket. */
export interface AttributionPoint {
  readonly bucket: number;
  /** Leaves out models without any credit. */
  readonly models: Readonly<
    Partial<
      Record<
        AttributionModel,
        Pick<AttributionCredit, "conversions" | "grossMinor">
      >
    >
  >;
}

export interface AttributionRow {
  /** Null if no session of the visitor is known; "" if the value is empty. */
  readonly value: string | null;
  readonly models: Readonly<Record<AttributionModel, AttributionCredit>>;
  /** Only in a report with a trend; leaves out empty buckets. */
  readonly points?: readonly AttributionPoint[];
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
  /** Most conversions first; the row without a touch comes last. Holds the
   * largest values by conversions, by gross and by net, under any model. In a
   * report about the credits of some sessions, only those credits, while the
   * totals above still cover all conversions. */
  readonly items: readonly AttributionRow[];
  /** The values that did not fit, added up. */
  readonly other: (AttributionRow & { readonly values: number }) | null;
}

export interface AttributionReport {
  /** Added by the dashboard. */
  readonly visitorIdentity?: VisitorIdentity;
  /** Null for conversions without an amount. */
  readonly reporting: RevenueReporting | null;
  /** One per currency, most conversions first. */
  readonly groups: readonly AttributionGroup[];
  readonly trend?: AttributionTrend;
  /** As in the trend, for a report that asks only for them. */
  readonly visitors?: number | null;
}

/** Read once for the page, not for each of its tables. */
export interface AttributionTrend {
  /** Start of each bucket. */
  readonly timestamps: readonly number[];
  /** All visitors under the filter; null if they cannot be compared. */
  readonly visitors: number | null;
}

/** Credits of one value in one bucket, already added up. */
export interface AttributionValueCredits {
  readonly currency: string | null;
  readonly value: string | null;
  readonly bucket: number;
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

/** Rows by one of their values, in the order of their first occurrence. */
function groupBy<Row, Key>(
  rows: readonly Row[],
  read: (row: Row) => Key,
): Map<Key, Row[]> {
  const groups = new Map<Key, Row[]>();
  for (const row of rows) {
    const key = read(row);
    const own = groups.get(key);
    if (own) own.push(row);
    else groups.set(key, [row]);
  }
  return groups;
}

function creditsOf(
  rows: readonly AttributionValueCredits[],
): Record<AttributionModel, AttributionCredit> {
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

/** The most that any model credits, which only serves to order values. */
function sizesOf(members: readonly AttributionValueCredits[]) {
  const credits = Object.values(creditsOf(members));
  const most = (read: (credit: AttributionCredit) => string | number) =>
    Math.max(...credits.map((credit) => Number(read(credit))));
  return {
    conversions: most((credit) => credit.conversions),
    gross: most((credit) => credit.grossMinor),
    net: most((credit) => credit.netMinor),
  };
}

const pointsOf = (
  rows: readonly AttributionValueCredits[],
): AttributionPoint[] =>
  [...groupBy(rows, ({ bucket }) => bucket)]
    .sort(([a], [b]) => a - b)
    .map(([bucket, members]) => ({
      bucket,
      models: Object.fromEntries(
        Object.entries(creditsOf(members)).flatMap(
          ([model, { conversions, grossMinor }]) =>
            conversions ? [[model, { conversions, grossMinor }]] : [],
        ),
      ),
    }));

export function buildAttributionReport(
  totals: readonly AttributionTotals[],
  credits: readonly AttributionValueCredits[],
  reporting: RevenueReporting | null,
  limit: number,
  trend?: AttributionTrend,
  models?: readonly AttributionModel[],
): AttributionReport {
  const scopedModels = models?.length ? models : null;
  const row = (
    value: string | null,
    members: readonly AttributionValueCredits[],
  ): AttributionRow => ({
    value,
    models: creditsOf(members),
    ...(trend && { points: pointsOf(members) }),
  });
  return {
    reporting,
    ...(trend && { trend }),
    groups: [...totals]
      .sort(
        (a, b) =>
          b.conversions - a.conversions ||
          byText(a.currency ?? "", b.currency ?? ""),
      )
      .map((total): AttributionGroup => {
        const values = groupBy(
          credits.filter((credit) => credit.currency === total.currency),
          (credit) => credit.value,
        );
        const unknown = values.get(null);
        let keptItems: {
          readonly value: string;
          readonly members: readonly AttributionValueCredits[];
        }[];
        let rest: {
          readonly value: string;
          readonly members: readonly AttributionValueCredits[];
        }[];
        if (scopedModels) {
          const primaryModel = scopedModels[0]!;
          const ranked = [...values]
            .flatMap(([value, members]) => {
              if (value === null) return [];
              const modelCredits = creditsOf(members);
              const maxConversions = Math.max(
                ...scopedModels.map((model) => modelCredits[model].conversions),
              );
              if (maxConversions <= 0) return [];
              return [
                {
                  value,
                  members,
                  primary: modelCredits[primaryModel].conversions,
                  maxConversions,
                },
              ];
            })
            .sort(
              (a, b) =>
                b.primary - a.primary ||
                b.maxConversions - a.maxConversions ||
                byText(a.value, b.value),
            );
          keptItems = ranked.slice(0, limit);
          rest = ranked.slice(limit);
        } else {
          const known = [...values].flatMap(([value, members]) =>
            value === null ? [] : [{ value, members, sizes: sizesOf(members) }],
          );
          const largest = (["net", "gross", "conversions"] as const).map(
            (key) =>
              [...known].sort(
                (a, b) =>
                  b.sizes[key] - a.sizes[key] || byText(a.value, b.value),
              ),
          );
          const byConversions = largest.at(-1)!;
          // Without an amount, an order by it would only be an order by name.
          const kept = new Set(
            (["net", "gross", "conversions"] as const).flatMap((key, index) =>
              largest[index]!.slice(0, limit).filter(
                (item) => item.sizes[key] > 0,
              ),
            ),
          );
          keptItems = byConversions.filter((item) => kept.has(item));
          rest = byConversions.filter((item) => !kept.has(item));
        }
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
          items: [
            ...keptItems.map(({ value, members }) => row(value, members)),
            ...(unknown ? [row(null, unknown)] : []),
          ],
          other: rest.length
            ? {
                ...row(
                  null,
                  rest.flatMap(({ members }) => members),
                ),
                values: rest.length,
              }
            : null,
        };
      }),
  };
}
