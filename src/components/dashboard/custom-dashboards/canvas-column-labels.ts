import {
  type DatasetColumn,
  datasetValue,
  type TypedDataset,
} from "@/lib/analytics/dataset";
import {
  type DashboardQueryV2,
  type PrivateCanvasPreviewCard,
  type PrivateCanvasQuery,
} from "@/lib/custom-dashboards/contract/config-v2";
import { CANVAS_STATISTIC_DEFAULT_LABELS } from "@/lib/custom-dashboards/query/canvas-statistic-labels";
import type { Locale } from "@/lib/i18n/config";
import { getRuntimeMessages } from "@/lib/i18n/runtime-messages";

import {
  canvasMeasureName,
  scopedVisitDistinctMetricLabel,
} from "./canvas-card-heading";
import { canvasValueLabel, exploreFieldLabel } from "./canvas-editor-copy";

type Explore = Extract<PrivateCanvasQuery, { kind: "explore" }>;
type Statistic = {
  readonly operation: string;
  readonly percentile?: number;
  readonly field: {
    readonly kind: string;
    readonly field?: string;
    readonly path?: string;
  };
  readonly y?: {
    readonly kind: string;
    readonly field?: string;
    readonly path?: string;
  };
};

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
  if ("capability" in definition) {
    const copy = getRuntimeMessages(locale).customDashboards.canvas.editor;
    if (definition.capability === "visitor.page_event_conversion")
      return {
        eventCount: copy.pageEventOccurrences,
        observedPageVisitors: copy.pageEventPopulation,
        convertedPageVisitors: copy.pageEventIntersectionCount,
        conversionRate: copy.pageEventFraction,
      };
    return definition.source === "session"
      ? { band: copy.observedBand, observedSessions: copy.observedSessionCount }
      : {
          band: copy.observedBand,
          observedVisitors: copy.observedVisitorCount,
        };
  }
  for (const measure of definition.measures) {
    if (measure.operation === "metric")
      labels[measure.id] =
        scopedVisitDistinctMetricLabel(
          measure.metric,
          query.source,
          getRuntimeMessages(locale),
        ) ?? value(measure.metric);
    else if (measure.operation === "count")
      labels[measure.id] = value(measure.entity);
    else if ("field" in measure)
      labels[measure.id] = [
        value(
          measure.operation === "count_distinct"
            ? "count_distinct"
            : measure.operation,
        ),
        exploreFieldLabel(measure.field, locale),
      ].join(" · ");
  }
  for (const dimension of definition.dimensions)
    labels[dimension.id] = exploreFieldLabel(dimension.field, locale);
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
      labels[`${stat.id}_bin_x`] = exploreFieldLabel(stat.field, locale);
      if (stat.y)
        labels[`${stat.id}_bin_y`] = exploreFieldLabel(stat.y, locale);
    } else if (["histogram", "density", "cdf"].includes(kind))
      labels[`${stat.id}_bin`] = exploreFieldLabel(stat.field, locale);
    else if (kind !== "box_summary")
      labels[stat.id] =
        `${value(kind)} · ${exploreFieldLabel(stat.field, locale)}`;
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
  card: PrivateCanvasPreviewCard,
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

const SITE_DIMENSIONS: readonly (string | undefined)[] = [
  "visit",
  "session",
  "visitor",
].map((kind) => JSON.stringify([kind, "site"]));

/** Write site IDs as names wherever a card shows them. Row keys keep the ID,
 * and the names are one-to-one, so no two sites fall into one mark. */
export function nameCanvasSites(
  datasets: readonly TypedDataset[],
  names: ReadonlyMap<string, string>,
): readonly TypedDataset[] {
  if (!names.size) return datasets;
  let changed = false;
  const next = datasets.map((dataset): TypedDataset => {
    if (dataset.kind !== "table") return dataset;
    const sites = dataset.columns.flatMap(({ id, dimensionIdentity }) =>
      SITE_DIMENSIONS.includes(dimensionIdentity) ? [id] : [],
    );
    // A pivoted site becomes a column named by its value.
    const pivoted = dataset.columns.some(({ label }) => names.has(label));
    if (!sites.length && !pivoted) return dataset;
    changed = true;
    return {
      ...dataset,
      columns: pivoted
        ? dataset.columns.map((column) => ({
            ...column,
            label: names.get(column.label) ?? column.label,
          }))
        : dataset.columns,
      rows: sites.length
        ? dataset.rows.map((row) => {
            const values = { ...row.values };
            for (const id of sites) {
              const cell = values[id];
              const name =
                cell?.kind === "value" && typeof cell.value === "string"
                  ? names.get(cell.value)
                  : undefined;
              if (name) values[id] = datasetValue(name);
            }
            return { ...row, values };
          })
        : dataset.rows,
    };
  });
  return changed ? next : datasets;
}
