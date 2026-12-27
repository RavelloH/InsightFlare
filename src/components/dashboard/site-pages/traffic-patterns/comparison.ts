import type { MetricSummaryItem } from "@insightflare/ui/metric-summary-grid";

import type { AppMessages } from "@/lib/i18n/messages";
import { formatI18nTemplate } from "@/lib/i18n/template";
import type {
  HourWindow,
  TrafficProfile,
} from "@/lib/traffic-patterns/analysis";

import { hourLabel, type PatternFormats } from "./format";

export const hourRange = ({ start, hours }: HourWindow) =>
  `${hourLabel(start)} – ${hourLabel(start + hours)}`;

export const isPatterned = (profile: TrafficProfile) =>
  profile.tier === "weekly" || profile.tier === "daily";

/** The change of a share, in percentage points. */
function points(
  now: number,
  before: number,
  locale: string,
  template: string,
): MetricSummaryItem["change"] {
  // `|| 0` keeps a rounding remainder from reading as "-0".
  const value = Number(((now - before) * 100).toFixed(1)) || 0;
  return {
    value: formatI18nTemplate(template, {
      value: `${value > 0 ? "+" : ""}${value.toLocaleString(locale)}`,
    }),
    direction: value > 0 ? "up" : value < 0 ? "down" : "flat",
    tone: "neutral",
  };
}

function shareOfHours(profile: TrafficProfile, { start, hours }: HourWindow) {
  const total = profile.hours.reduce((sum, value) => sum + value, 0);
  let part = 0;
  for (let offset = 0; offset < hours; offset += 1) {
    part += profile.hours[(start + offset) % 24]!;
  }
  return total ? part / total : 0;
}

/**
 * Puts the other period next to the conclusions. A change is only given where
 * both periods can carry the conclusion.
 */
export function compareItems(
  items: readonly MetricSummaryItem[],
  {
    clock,
    referenceClock,
    profile,
    reference,
    label,
    locale,
    formats,
    labels,
  }: {
    readonly clock: TrafficProfile;
    readonly referenceClock: TrafficProfile;
    readonly profile: TrafficProfile;
    readonly reference: TrafficProfile;
    readonly label: string;
    readonly locale: string;
    readonly formats: PatternFormats;
    readonly labels: AppMessages["trafficPatterns"];
  },
): MetricSummaryItem[] {
  const unsure = (of: TrafficProfile) =>
    of.tier === "insufficient" ? labels.insufficient : labels.unclear;
  const detail = (value: string) =>
    formatI18nTemplate(labels.comparisonDetail, { label, value });
  return items.map((item) => {
    if (item.id === "busiest" || item.id === "quietest") {
      const key = item.id;
      if (!isPatterned(referenceClock))
        return { ...item, detail: detail(unsure(referenceClock)) };
      return {
        ...item,
        detail: detail(hourRange(referenceClock[key])),
        // How the share of the hours named above has moved.
        change: isPatterned(clock)
          ? points(
              clock[key].share,
              shareOfHours(referenceClock, clock[key]),
              locale,
              labels.percentagePoints,
            )
          : undefined,
      };
    }
    if (reference.tier === "insufficient")
      return { ...item, detail: detail(labels.insufficient) };
    if (item.id === "weekend") {
      const { higher } = reference.weekend;
      return {
        ...item,
        detail: detail(
          !higher
            ? labels.noDifference
            : higher === "weekend"
              ? labels.weekendHigher
              : labels.weekdayHigher,
        ),
      };
    }
    return {
      ...item,
      detail: detail(formats.percent(reference.burst.share)),
      change: points(
        profile.burst.share,
        reference.burst.share,
        locale,
        labels.percentagePoints,
      ),
    };
  });
}
