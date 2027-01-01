import type { DashboardConfigV2 } from "@/lib/custom-dashboards/contract/config-v2";
import {
  type AnalysisCard,
  assembleAnalysis,
} from "@/lib/custom-dashboards/presets/analyses";

/** An analysis of these cards, or null when they cannot be built. Each card
 * keeps the size it reads well at. */
export function analysisOfCards(
  siteId: string,
  cards: readonly AnalysisCard[],
): DashboardConfigV2 | null {
  const built = assembleAnalysis({ type: "site", siteId }, cards, undefined);
  return built.ok ? built.config : null;
}
