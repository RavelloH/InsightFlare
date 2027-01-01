import { UNIT_DIMENSION } from "@/lib/analytics/dataset";
import type { DataSource } from "@/lib/custom-dashboards/contract/config";
import type { CardSize } from "@/lib/custom-dashboards/contract/sizes";
import type { EventFieldRef } from "@/lib/edge/analytics/contract/operations/events";

import {
  countOf,
  eventTime,
  explore,
  percentile,
  property,
  ratio,
  reduce,
} from "./recipes";
import type { CardRecipe } from "./types";

type EventTargets = readonly string[];
type RecipeShape = Parameters<typeof explore>[3];
type EventField = Exclude<EventFieldRef, { kind: "property" }>;

export interface OfficialCardRecipe {
  readonly id: string;
  readonly size: CardSize;
  readonly chart: CardRecipe["chart"];
  readonly build: (
    source: DataSource,
    labelColumn: (id: string) => string,
    labelCard: (id: string) => string,
  ) => CardRecipe;
}

export const eventIdentity = { kind: "event", field: "key" } as const;
export const pagePath = { kind: "visit", field: "pathname" } as const;
export const device = { kind: "visit", field: "deviceType" } as const;
export const browser = { kind: "visit", field: "browser" } as const;

export const categories = (
  ...fields: readonly (string | EventField)[]
): Record<string, object> =>
  Object.fromEntries(
    fields.map((field) => [
      typeof field === "string" ? field : field.field,
      typeof field === "string" ? property("/" + field, "string") : field,
    ]),
  );

/** An observation-specific predicate must refer to the current event. With an
 * incompatible explicit global scope, Canvas reports a scope conflict. */
function eventQuery(
  id: string,
  source: DataSource,
  eventTargets: EventTargets,
  shape: RecipeShape,
  filterDsl?: string,
) {
  return explore(id, source, "event", {
    ...shape,
    eventTargets,
    ...(filterDsl ? { context: { filterDsl, scopePreference: "event" } } : {}),
  });
}

export const payload = (name: string) =>
  "event.payload(" + JSON.stringify("/" + name) + ")";

export const knownEnum = (field: string, values: readonly string[]) =>
  payload(field) + " in " + JSON.stringify(values);

export function eventMetric(
  id: string,
  targets: EventTargets,
  measure: object = countOf("event"),
  filterDsl?: string,
): OfficialCardRecipe {
  return {
    id,
    size: "cube",
    chart: "metric",
    build: (source) => ({
      chart: "metric",
      queries: [
        eventQuery(
          "metric",
          source,
          targets,
          { measures: { value: measure } },
          filterDsl,
        ),
        eventQuery(
          "history",
          source,
          targets,
          {
            dimensions: { time: eventTime },
            measures: { value: measure },
            interval: "day",
          },
          filterDsl,
        ),
      ],
      bind: { value: ["value"], trend: [["history", "value"] as const] },
    }),
  };
}

export function eventTrend(
  id: string,
  targets: EventTargets,
  size: CardSize = "fat",
): OfficialCardRecipe {
  const multi = targets.length > 1;
  return {
    id,
    size,
    chart: "line",
    build: (source) => ({
      chart: "line",
      queries: [
        eventQuery("trend", source, targets, {
          dimensions: {
            time: eventTime,
            ...(multi ? { series: eventIdentity } : {}),
          },
          measures: { value: countOf("event") },
          interval: "day",
        }),
      ],
      bind: {
        time: ["time"],
        value: ["value"],
        ...(multi ? { series: ["series"] } : {}),
      },
    }),
  };
}

export function eventTable(
  id: string,
  targets: EventTargets,
  dimensions: Record<string, object>,
  options: {
    readonly filterDsl?: string;
    readonly measures?: Record<string, object>;
  } = {},
): OfficialCardRecipe {
  const measures = options.measures ?? { value: countOf("event") };
  return {
    id,
    size: "fat",
    chart: "table",
    build: (source, labelColumn) => ({
      chart: "table",
      queries: [
        eventQuery(
          "table",
          source,
          targets,
          {
            dimensions,
            measures,
            top: Object.keys(measures)[0],
          },
          options.filterDsl,
        ),
      ],
      bind: {
        dimensions: Object.keys(dimensions),
        measures: Object.keys(measures),
      },
      styles: [...Object.keys(dimensions), ...Object.keys(measures)].map(
        (field) => ({
          field,
          style: { label: labelColumn(field) },
        }),
      ),
    }),
  };
}

export function eventShare(
  id: string,
  targets: EventTargets,
  numerator: string,
  denominator: string,
): OfficialCardRecipe {
  return {
    id,
    size: "cube",
    chart: "metric",
    build: (source) => {
      const shape = { measures: { value: countOf("event") } };
      return {
        chart: "metric",
        queries: [
          eventQuery("matching", source, targets, shape, numerator),
          eventQuery("eligible", source, targets, shape, denominator),
        ],
        transforms: [ratio("rate", "matching", "eligible")],
        bind: { value: ["value"] },
        styles: [{ field: "value", style: { format: "percent", decimals: 1 } }],
        options: { trend: "off" },
      };
    },
  };
}

