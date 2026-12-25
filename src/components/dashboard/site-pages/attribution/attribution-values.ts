import { useCallback } from "react";

import {
  type CategoryPresentation,
  presentCategory,
} from "@/components/dashboard/custom-dashboards/category-labels";
import {
  plainPresentation,
  revenueDimensionLabels,
  useRevenueValuePresentation,
} from "@/components/dashboard/site-pages/revenue/revenue-labels";
import type { AdPlatformId } from "@/lib/analytics/traffic-channel-rules";
import type { AttributionDimension } from "@/lib/attribution/report";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";

export type Dimensions = readonly [
  AttributionDimension,
  ...AttributionDimension[],
];

/** The tabs of a table that shows one dimension at a time. */
export function dimensionTabs(
  [first, ...rest]: Dimensions,
  messages: AppMessages,
) {
  const names = {
    ...revenueDimensionLabels(messages),
    ...messages.attribution.dimensions,
  };
  const tab = (value: AttributionDimension) => ({
    value,
    label: names[value],
    columnLabel: names[value],
  });
  return [tab(first), ...rest.map(tab)] as const;
}

/** Shows a value like the other pages do. "" means that it is empty. */
export function useValuePresentation(
  dimension: AttributionDimension,
  locale: Locale,
  messages: AppMessages,
): (value: string) => CategoryPresentation {
  const shared =
    dimension === "referrer_site"
      ? "referrer"
      : dimension === "channel" ||
          dimension === "referrer" ||
          dimension === "country" ||
          dimension === "device"
        ? dimension
        : null;
  const present = useRevenueValuePresentation(
    shared ?? "campaign",
    locale,
    messages,
  );
  return useCallback(
    (value: string) => {
      if (shared) return present(value);
      if (dimension === "landing")
        return presentCategory("path", value, locale, messages);
      if (dimension === "platform")
        return plainPresentation(
          messages.attribution.platforms[(value as AdPlatformId) || "none"],
        );
      return plainPresentation(value || messages.campaigns.notSet);
    },
    [dimension, locale, messages, present, shared],
  );
}
