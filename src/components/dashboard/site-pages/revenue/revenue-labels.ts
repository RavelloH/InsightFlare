import { useCallback } from "react";

import { presentCategory } from "@/components/dashboard/custom-dashboards/category-labels";
import type { CanvasValueDisplay } from "@/lib/custom-dashboards/contract/visualization-v2";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
import type { RevenueDimension } from "@/lib/revenue/report";

import { revenueKindLabel } from "./revenue-kinds";

/** Categories that the analysis pages already label. */
const CATEGORY: Partial<Record<RevenueDimension, CanvasValueDisplay>> = {
  channel: "channel",
  referrer: "domain",
  country: "country",
  device: "device",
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
    utmSource: revenue.utmSource,
    utmMedium: revenue.utmMedium,
    utmContent: revenue.utmContent,
    utmTerm: revenue.utmTerm,
    entryPage: revenue.entryPage,
    purchasePage: revenue.purchasePage,
    hostname: revenue.hostname,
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
  return useCallback(
    (value: string | null) => {
      if (value === null) return plainPresentation(labels.unattributed);
      if (dimension === "kind")
        return plainPresentation(revenueKindLabel(labels, value));
      if (dimension === "campaign")
        return plainPresentation(value || labels.noCampaign);
      return presentCategory(
        CATEGORY[dimension] ?? "plain",
        value,
        locale,
        messages,
      );
    },
    [dimension, labels, locale, messages],
  );
}
