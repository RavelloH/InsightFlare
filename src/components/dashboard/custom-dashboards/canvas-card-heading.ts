import type { TypedDataset } from "@/lib/analytics/dataset";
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
  context?: { messages: AppMessages; datasets?: readonly TypedDataset[] },
) {
  if (legacy?.visualization.type === "metric-list" && context) {
    const rows = Object.entries(legacy.slots).flatMap(([key, slot]) => {
      const binding = slot.bindings[0];
      return key.startsWith("metric-") && binding ? [{ slot, binding }] : [];
    });
    const multipleSources =
      new Set(rows.map(({ binding }) => JSON.stringify(binding.source))).size >
      1;
    const definitions = context.messages.customDashboards.definitions as Record<
      string,
      string
    >;
    return Object.fromEntries(
      rows.map(({ slot, binding }) => {
        const definitionId = slot.type?.definitionId ?? "";
        const title = definitionLabel(definitions, definitionId);
        const goal = definitionId.startsWith("goal.")
          ? boundResourceName(binding.id, "goal", context.datasets ?? [])
          : undefined;
        const alias =
          binding.label || (goal ? title + " \u00b7 " + goal : title);
        const source = multipleSources ? label?.(binding.source) : undefined;
        return [binding.id, source ? alias + " \u00b7 " + source : alias];
      }),
    );
  }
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

/** The card author is not a source of resource names: use the exact successful current binding. */
function boundResourceName(
  bindingId: string | undefined,
  kind: "funnel" | "goal",
  currentDatasets: readonly TypedDataset[],
) {
  const metadata = currentDatasets.find(({ id }) => id === bindingId)?.metadata;
  const label = metadata?.fixedResourceLabel;
  return metadata?.factSource === "fixed" && label?.kind === kind
    ? label.name
    : undefined;
}

export function legacyCanvasDefaultTitle(
  card: DashboardCard | null | undefined,
  messages: AppMessages,
  currentDatasets: readonly TypedDataset[] = [],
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
  const titledMetric = (slot: string) => {
    const spec = card.slots[slot];
    const title = measure(slot);
    const goal = spec?.type?.definitionId.startsWith("goal.")
      ? boundResourceName(spec.bindings[0]?.id, "goal", currentDatasets)
      : undefined;
    return goal ? title + " \u00b7 " + goal : title;
  };
  const category = (slot: string) =>
    dimension(card.slots[slot]?.type?.semanticParams.dimension) ||
    measure(slot);
  switch (card.visualization.type) {
    case "metric":
      return titledMetric("value");
    case "time-series":
      return titledMetric("series");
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
      return (
        boundResourceName(
          card.slots.steps?.bindings[0]?.id,
          "funnel",
          currentDatasets,
        ) ?? ""
      );
    case "retention":
      return (
        (visualizations as Record<string, string>)[card.visualization.type] ??
        ""
      );
    default:
      return "";
  }
}