export function latencyPercentile(
  id: string,
  targets: EventTargets,
  field: string,
): OfficialCardRecipe {
  return {
    id,
    size: "cube",
    chart: "metric",
    build: (source) => ({
      chart: "metric",
      queries: [
        eventQuery("latency", source, targets, {
          statistics: {
            value: percentile(property("/" + field, "number"), 0.95),
          },
          measures: {
            samples: reduce("count_present", property("/" + field, "number")),
          },
        }),
      ],
      bind: { value: ["value"] },
    }),
  };
}

/** Related figures in one card. Each keeps its own observations and predicate,
 * and is named as the figure's own card would be. */
export function eventSummary(
  id: string,
  figures: readonly OfficialCardRecipe[],
): OfficialCardRecipe {
  return {
    id,
    size: "tall",
    chart: "metric-list",
    build: (source, labelColumn, labelCard) => {
      const parts = figures.map((figure) => {
        const recipe = figure.build(source, labelColumn, labelCard);
        const rename = (name: unknown) => figure.id + "-" + String(name);
        // A list of figures has no room for their histories.
        const queries = recipe.queries
          .filter((query) => query.id !== "history")
          .map((query) => ({ ...query, id: rename(query.id) }));
        const transforms = (recipe.transforms ?? []).map((step) => {
          const [top, bottom] = step.inputs as string[];
          return ratio(rename(step.id), rename(top), rename(bottom));
        });
        const output = String((transforms.at(-1) ?? queries[0]!).id);
        const value = [output, "value"] as const;
        return {
          queries,
          transforms,
          value,
          style: {
            field: value,
            style: {
              ...recipe.styles?.find((entry) => entry.field === "value")?.style,
              label: labelCard(figure.id),
            },
          },
        };
      });
      return {
        chart: "metric-list",
        queries: parts.flatMap((part) => part.queries),
        transforms: parts.flatMap((part) => part.transforms),
        bind: { values: parts.map((part) => part.value) },
        styles: parts.map((part) => part.style),
      };
    },
  };
}

const named = (
  labelColumn: (id: string) => string,
  fields: Readonly<Record<string, string>>,
) =>
  Object.entries(fields).map(([field, column]) => ({
    field,
    style: { label: labelColumn(column) },
  }));

/** Observations per category, split by a second field. */
export function eventBreakdown(
  id: string,
  targets: EventTargets,
  category: string,
  series: string | EventField,
  filterDsl?: string,
): OfficialCardRecipe {
  const seriesName = typeof series === "string" ? series : series.field;
  return {
    id,
    size: "bigCube",
    chart: "category-bar",
    build: (source, labelColumn) => ({
      chart: "category-bar",
      queries: [
        eventQuery(
          "breakdown",
          source,
          targets,
          {
            dimensions: {
              category:
                category === "browser"
                  ? browser
                  : property("/" + category, "string"),
              series:
                typeof series === "string"
                  ? property("/" + series, "string")
                  : series,
            },
            measures: { value: countOf("event") },
            top: "value",
          },
          filterDsl,
        ),
      ],
      bind: { category: ["category"], value: ["value"], series: ["series"] },
      styles: named(labelColumn, {
        category,
        series: seriesName,
        value: "value",
      }),
      options: { stack: "stacked" },
    }),
  };
}

type Distribution =
  "donut" | "ratio-bar" | "treemap" | "lollipop" | "category-bar";

/** One figure for each value of a field: a count unless measured otherwise. */
export function eventDistribution(
  id: string,
  targets: EventTargets,
  field: string | EventField,
  chart: Distribution,
  options: {
    readonly filterDsl?: string;
    readonly measure?: object;
    /** Names the measure's column. */
    readonly column?: string;
  } = {},
): OfficialCardRecipe {
  const name = typeof field === "string" ? field : field.field;
  return {
    id,
    size: "fat",
    chart,
    build: (source, labelColumn) => ({
      chart,
      queries: [
        eventQuery(
          "share",
          source,
          targets,
          {
            dimensions: categories(field) as Record<string, never>,
            measures: { value: options.measure ?? countOf("event") },
            top: "value",
          },
          options.filterDsl,
        ),
      ],
      bind: {
        ...(chart === "treemap" ? { hierarchy: [name] } : { category: [name] }),
        ...(chart === "lollipop" || chart === "category-bar"
          ? { value: ["value"] }
          : { weight: ["value"] }),
      } as Record<string, readonly string[]>,
      styles: named(labelColumn, {
        [name]: name,
        value: options.column ?? "value",
      }),
      ...(chart === "lollipop" || chart === "category-bar"
        ? { options: { displayLimit: 8 } }
        : {}),
    }),
  };
}

