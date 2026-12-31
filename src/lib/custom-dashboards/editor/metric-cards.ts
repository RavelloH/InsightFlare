import type { DashboardConfigV2 } from "@/lib/custom-dashboards/contract/config-v2";
import {
  BASE_LAYOUT_COLUMNS,
  type LayoutColumnCount,
} from "@/lib/custom-dashboards/contract/sizes";
import {
  type AnalysisCard,
  assembleAnalysis,
} from "@/lib/custom-dashboards/presets/analyses";

import { putCanvasCard } from "./canvas-draft";

/**
 * An analysis with further cards at its end, whose ids are their own, or null
 * when the cards cannot be built. Without an analysis, one of only them.
 */
export function withMetricCards(
  siteId: string,
  config: DashboardConfigV2 | null,
  cards: readonly AnalysisCard[],
  columns: LayoutColumnCount = BASE_LAYOUT_COLUMNS,
): DashboardConfigV2 | null {
  if (!cards.length) return config;
  const built = assembleAnalysis({ type: "site", siteId }, cards, undefined);
  if (!built.ok) return null;
  return config
    ? built.config.layout.items.reduce(
        (merged, { cardId, size }) =>
          putCanvasCard(
            merged,
            built.config.cards.find((card) => card.id === cardId)!,
            size,
            columns,
          ),
        config,
      )
    : built.config;
}
