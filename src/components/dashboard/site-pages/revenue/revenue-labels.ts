import { useCallback } from "react";

import { useCategoryPresentation } from "@/components/dashboard/custom-dashboards/category-labels";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
import type { RevenueDimension } from "@/lib/revenue/report";

import { revenueKindLabel } from "./revenue-kinds";

/** Categories that the analysis pages already label. */
const CATEGORY: Partial<Record<RevenueDimension, string>> = {
  channel: "source.channel",
  referrer: "source.domain",
  country: "geo.country",
  device: "client.deviceType",
};

export const plainPresentation = (label: string) => ({
  label,
  icon: null,
  mono: false,
});

export function revenueDimensionLabels({
  overview,
  revenue,
}: AppMessages): Readonly<Record<RevenueDimension, string>> {
  return {
    channel: overview.channelTab,
    referrer: overview.sourceTab,
    campaign: revenue.campaign,
    country: revenue.country,
    device: revenue.device,
    kind: revenue.kind,
  };
}

/** Label of a breakdown value; null stands for orders without the data. */
export function useRevenueValuePresentation(
  dimension: RevenueDimension,
  locale: Locale,
  messages: AppMessages,
) {
  const labels = messages.revenue;
  const category = useCategoryPresentation(
    CATEGORY[dimension],
    locale,
    messages,
  );
  return useCallback(
    (value: string | null) => {
      if (value === null) return plainPresentation(labels.unattributed);
      if (dimension === "kind")
        return plainPresentation(revenueKindLabel(labels, value));
      if (dimension === "campaign")
        return plainPresentation(value || labels.noCampaign);
      return category(value);
    },
    [category, dimension, labels],
  );
}
