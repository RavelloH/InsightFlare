import type { DatasetColumn, TypedDataset } from "@/lib/analytics/dataset";
import type {
  DashboardCardV2,
  DashboardQueryV2,
} from "@/lib/custom-dashboards/contract/config-v2";
import { CANVAS_STATISTIC_DEFAULT_LABELS } from "@/lib/custom-dashboards/query/canvas-statistic-labels";
import type { Locale } from "@/lib/i18n/config";
import { getRuntimeMessages } from "@/lib/i18n/runtime-messages";

import { canvasMeasureName } from "./canvas-card-heading";
import { canvasValueLabel } from "./canvas-editor-copy";

type Explore = Extract<DashboardQueryV2, { kind: "explore" }>;
type Statistic = {
  readonly operation: string;
  readonly percentile?: number;
  readonly field: { readonly path: string };
  readonly y?: { readonly path: string };
};

const fieldName = (
  field: { kind: string; field?: string; path?: string },
  locale: Locale,
) =>
  field.kind === "property"
    ? (field.path ?? "")
    : canvasValueLabel(field.field ?? "", locale);

/**
 * The names of an explore query's columns in words. A column's own id is
 * what the server stores as its label (`views`, `visitedAt`, or whatever the
 * form named a measure), which no reader should see on a chart.
 */
export function exploreColumnLabels(
  query: Explore,
  locale: Locale,
): Readonly<Record<string, string>> {
  const value = (key: string) => canvasValueLabel(key, locale);
  const labels: Record<string, string> = {};
  const definition = query.definition;
  for (const measure of definition.measures) {
    if (measure.operation === "metric")
      labels[measure.id] = value(measure.metric);
    else if (measure.operation === "count")
      labels[measure.id] = value(measure.entity);
    else if ("field" in measure)
      labels[measure.id] = [
        value(
          measure.operation === "count_distinct"
            ? "count_distinct"
            : measure.operation,
        ),
        fieldName(measure.field, locale),
      ].join(" · ");
  }
  for (const dimension of definition.dimensions)
    labels[dimension.id] = fieldName(dimension.field, locale);
  for (const stat of (definition.statistics ?? []) as readonly (Statistic & {
    id: string;
  })[]) {
    const kind =
      stat.operation === "percentile"
        ? `p${Math.round((stat.percentile ?? 0) * 100)}`
        : stat.operation;
    // Distribution outputs get their names from the statistic labels, but
    // their bins read as the property sampled.
    if (kind === "histogram_2d") {
      labels[`${stat.id}_bin_x`] = stat.field.path;
      if (stat.y) labels[`${stat.id}_bin_y`] = stat.y.path;
    } else if (["histogram", "density", "cdf"].includes(kind))
      labels[`${stat.id}_bin`] = stat.field.path;
    else if (kind !== "box_summary")
      labels[stat.id] = `${value(kind)} · ${stat.field.path}`;
  }
  return labels;
}

/**
 * The names of a fixed query's columns in words: each figure by its
 * definition (the query's own label for its value), each breakdown by its
 * dimension.
 */
function fixedColumnLabels(
  query: Exclude<DashboardQueryV2, { kind: "explore" }>,
  dataset: TypedDataset,
  locale: Locale,
): Readonly<Record<string, string>> {
  const messages = getRuntimeMessages(locale);
  const definitions = messages.customDashboards.definitions as Readonly<
    Record<string, string>
  >;
  const dimensions = messages.customDashboards.dimensions as Readonly<
    Record<string, string>
  >;
  const labels: Record<string, string> = {};
  for (const column of dataset.columns) {
    if (column.id === "value")
      labels.value =
        query.label || canvasMeasureName(query, messages, [dataset]);
    else if (column.role === "measure" && column.aggregation)
      labels[column.id] = definitions[column.aggregation] ?? column.aggregation;
    else if (column.role === "dimension" && column.dimensionIdentity)
      labels[column.id] = dimensions[column.dimensionIdentity] ?? column.label;
  }
  return labels;
}

/**
 * Puts readable names on the columns of a card's datasets: the explore and
 * fixed defaults first, then any name the card sets on a field itself. A
 * name the data already carries is kept unless the card overrides it.
 */
export function relabelCanvasDatasets(
  card: DashboardCardV2,
  datasets: readonly TypedDataset[],
  locale: Locale,
): readonly TypedDataset[] {
  const defaults = new Map<string, Readonly<Record<string, string>>>(
    card.queries.flatMap((query) =>
      query.kind === "explore"
        ? [[query.id, exploreColumnLabels(query, locale)] as const]
        : [],
    ),
  );
  const named = new Map<string, string>(
    card.visualization.overrides.flatMap(({ ref, style }) =>
      style.label
        ? [[`${ref.datasetId}\u0000${ref.fieldId}`, style.label]]
        : [],
    ),
  );
  const fixed = new Map(
    card.queries.flatMap((query) =>
      query.kind === "explore" ? [] : [[query.id, query] as const],
    ),
  );
  if (!defaults.size && !named.size && !fixed.size) return datasets;
  let changed = false;
  const next = datasets.map((dataset): TypedDataset => {
    const query = fixed.get(dataset.id);
    const own =
      defaults.get(dataset.id) ??
      (query ? fixedColumnLabels(query, dataset, locale) : undefined);
    let touched = false;
    const columns = dataset.columns.map((column): DatasetColumn => {
      const set = named.get(`${dataset.id}\u0000${column.id}`);
      // A column still under its stored default takes the readable name.
      const unnamed =
        column.label === column.id ||
        (column.semanticType === "distribution-bin" &&
          Object.values<string>(CANVAS_STATISTIC_DEFAULT_LABELS).includes(
            column.label,
          ));
      const fallback = unnamed ? own?.[column.id] : undefined;
      const label = set ?? fallback ?? column.label;
      if (label === column.label) return column;
      touched = true;
      return { ...column, label };
    });
    if (!touched) return dataset;
    changed = true;
    return { ...dataset, columns };
  });
  return changed ? next : datasets;
}