/** Observations where two fields meet. */
export function eventHeatmap(
  id: string,
  targets: EventTargets,
  x: string | EventField,
  y: string | EventField,
): OfficialCardRecipe {
  const nameOf = (field: string | EventField) =>
    typeof field === "string" ? field : field.field;
  return {
    id,
    size: "bigCube",
    chart: "heatmap",
    build: (source, labelColumn) => ({
      chart: "heatmap",
      queries: [
        eventQuery("matrix", source, targets, {
          dimensions: categories(x, y) as Record<string, never>,
          measures: { value: countOf("event") },
          top: "value",
        }),
      ],
      bind: { x: [nameOf(x)], y: [nameOf(y)], value: ["value"] },
      styles: named(labelColumn, {
        [nameOf(x)]: nameOf(x),
        [nameOf(y)]: nameOf(y),
        value: "value",
      }),
    }),
  };
}

export const sized = (
  size: CardSize,
  recipe: OfficialCardRecipe,
): OfficialCardRecipe => ({ ...recipe, size });

/** Names a figure in its caption, in place of a field path. */
export function captioned(
  recipe: OfficialCardRecipe,
  column: string,
): OfficialCardRecipe {
  return {
    ...recipe,
    build: (source, labelColumn, labelCard) => {
      const card = recipe.build(source, labelColumn, labelCard);
      const current = card.styles?.find((entry) => entry.field === "value");
      return {
        ...card,
        styles: [
          ...(card.styles ?? []).filter((entry) => entry !== current),
          {
            field: "value",
            style: { ...current?.style, label: labelColumn(column) },
          },
        ],
      };
    },
  };
}

function formatted(
  recipe: OfficialCardRecipe,
  format: "duration" | "decimal",
  decimals: number,
  fields: readonly string[],
): OfficialCardRecipe {
  return {
    ...recipe,
    build: (source, labelColumn, labelCard) => {
      const card = recipe.build(source, labelColumn, labelCard);
      const styles = [...(card.styles ?? [])];
      for (const field of fields) {
        const at = styles.findIndex((entry) => entry.field === field);
        const style = {
          ...styles[at]?.style,
          format,
          decimals,
        };
        if (at < 0) styles.push({ field, style });
        else styles[at] = { field, style };
      }
      return { ...card, styles };
    },
  };
}

/** Writes millisecond figures as durations. */
export const asDuration = (
  recipe: OfficialCardRecipe,
  ...fields: readonly string[]
) => formatted(recipe, "duration", 1, fields);

/** Keeps the binary tail of summed money out of sight. */
export const asAmount = (
  recipe: OfficialCardRecipe,
  ...fields: readonly string[]
) => formatted(recipe, "decimal", 2, fields);

export function eventHistogram(
  id: string,
  targets: EventTargets,
  field: string,
  filterDsl?: string,
  column: string = field,
): OfficialCardRecipe {
  return {
    id,
    size: "bigCube",
    chart: "histogram",
    build: (source, labelColumn) => ({
      chart: "histogram",
      queries: [
        eventQuery(
          "histogram",
          source,
          targets,
          {
            statistics: {
              spread: {
                operation: "histogram",
                field: property("/" + field, "number"),
                bins: 12,
              },
            },
          },
          filterDsl,
        ),
      ],
      bind: { bin: ["spread_bin"], frequency: ["spread_frequency"] },
      styles: named(labelColumn, { spread_bin: column }),
    }),
  };
}

export function eventBoxPlot(
  id: string,
  targets: EventTargets,
  group: string,
  field: string,
): OfficialCardRecipe {
  return {
    id,
    size: "bigCube",
    chart: "box-plot",
    build: (source) => ({
      chart: "box-plot",
      queries: [
        eventQuery("box", source, targets, {
          dimensions: { group: property("/" + group, "string") },
          statistics: {
            spread: {
              operation: "box_summary",
              field: property("/" + field, "number"),
            },
          },
        }),
      ],
      bind: {
        group: ["group"],
        lower: ["spread_lower"],
        q1: ["spread_q1"],
        median: ["spread_median"],
        q3: ["spread_q3"],
        upper: ["spread_upper"],
      },
    }),
  };
}

/** A number added up per day, one line for each value of a field. */
export function eventSumTrend(
  id: string,
  targets: EventTargets,
  field: string,
  unit: string,
  filterDsl: string,
): OfficialCardRecipe {
  return {
    id,
    size: "bigCube",
    chart: "line",
    build: (source, labelColumn) => ({
      chart: "line",
      queries: [
        eventQuery(
          "trend",
          source,
          targets,
          {
            dimensions: {
              time: eventTime,
              [UNIT_DIMENSION]: property("/" + unit, "string"),
            },
            measures: {
              value: reduce("sum", property("/" + field, "number")),
            },
            interval: "day",
          },
          filterDsl,
        ),
      ],
      bind: { time: ["time"], value: ["value"], series: [UNIT_DIMENSION] },
      styles: named(labelColumn, { [UNIT_DIMENSION]: unit, value: field }),
    }),
  };
}
