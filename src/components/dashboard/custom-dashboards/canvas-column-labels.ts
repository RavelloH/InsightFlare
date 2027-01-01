import { groupCompanionFields } from "@/lib/analytics/canvas-transforms-schema";
import {
  type DatasetColumn,
  datasetValue,
  type TypedDataset,
} from "@/lib/analytics/dataset";
import {
  type DashboardCardV2,
  type DashboardQueryV2,
} from "@/lib/custom-dashboards/contract/config-v2";
import { fixedDatasetColumns } from "@/lib/custom-dashboards/query/canvas-fixed-dataset";
import { CANVAS_STATISTIC_DEFAULT_LABELS } from "@/lib/custom-dashboards/query/canvas-statistic-labels";
import type { Locale } from "@/lib/i18n/config";
import { getRuntimeMessages } from "@/lib/i18n/runtime-messages";

import {
  canvasMeasureName,
  scopedVisitDistinctMetricLabel,
} from "./canvas-card-heading";
import { canvasValueLabel, exploreFieldLabel } from "./canvas-editor-copy";

type Explore = Extract<DashboardQueryV2, { kind: "explore" }>;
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
  datasets: readonly TypedDataset[],
  locale: Locale,
): Readonly<Record<string, string>> {
  const messages = getRuntimeMessages(locale);
  const definitions = messages.customDashboards.definitions as Readonly<
    Record<string, string>
  >;
  const dimensions = messages.customDashboards.dimensions as Readonly<
    Record<string, string>
  >;
  // A card may carry only what a step made of this query's rows.
  const columns =
    datasets.find(({ id }) => id === query.id)?.columns ??
    (query.shape === "table"
      ? []
      : fixedDatasetColumns(query.definitionId, query.shape, {
          dimension:
            typeof query.semanticParams.dimension === "string"
              ? query.semanticParams.dimension
              : undefined,
        }));
  const labels: Record<string, string> = {};
  for (const column of columns) {
    if (column.id === "value")
      labels.value =
        query.label || canvasMeasureName(query, messages, datasets);
    else if (column.role === "measure" && column.aggregation)
      labels[column.id] = definitions[column.aggregation] ?? column.aggregation;
    else if (column.role === "dimension" && column.dimensionIdentity)
      labels[column.id] =
        dimensions[column.dimensionIdentity] ??
        canvasValueLabel(column.id, locale);
  }
  return labels;
}

interface ColumnName {
  readonly label: string;
  /** The field's id in its query, which stays its label when a step renames it. */
  readonly stored: string;
}
type ColumnNames = ReadonlyMap<string, ColumnName>;

/** The default names of a dataset's fields, followed through the steps. */
function columnNames(
  card: DashboardCardV2,
  datasets: readonly TypedDataset[],
  locale: Locale,
): (datasetId: string) => ColumnNames {
  const known = new Map<string, ColumnNames>();
  const read = (datasetId: string): ColumnNames => {
    const found = known.get(datasetId);
    if (found) return found;
    // Held while its inputs are read, so that a cycle ends.
    known.set(datasetId, new Map());
    const names = new Map<string, ColumnName>();
    const query = card.queries.find(({ id }) => id === datasetId);
    if (query) {
      const labels =
        query.kind === "explore"
          ? exploreColumnLabels(query, locale)
          : fixedColumnLabels(query, datasets, locale);
      for (const [id, label] of Object.entries(labels))
        names.set(id, { label, stored: id });
    }
    const step = card.transforms.find(({ id }) => id === datasetId);
    // A card that reads nothing knows its data by the columns only.
    if (card.queries.length === 0 && !step) {
      const dimensions = getRuntimeMessages(locale).customDashboards
        .dimensions as Readonly<Record<string, string>>;
      for (const { id, dimensionIdentity } of datasets.find(
        (dataset) => dataset.id === datasetId,
      )?.columns ?? [])
        names.set(id, {
          label:
            dimensions[dimensionIdentity ?? ""] ?? canvasValueLabel(id, locale),
          stored: id,
        });
    }
    if (step) {
      const input = read(step.inputs[0]!);
      const take = (from: ColumnNames, id: string, as: string) => {
        const name = from.get(id);
        if (name) names.set(as, name);
        else names.delete(as);
      };
      for (const [id, name] of input) names.set(id, name);
      switch (step.kind) {
        case "align": {
          const right = read(step.inputs[1]!);
          for (const { fieldId, as } of step.params.rightFields ??
            [...right.keys()].map((id) => ({ fieldId: id, as: id })))
            take(right, fieldId, as);
          break;
        }
        case "project":
          names.clear();
          for (const { fieldId, as = fieldId, label } of step.params.fields)
            if (!label) take(input, fieldId, as);
          break;
        case "group":
          names.clear();
          for (const key of step.params.keys) take(input, key, key);
          for (const { as, fieldId, operator, where } of step.params.measures)
            // Two figures of one field, a part of it and one made of several
            // go by their own names, as in the executor.
            if (
              fieldId &&
              !where &&
              groupCompanionFields(operator).length === 0 &&
              step.params.measures.filter((item) => item.fieldId === fieldId)
                .length === 1
            )
              take(input, fieldId, as);
          break;
        case "pivot":
        case "unpivot":
          names.clear();
          for (const key of step.kind === "pivot"
            ? step.params.rowFields
            : step.params.keyFields)
            take(input, key, key);
          // The values of one field are still that field.
          if (step.kind === "unpivot" && step.params.fields.length === 1)
            take(input, step.params.fields[0]!, step.params.valueField);
          break;
        // A calculated field is not the field it was made from.
        case "formula":
          for (const { fieldId } of step.params.outputs) names.delete(fieldId);
          break;
        case "window":
        case "normalize":
          names.delete(step.params.as);
          break;
      }
    }
    known.set(datasetId, names);
    return names;
  };
  return read;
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
  const defaults = columnNames(card, datasets, locale);
  const named = new Map<string, string>(
    card.visualization.overrides.flatMap(({ ref, style }) =>
      style.label
        ? [[`${ref.datasetId}\u0000${ref.fieldId}`, style.label]]
        : [],
    ),
  );
  let changed = false;
  const next = datasets.map((dataset): TypedDataset => {
    const own = defaults(dataset.id);
    let touched = false;
    const columns = dataset.columns.map((column): DatasetColumn => {
      const set = named.get(`${dataset.id}\u0000${column.id}`);
      const name = own.get(column.id);
      // A column still under its stored default takes the readable name.
      const unnamed =
        column.label === column.id ||
        column.label === name?.stored ||
        (column.semanticType === "distribution-bin" &&
          Object.values<string>(CANVAS_STATISTIC_DEFAULT_LABELS).includes(
            column.label,
          ));
      const fallback = unnamed ? name?.label : undefined;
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
