import { comparisonMetricDelta } from "@/lib/edge/analytics/contract/comparison-metrics";

import type { projectAttributionReport } from "./attribution";

type AttributionData = ReturnType<typeof projectAttributionReport>;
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

/**
 * Two results of the same query, one for each range. The change covers totals
 * only: a value that one side does not list can be outside its limit.
 */
export function compareSeparateResults(current: unknown, reference: unknown) {
  const change =
    !current || !reference
      ? null // The goal does not exist, which meta reports.
      : "groups" in (current as object)
        ? attributionChange(
            current as AttributionData,
            reference as AttributionData,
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
