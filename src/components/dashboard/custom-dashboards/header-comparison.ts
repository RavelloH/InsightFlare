import { useMemo } from "react";

import { useLiveSearchParams } from "@/lib/dashboard/client/history";
import { parseDashboardComparisonSearchParams } from "@/lib/dashboard/filter-state";
import type { AppMessages } from "@/lib/i18n/messages";

/** Amber is reserved for the comparison side, as on the analysis pages. */
export const COMPARISON_COLOR = "var(--color-chart-secondary)";

/**
 * Whether the header's Compare control is on, and how to name its series.
 * Each binding resolves the actual comparison window and filter for its own
 * context (see useScalarSeries).
 */
export function useHeaderComparison(messages: AppMessages): {
  readonly active: boolean;
  readonly label: string;
} {
  const searchParams = useLiveSearchParams();
  const searchKey = searchParams.toString();
  return useMemo(() => {
    const state = parseDashboardComparisonSearchParams(
      new URLSearchParams(searchKey),
    );
    return {
      active: state.mode !== undefined,
      label:
        state.mode === "previous" && !state.filterDocument.root
          ? messages.dashboardHeader.previousPeriod
          : messages.dashboardHeader.compareButton,
    };
  }, [messages, searchKey]);
}
