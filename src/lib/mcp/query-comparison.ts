import type { projectAttributionReport } from "@/lib/attribution/results";
import { comparisonMetricDelta } from "@/lib/edge/analytics/contract/comparison-metrics";
import type { projectSessionPaths } from "@/lib/session-paths/results";

type AttributionData = ReturnType<typeof projectAttributionReport>["data"];
type AttributionGroup = AttributionData["groups"][number];
type GoalCounts = {
  readonly total: number;
  readonly converted: number;
  readonly conversionRate: number;
};
interface GoalData {
  readonly summary: {
    readonly sessions: GoalCounts;
    readonly visitors: GoalCounts;
  };
}

const goalChange = (current: GoalCounts, reference: GoalCounts) => ({
  total: comparisonMetricDelta(current.total, reference.total),
  converted: comparisonMetricDelta(current.converted, reference.converted),
  // Without anyone to convert there is no rate, which is not a rate of zero.
  conversionRate: comparisonMetricDelta(
    current.total ? current.conversionRate : null,
    reference.total ? reference.conversionRate : null,
  ),
});

const AMOUNTS = ["grossMinor", "refundsMinor", "netMinor"] as const;
/** Minor units are text, as they can be beyond the exact range of a number. */
function amountChange(current: string, reference: string) {
  const absolute = BigInt(current) - BigInt(reference);
  return {
    absolute: String(absolute),
    relative: comparisonMetricDelta(Number(current), Number(reference))
      .relative,
  };
}

/** A currency can be on one side only, which is then compared with nothing. */
function attributionChange(
  current: AttributionData,
  reference: AttributionData,
) {
  const currencyOf = (group: AttributionGroup) =>
    "currency" in group ? group.currency : null;
  const both = [...current.groups, ...reference.groups];
  return {
    visitors: comparisonMetricDelta(current.visitors, reference.visitors),
    groups: [...new Set(both.map(currencyOf))].map((currency) => {
      const side = ({ groups, visitors }: AttributionData) => {
        const group = groups.find((entry) => currencyOf(entry) === currency);
        return {
          group,
          conversions: group?.conversions ?? 0,
          convertedVisitors: group?.convertedVisitors ?? 0,
          conversionRate: group ? group.conversionRate : visitors ? 0 : null,
          attributed: group?.attributed ?? 0,
        };
      };
      const [a, b] = [side(current), side(reference)];
      const delta = (
        key:
          "conversions" | "convertedVisitors" | "conversionRate" | "attributed",
      ) => comparisonMetricDelta(a[key], b[key]);
      const amount = (group: AttributionGroup | undefined, key: string) =>
        (group as Record<string, unknown> | undefined)?.[key] as
          string | undefined;
      return {
        ...(currency === null ? {} : { currency }),
        conversions: delta("conversions"),
        convertedVisitors: delta("convertedVisitors"),
        conversionRate: delta("conversionRate"),
        attributed: delta("attributed"),
        ...Object.fromEntries(
          currency === null
            ? []
            : AMOUNTS.map((key) => [
                key,
                amountChange(
                  amount(a.group, key) ?? "0",
                  amount(b.group, key) ?? "0",
                ),
              ]),
        ),
      };
    }),
  };
}

type RevenueAmounts = Record<(typeof AMOUNTS)[number], string> & {
  readonly orders: number;
};
type RevenueCurrency = RevenueAmounts & {
  readonly currency: string;
  readonly averageOrderValueMinor?: string | null;
  readonly buyers?: number;
  readonly conversionRate?: number | null;
  readonly items?: readonly (RevenueAmounts & { readonly value: string })[];
  readonly other?: RevenueAmounts | null;
  readonly unknown?: RevenueAmounts | null;
};
interface RevenueData {
  readonly visitors?: number | null;
  readonly currencies: readonly RevenueCurrency[];
}

