import {
  type DashboardCardV2,
  type DashboardConfigV2,
} from "@/lib/custom-dashboards/contract/config-v2";
import {
  getCanvasPreset,
  type PresetId,
} from "@/lib/custom-dashboards/contract/visualization-v2";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";

import type { useCanvasCardData } from "./canvas-card";
import { canvasValueLabel } from "./canvas-editor-copy";
import { isEligible, NUMERIC_TYPES } from "./canvas-editor-model";
import type { SourceCatalog } from "./source-catalog";

/**
 * A title from the card's first data, used while the title field is empty
 * and saved with the card, e.g. "Views · Time".
 */
export function suggestedTitle(
  card: DashboardCardV2,
  messages: AppMessages,
  locale: Locale,
) {
  const query = card.queries[0];
  if (!query) return "";
  if (query.label) return query.label;
  if (query.kind !== "explore") {
    const labels: Readonly<Record<string, string | undefined>> =
      messages.customDashboards.definitions;
    return labels[query.definitionId] ?? "";
  }
  const definition = query.definition;
  const measures = definition.measures.map((measure) =>
    measure.operation === "metric"
      ? canvasValueLabel(measure.metric, locale)
      : measure.operation === "count"
        ? canvasValueLabel(measure.entity, locale)
        : canvasValueLabel(measure.operation, locale),
  );
  const dimensions = definition.dimensions.map(({ field }) =>
    "field" in field
      ? canvasValueLabel(field.field, locale)
      : canvasValueLabel("property", locale),
  );
  return [measures.join(" / "), ...dimensions]
    .filter(Boolean)
    .join(" · ")
    .slice(0, 120);
}

/** The site a new query starts on: the one the dashboard already uses most. */
export function preferredSite(
  config: DashboardConfigV2,
  catalog: SourceCatalog,
) {
  const counts = new Map<string, number>();
  for (const card of config.cards)
    for (const query of card.queries)
      if (query.source.type === "site")
        counts.set(
          query.source.siteId,
          (counts.get(query.source.siteId) ?? 0) + 1,
        );
  const used = [...counts.entries()]
    .filter(([id]) => catalog.sites.some((site) => site.id === id))
    .sort((a, b) => b[1] - a[1])[0]?.[0];
  return used ?? catalog.sites[0]?.id ?? "";
}

export function recommendedPresets(
  datasets: readonly NonNullable<
    ReturnType<typeof useCanvasCardData>["data"]
  >["datasets"][number][],
): PresetId[] {
  const found = datasets.flatMap<PresetId>((dataset) => {
    if (dataset.metadata.completeness !== "complete") return [];
    if (dataset.kind === "funnel") return ["funnel"];
    if (dataset.kind === "cohort") return ["retention"];
    const dimensionCount = dataset.columns.filter(
      (column) => column.role === "dimension",
    ).length;
    const candidates = [
      "line",
      "area",
      "time-bar",
      "category-bar",
      "ranking",
      "donut",
      "table",
      "metric",
      "metric-list",
      "scatter",
      "heatmap",
      "geo-map",
    ] as const;
    const hasTime = dataset.columns.some(
      (column) => column.role === "dimension" && column.type === "instant",
    );
    const hasCategory = dataset.columns.some(
      (column) => column.role === "dimension" && column.type !== "instant",
    );
    const timeCharts: readonly string[] = ["line", "area", "time-bar"];
    const categoryCharts: readonly string[] = [
      "category-bar",
      "ranking",
      "donut",
      "geo-map",
    ];
    return candidates.filter((id) => {
      const chart = getCanvasPreset(id);
      if (!chart) return false;
      if (timeCharts.includes(id) && !hasTime) return false;
      if (categoryCharts.includes(id) && !hasCategory) return false;
      if (
        (id === "metric" || id === "metric-list") &&
        dimensionCount > 0 &&
        !dataset.totals
      )
        return false;
      if (
        id === "scatter" &&
        dataset.columns.filter((column) => NUMERIC_TYPES.has(column.type))
          .length < 2
      )
        return false;
      if (id === "heatmap" && dimensionCount < 2) return false;
      if (
        chart.requiresAdditivePartition &&
        (!dataset.totals ||
          !dataset.columns.some((column) => column.additivity === "additive"))
      )
        return false;
      return Object.values(chart.roles).every(
        (role) =>
          dataset.columns.filter((column) => isEligible(role, column)).length >=
          role.min,
      );
    });
  });
  return [...new Set(found)].slice(0, 6);
}
