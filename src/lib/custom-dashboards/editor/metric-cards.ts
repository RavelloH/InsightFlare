import type { DashboardConfigV2 } from "@/lib/custom-dashboards/contract/config-v2";
import {
  type AnalysisCard,
  assembleAnalysis,
} from "@/lib/custom-dashboards/presets/analyses";
import { fillRows } from "@/lib/custom-dashboards/presets/guided";

/** An analysis of these cards, or null when they cannot be built. */
export function analysisOfCards(
  siteId: string,
  cards: readonly AnalysisCard[],
): DashboardConfigV2 | null {
  const built = assembleAnalysis({ type: "site", siteId }, cards, undefined);
  return built.ok
    ? {
        ...built.config,
        layout: {
          ...built.config.layout,
          items: fillRows(built.config.layout.items),
        },
      }
    : null;
}