const NO_REVENUE: RevenueAmounts = {
  grossMinor: "0",
  refundsMinor: "0",
  netMinor: "0",
  orders: 0,
};
const revenueDelta = (
  current: RevenueAmounts = NO_REVENUE,
  reference: RevenueAmounts = NO_REVENUE,
) => ({
  ...Object.fromEntries(
    AMOUNTS.map((key) => [key, amountChange(current[key], reference[key])]),
  ),
  orders: comparisonMetricDelta(current.orders, reference.orders),
});

/** The values that both sides know; one beyond a limit is not one without orders. */
function revenueValueChanges(
  current: RevenueCurrency | undefined,
  reference: RevenueCurrency | undefined,
) {
  const values = new Set(
    [current, reference].flatMap(
      (side) => side?.items?.map(({ value }) => value) ?? [],
    ),
  );
  return [...values].map((value) => {
    const [a, b] = [current, reference].map((side) => {
      const row = side?.items?.find((item) => item.value === value);
      return row ?? (side?.other ? null : NO_REVENUE);
    });
    return { value, change: a && b ? revenueDelta(a, b) : null };
  });
}

function revenueChange(current: RevenueData, reference: RevenueData) {
  const codes = new Set(
    [...current.currencies, ...reference.currencies].map(
      ({ currency }) => currency,
    ),
  );
  const rate = ({ visitors }: RevenueData, entry?: RevenueCurrency) =>
    entry ? entry.conversionRate! : visitors ? 0 : null;
  return {
    ...(current.visitors === undefined
      ? {}
      : {
          visitors: comparisonMetricDelta(
            current.visitors,
            reference.visitors ?? null,
          ),
        }),
    currencies: [...codes].map((currency) => {
      const [a, b] = [current, reference].map(({ currencies }) =>
        currencies.find((entry) => entry.currency === currency),
      );
      if ((a ?? b)?.items)
        return { currency, items: revenueValueChanges(a, b) };
      return {
        currency,
        ...revenueDelta(a, b),
        ...((a ?? b)?.buyers === undefined
          ? {}
          : {
              averageOrderValueMinor:
                a?.averageOrderValueMinor && b?.averageOrderValueMinor
                  ? amountChange(
                      a.averageOrderValueMinor,
                      b.averageOrderValueMinor,
                    )
                  : null,
              buyers: comparisonMetricDelta(a?.buyers ?? 0, b?.buyers ?? 0),
              conversionRate: comparisonMetricDelta(
                rate(current, a),
                rate(reference, b),
              ),
            }),
      };
    }),
  };
}

type SessionPathData = Omit<ReturnType<typeof projectSessionPaths>, "flows">;
const SESSION_PATH_COUNTS = [
  "totalSessions",
  "startedSessions",
  "sessions",
  "averageSteps",
  "singleStepSessions",
  "twoStepSessions",
] as const;
/** Not of the paths: one that a side does not list can be in its other. */
const sessionPathChange = (
  current: SessionPathData,
  reference: SessionPathData,
) =>
  Object.fromEntries(
    SESSION_PATH_COUNTS.map((key) => [
      key,
      comparisonMetricDelta(current[key], reference[key]),
    ]),
  );

/**
 * Two results of the same query, one for each range. Values that one side
 * does not list can be outside its limit, so they are not compared.
 */
export function compareSeparateResults(current: unknown, reference: unknown) {
  const change =
    !current || !reference
      ? null // The goal does not exist, which meta reports.
      : "currencies" in (current as object)
        ? revenueChange(current as RevenueData, reference as RevenueData)
        : "groups" in (current as object)
          ? attributionChange(
              current as AttributionData,
              reference as AttributionData,
            )
          : "totalSessions" in (current as object)
            ? sessionPathChange(
                current as SessionPathData,
                reference as SessionPathData,
              )
            : {
                sessions: goalChange(
                  (current as GoalData).summary.sessions,
                  (reference as GoalData).summary.sessions,
                ),
                visitors: goalChange(
                  (current as GoalData).summary.visitors,
                  (reference as GoalData).summary.visitors,
                ),
              };
  return { current, reference, change };
}
