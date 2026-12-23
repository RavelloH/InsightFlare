import type { TypedDataset } from "@/lib/analytics/dataset";
import type { DataSource } from "@/lib/custom-dashboards/contract/config";
import type {
  DashboardQueryV2,
  PrivateCanvasPreviewCard,
} from "@/lib/custom-dashboards/contract/config-v2";
import { scopedVisitDistinctSemanticType } from "@/lib/edge/analytics/contract/operations/explore";
import type { AppMessages } from "@/lib/i18n/messages";

import { definitionLabel } from "./format";

type FixedQuery = Exclude<DashboardQueryV2, { kind: "explore" }>;

/** The resource a fixed read was authorized for, by name; never an identifier. */
function boundResourceName(
  datasetId: string | undefined,
  kind: "funnel" | "goal",
  datasets: readonly TypedDataset[],
) {
  const metadata = datasets.find(({ id }) => id === datasetId)?.metadata;
  const label = metadata?.fixedResourceLabel;
  return metadata?.factSource === "fixed" && label?.kind === kind
    ? label.name
    : undefined;
}

/** A fixed figure in words: its definition, and the goal it counts. */
export function canvasMeasureName(
  query: FixedQuery,
  messages: AppMessages,
  datasets: readonly TypedDataset[] = [],
) {
  const definitions = messages.customDashboards.definitions as Record<
    string,
    string
  >;
  const title = definitionLabel(definitions, query.definitionId);
  const goal = query.definitionId.startsWith("goal.")
    ? boundResourceName(query.id, "goal", datasets)
    : undefined;
  return goal ? title + " · " + goal : title;
}

/** The fixed query a dataset reads from, through any transforms over it. */
function leadQuery(card: PrivateCanvasPreviewCard, datasetId: string) {
  const seen = new Set<string>();
  let id: string | undefined = datasetId;
  while (id !== undefined && !seen.has(id)) {
    seen.add(id);
    const query = card.queries.find((item) => item.id === id);
    if (query) return query;
    id = card.transforms.find((item) => item.id === id)?.inputs[0];
  }
  return undefined;
}

/** A computed figure's own name, when the card gives one. */
function formulaLabel(card: PrivateCanvasPreviewCard, datasetId: string) {
  const transform = card.transforms.find((item) => item.id === datasetId);
  return transform?.kind === "formula"
    ? transform.params.outputs[0]?.label
    : undefined;
}

export function scopedVisitDistinctMetricLabel(
  metric: string,
  source: DataSource,
  messages: AppMessages,
): string | undefined {
  if (source.type === "site" || !scopedVisitDistinctSemanticType(metric))
    return undefined;
  const copy = messages.customDashboards.canvas.editor;
  return metric === "visitors"
    ? copy.siteLocalDistinctVisitors
    : copy.siteLocalDistinctSessions;
}

/**
 * The title an untitled card shows: what its first bound field reads,
 * named for the reader. An explore or spec card has no default.
 */
export function canvasDefaultTitle(
  card: PrivateCanvasPreviewCard,
  messages: AppMessages,
  datasets: readonly TypedDataset[] = [],
): string {
  const firstQuery = card.queries.length === 1 ? card.queries[0] : undefined;
  if (
    firstQuery?.kind === "explore" &&
    firstQuery.definition.source === "visit"
  ) {
    const [measure] = firstQuery.definition.measures;
    if (measure?.operation === "metric") {
      const label = scopedVisitDistinctMetricLabel(
        measure.metric,
        firstQuery.source,
        messages,
      );
      // Keep the interpretation visible even with a user-authored title.
      if (label)
        return card.title && card.title !== label
          ? label + " · " + card.title
          : label;
    }
  }
  if (firstQuery?.kind === "explore" && "capability" in firstQuery.definition) {
    const labels = messages.customDashboards.canvas.editor;
    if (firstQuery.definition.capability === "visitor.page_event_conversion")
      return card.title || labels.pageEventIntersection;
    return (
      card.title ||
      (firstQuery.definition.source === "session"
        ? labels.observedSessionDistribution
        : labels.observedVisitorDistribution)
    );
  }
  if (card.title) return card.title;
  const visual = card.visualization;
  if (visual.mode !== "preset") return "";
  const ref = Object.values(visual.bindings).flat()[0];
  if (!ref) return "";
  const named = formulaLabel(card, ref.datasetId);
  if (named) return named;
  const query = leadQuery(card, ref.datasetId);
  if (!query || query.kind === "explore") return "";
  const {
    dimensions,
    visualizations,
    card: labels,
  } = messages.customDashboards;
  const dimension = (name: unknown) =>
    typeof name === "string"
      ? ((dimensions as Record<string, string>)[name] ?? name)
      : "";
  switch (query.shape) {
    case "category-series":
      return (
        dimension(query.semanticParams.dimension) ||
        canvasMeasureName(query, messages, datasets)
      );
    case "geo-series":
      return dimension("geo.country");
    case "matrix":
      return labels.activeHours;
    case "ordered-steps":
      return boundResourceName(query.id, "funnel", datasets) ?? "";
    case "cohort-matrix":
      return (visualizations as Record<string, string>).retention ?? "";
    default:
      return canvasMeasureName(query, messages, datasets);
  }
}

/**
 * Names for series that come from different queries. Series of one figure
 * read from several sources are named by source; different figures by
 * their own names, with the source added when the sources differ too. A
 * query's own label always wins.
 */
export function canvasSeriesLabels(
  card: PrivateCanvasPreviewCard,
  sourceLabel: ((source: DataSource) => string) | undefined,
  messages: AppMessages,
  datasets: readonly TypedDataset[] = [],
): Readonly<Record<string, string>> | undefined {
  const visual = card.visualization;
  const bound = new Set(
    visual.mode === "preset"
      ? Object.values(visual.bindings).flatMap((refs) =>
          refs.map((ref) => ref.datasetId),
        )
      : [],
  );
  const series = [...bound].flatMap((datasetId) => {
    const query = leadQuery(card, datasetId);
    return query && query.kind !== "explore" ? [{ datasetId, query }] : [];
  });
  if (series.length < 2) return undefined;
  const sources =
    new Set(series.map(({ query }) => JSON.stringify(query.source))).size > 1;
  const figures =
    new Set(series.map(({ query }) => query.definitionId)).size > 1;
  return Object.fromEntries(
    series.map(({ datasetId, query }) => {
      const own =
        formulaLabel(card, datasetId) ??
        card.queries.find((item) => item.id === datasetId)?.label;
      const source = sources ? sourceLabel?.(query.source) : undefined;
      const name =
        figures || !source
          ? canvasMeasureName(query, messages, datasets)
          : undefined;
      return [datasetId, own || [name, source].filter(Boolean).join(" · ")];
    }),
  );
}
