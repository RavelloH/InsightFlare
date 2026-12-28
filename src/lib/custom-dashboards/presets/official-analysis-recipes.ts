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
      ],
      bind: { value: ["value"] },
    }),
  };
}

export function eventTrend(
  id: string,
  targets: EventTargets,
): OfficialCardRecipe {
  const multi = targets.length > 1;
  return {
    id,
    size: "fat",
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
