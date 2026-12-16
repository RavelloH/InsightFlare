import type {
  DashboardCard,
  DataSource,
} from "@/lib/custom-dashboards/contract/config";
import type { DashboardCardV2 } from "@/lib/custom-dashboards/contract/config-v2";
import type { AppMessages } from "@/lib/i18n/messages";

import { definitionLabel } from "./format";

export function legacyCanvasSourceLabels(
  card: DashboardCardV2,
  legacy: DashboardCard | null | undefined,
  label: ((source: DataSource) => string) | undefined,
) {
  if (
    !label ||
    (legacy?.visualization.type !== "category-bar" &&
      legacy?.visualization.type !== "time-series")
  )
    return undefined;
  return Object.fromEntries(
    card.queries.map((query) => [query.id, query.label || label(query.source)]),
  );
}

export function legacyCanvasDefaultTitle(
  card: DashboardCard | null | undefined,
  messages: AppMessages,
): string {
  if (!card || card.title) return card?.title ?? "";
  const {
    definitions,
    dimensions,
    visualizations,
    card: labels,
  } = messages.customDashboards;
  const measure = (slot: string) =>
    definitionLabel(
      definitions as Record<string, string>,
      card.slots[slot]?.type?.definitionId ?? "",
    );
  const dimension = (name: unknown) =>
    typeof name === "string"
      ? ((dimensions as Record<string, string>)[name] ?? name)
      : "";
  const category = (slot: string) =>
    dimension(card.slots[slot]?.type?.semanticParams.dimension) ||
    measure(slot);
  switch (card.visualization.type) {
    case "metric":
      return measure("value");
    case "time-series":
      return measure("series");
    case "ranking":
      return category("items");
    case "table":
      return category("data");
    case "category-bar":
      return category("series");
    case "donut":
    case "ratio-bar":
      return category("distribution");
    case "radar":
      return category("axes");
    case "geo-map":
      return dimension("geo.country");
    case "heatmap":
      return labels.activeHours;
    case "funnel":
    case "retention":
      return (
        (visualizations as Record<string, string>)[card.visualization.type] ??
        ""
      );
    default:
      return "";
  }
}
