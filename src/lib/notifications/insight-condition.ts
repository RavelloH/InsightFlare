import {
  INSIGHT_CATEGORIES,
  INSIGHT_CATEGORY_FAMILIES,
  type InsightCategory,
} from "@/lib/insights/api";
import type { InsightChangeKind } from "@/lib/insights/lifecycle";

/**
 * What can happen to an insight that a rule tells about. `live` ones are sent
 * as soon as they are seen, all others at the time of the rule.
 */
export const INSIGHT_MOMENTS = ["live", "new", "bigger", "recovered"] as const;
export type InsightMoment = (typeof INSIGHT_MOMENTS)[number];
/** `up` is a change for the better, `down` one for the worse. */
export const INSIGHT_DIRECTIONS = ["both", "up", "down"] as const;
export type InsightDirectionChoice = (typeof INSIGHT_DIRECTIONS)[number];

/**
 * Categories are listed one by one, so ones that are added later are not
 * switched on in rules that nobody has looked at since.
 */
export interface InsightRuleCondition {
  readonly check: "insight";
  readonly categories: readonly InsightCategory[];
  readonly direction: InsightDirectionChoice;
  readonly importantOnly: boolean;
  readonly moments: readonly InsightMoment[];
}

/** Older versions saved insight rules as health rules. */
export const isInsightRule = (
  type: string,
  condition: Record<string, unknown>,
): boolean =>
  type === "insight" || (type === "health" && condition.check === "insight");

/** Always in the same order; null when nothing would ever match. */
export function readInsightCondition(
  raw: Record<string, unknown>,
): InsightRuleCondition | null {
  const chosen = <Value extends string>(
    values: readonly Value[],
    input: unknown,
  ) => values.filter((value) => Array.isArray(input) && input.includes(value));
  const categories = chosen(INSIGHT_CATEGORIES, raw.categories);
  const moments = chosen(INSIGHT_MOMENTS, raw.moments);
  const direction = INSIGHT_DIRECTIONS.find((value) => value === raw.direction);
  return categories.length > 0 && moments.length > 0 && direction
    ? {
        check: "insight",
        categories,
        direction,
        importantOnly: raw.importantOnly === true,
        moments,
      }
    : null;
}

export const insightConditionFamilies = ({
  categories,
}: InsightRuleCondition): string[] =>
  categories.flatMap((category) => INSIGHT_CATEGORY_FAMILIES[category]);

/** That one is seen again or has become usual is not worth a message. */
export function insightConditionKinds({
  moments,
  importantOnly,
}: InsightRuleCondition): InsightChangeKind[] {
  const isNew = moments.includes("new");
  const isBigger = moments.includes("bigger");
  return [
    ...(isNew ? (["new"] as const) : []),
    ...(isBigger ? (["bigger", "cause"] as const) : []),
    // For someone who only wants important ones, this is when it starts.
    ...(isBigger || (isNew && importantOnly) ? (["important"] as const) : []),
    ...(moments.includes("recovered") ? (["recovered"] as const) : []),
  ];
}

/** What is told at once, and that it is over for who wants to know that. */
export const insightLiveKinds = ({
  moments,
}: InsightRuleCondition): InsightChangeKind[] =>
  moments.includes("live")
    ? ["live", ...(moments.includes("recovered") ? (["ended"] as const) : [])]
    : [];
