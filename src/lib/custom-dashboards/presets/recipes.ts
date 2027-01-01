import type { z } from "zod";

import type {
  DataShape,
  DataSource,
} from "@/lib/custom-dashboards/contract/config";
import type { DashboardQueryV2 } from "@/lib/custom-dashboards/contract/config-v2";
import { definitionsForShape } from "@/lib/custom-dashboards/contract/definitions";
import type { canvasDomainReportSchema } from "@/lib/custom-dashboards/contract/domain-reports";
import { METRIC_THRESHOLDS } from "@/lib/dashboard/web-vitals-thresholds";
import type {
  SESSION_EXPLORE_DIMENSIONS,
  VISIT_EXPLORE_DIMENSIONS,
  VISIT_EXPLORE_METRICS,
  VISITOR_EXPLORE_DIMENSIONS,
  VISITOR_EXPLORE_NUMERIC_FIELDS,
} from "@/lib/edge/analytics/contract/operations/explore";

import type { CardRecipe } from "./types";

/**
 * The shared vocabulary of card presets: queries, steps and bindings that
 * already fit together. A fixed report answers a traffic question where one
 * exists (it reads rollups), and Explore answers it for the sources and
 * groupings no report covers. Both name their fields alike (`time`,
 * `category`, `value`), so a recipe binds them without knowing which it got.
 */
export type RecipeQuery = CardRecipe["queries"][number];
export type RecipeStep = NonNullable<CardRecipe["transforms"]>[number];
type VisitMetric = (typeof VISIT_EXPLORE_METRICS)[number];
type VisitDimension = (typeof VISIT_EXPLORE_DIMENSIONS)[number];
type SessionDimension = (typeof SESSION_EXPLORE_DIMENSIONS)[number];
type QueryContext = Partial<DashboardQueryV2["context"]>;
interface WithContext {
  readonly context?: QueryContext;
}

const contextOf = ({ context = {} }: WithContext) => ({
  filterMode: "inherit",
  filterDsl: "",
  scopePreference: "auto",
  ...context,
});

export function fixed(
  id: string,
  source: DataSource,
  definitionId: string,
  shape: DataShape,
  extra: WithContext & {
    readonly semanticParams?: Readonly<Record<string, string>>;
    readonly sourceParams?: Readonly<Record<string, string>>;
    readonly domain?: z.input<typeof canvasDomainReportSchema>;
  } = {},
): RecipeQuery {
  return {
    id,
    kind: definitionId === "realtime.active-visitors" ? "realtime" : "fixed",
    source,
    definitionId,
    shape,
    sourceParams: extra.sourceParams ?? {},
    semanticParams: extra.semanticParams ?? {},
    ...(extra.domain ? { domain: extra.domain } : {}),
    context: contextOf(extra),
  };
}

type Fields = Readonly<Record<string, object>>;

export function explore(
  id: string,
  source: DataSource,
  fact: "visit" | "event" | "session" | "visitor",
  shape: WithContext & {
    /** Field ids mapped to fact fields; a time field needs an interval. */
    readonly dimensions?: Fields;
    readonly measures?: Fields;
    readonly statistics?: Fields;
    readonly interval?: string;
    /** Rows come most first by this field. */
    readonly top?: string;
    /** Rows come in the order of this dimension. */
    readonly order?: string;
    readonly event?: string;
    readonly eventTargets?: readonly string[];
    /** One value for each object first; see the event contract. */
    readonly perObject?: object;
  },
): RecipeQuery {
  const named = (fields: Fields = {}) =>
    Object.entries(fields).map(([field, value]) => ({ id: field, ...value }));
  return {
    id,
    kind: "explore",
    source,
    context: contextOf(shape),
    definition: {
      source: fact,
      grain: fact,
      dimensions: Object.entries(shape.dimensions ?? {}).map(
        ([name, field]) => ({ id: name, field }),
      ),
      measures: named(shape.measures),
      ...(shape.statistics ? { statistics: named(shape.statistics) } : {}),
      ...(shape.perObject ? { perObject: shape.perObject } : {}),
      ...(shape.interval ? { interval: shape.interval } : {}),
      ...(shape.top ? { sort: { id: shape.top, direction: "desc" } } : {}),
      ...(shape.order ? { sort: { id: shape.order, direction: "asc" } } : {}),
      ...(shape.eventTargets
        ? { eventTargets: shape.eventTargets }
        : shape.event
          ? { eventTargets: [shape.event] }
          : {}),
    },
  };
}

export const visitField = (field: VisitDimension | "durationMs") => ({
  kind: "visit",
  field,
});
export const sessionField = (
  field: SessionDimension | "views" | "events" | "durationMs",
) => ({ kind: "session", field });
export const visitorField = (
  field:
    | (typeof VISITOR_EXPLORE_DIMENSIONS)[number]
    | (typeof VISITOR_EXPLORE_NUMERIC_FIELDS)[number],
) => ({ kind: "visitor", field });
export const eventTime = { kind: "event", field: "occurredAt" };
export const property = (path: string, valueType: "number" | "string") => ({
  kind: "property",
  path,
  valueType,
});
export const metric = (name: string) => ({
  operation: "metric",
  metric: name,
});
export const countOf = (entity: "event" | "visit" | "session" | "visitor") => ({
  operation: "count",
  entity,
});
export const reduce = (operation: string, field: object) => ({
  operation,
  field,
});
export const percentile = (field: object, value: number) => ({
  operation: "percentile",
  field,
  percentile: value,
});

/** Traffic figures that Explore measures directly. */
const EXPLORE_METRICS: Readonly<Record<string, VisitMetric>> = {
  "traffic.views": "views",
  "traffic.visitors": "visitors",
  "traffic.sessions": "sessions",
  "traffic.bounces": "bounces",
  "traffic.bounce-rate": "bounceRate",
  "traffic.avg-duration": "avgDurationMs",
  "traffic.views-per-session": "viewsPerSession",
};
/** Report groupings that Explore can also group visits by. */
const EXPLORE_DIMENSIONS: Readonly<Record<string, VisitDimension>> = {
  site: "site",
  "page.path": "pathname",
  "page.title": "title",
  "page.hostname": "hostname",
  "source.domain": "referrerHost",
  "client.browser": "browser",
  "client.deviceType": "deviceType",
  "geo.country": "country",
  "geo.region": "region",
  "geo.city": "city",
};
/** Groupings a set of sites or a whole team can answer. */
export const SCOPED_DIMENSIONS: readonly string[] =
  Object.keys(EXPLORE_DIMENSIONS);

/** Whether a report answers this, rather than an Explore over raw visits. */
export function hasReport(
  definitionId: string,
  shape: DataShape,
  source: DataSource,
) {
  // A report over a set of sites reads every member on its own; Explore
  // takes the whole set in one query.
  return (
    source.type !== "sites" &&
    definitionsForShape(shape, source.type).some(
      ({ id }) => id === definitionId,
    )
  );
}

/** One figure: `value`. */
export function scalar(
  id: string,
  source: DataSource,
  definitionId: string,
  extra: WithContext = {},
): RecipeQuery {
  const name = EXPLORE_METRICS[definitionId];
  return name && !hasReport(definitionId, "scalar", source)
    ? explore(id, source, "visit", {
        ...extra,
        measures: { value: metric(name) },
      })
    : fixed(id, source, definitionId, "scalar", extra);
}

/** The same figure per period: `time` and `value`. */
export function overTime(
  id: string,
  source: DataSource,
  definitionId: string,
  extra: WithContext & { readonly interval?: string } = {},
): RecipeQuery {
  const { interval = "day", ...rest } = extra;
  const name = EXPLORE_METRICS[definitionId];
  return name && !hasReport(definitionId, "time-series", source)
    ? explore(id, source, "visit", {
        ...rest,
        dimensions: { time: visitField("visitedAt") },
        measures: { value: metric(name) },
        interval,
      })
    : fixed(id, source, definitionId, "time-series", rest);
}

/** A figure per category, most first: `category` and `value`. */
export function byCategory(
  id: string,
  source: DataSource,
  definitionId: string,
  dimension: string,
  extra: WithContext = {},
): RecipeQuery {
  const field = EXPLORE_DIMENSIONS[dimension];
  const report =
    dimension === "site" ? source.type === "team" : source.type === "site";
  return report || !field
    ? fixed(id, source, definitionId, "category-series", {
        ...extra,
        semanticParams: { dimension },
      })
    : explore(id, source, "visit", {
        ...extra,
        dimensions: { category: visitField(field) },
        measures: { value: metric(EXPLORE_METRICS[definitionId] ?? "views") },
        top: "value",
      });
}

/** Rows of two datasets with the same keys, side by side. A left join keeps the
 * first one's rows, those without a value included. Without a key, both have
 * one row. */
export const align = (
  id: string,
  inputs: readonly [string, string],
  key: string | readonly string[],
  rightFields: Readonly<Record<string, string>>,
  mode: "inner" | "left" | "full" = "inner",
): RecipeStep => ({
  id,
  kind: "align",
  inputs,
  params: {
    mode: key.length ? mode : "inner",
    keys: [key].flat().map((name) => ({ left: name, right: name })),
    matchAbsent: key.length && mode !== "inner" ? "tagged" : "never",
    broadcast: key.length ? "none" : "right",
    rightFields: Object.entries(rightFields).map(([fieldId, as]) => ({
      fieldId,
      as,
    })),
  },
});

/** One calculated column over the rows of `input`. */
export const formula = (
  id: string,
  input: string,
  fieldId: string,
  expression: string,
  variables: readonly string[],
): RecipeStep => ({
  id,
  kind: "formula",
  inputs: [input],
  params: {
    dialect: "expr-v1",
    outputs: [
      {
        fieldId,
        expression,
        variables: variables.map((name) => ({
          name,
          ref: { datasetId: input, fieldId: name },
        })),
      },
    ],
  },
});

/** One whole-window figure divided by another: `value`. */
export const ratio = (id: string, top: string, bottom: string): RecipeStep => ({
  id,
  kind: "formula",
  inputs: [top, bottom],
  params: {
    dialect: "legacy-af",
    outputs: [
      {
        fieldId: "value",
        expression: "A / B",
        variables: [
          { name: "A", ref: { datasetId: top, fieldId: "value" } },
          { name: "B", ref: { datasetId: bottom, fieldId: "value" } },
        ],
      },
    ],
  },
});

/** A calculation along time (or, for `rank`, among one period's series). */
export const along = (
  id: string,
  input: string,
  operation: "cumulativeSum" | "rollingAvg" | "difference" | "rank",
  as: string,
  extra: {
    readonly partitionBy?: readonly string[];
    readonly frame?: number;
  } = {},
): RecipeStep => ({
  id,
  kind: "window",
  inputs: [input],
  params: {
    operation,
    fieldId: "value",
    as,
    partitionBy: extra.partitionBy ?? [],
    order: [
      operation === "rank"
        ? { fieldId: "value", direction: "desc", absent: "last" }
        : { fieldId: "time", direction: "asc", absent: "last" },
    ],
    ...(extra.frame ? { frame: extra.frame, warmup: "partial" } : {}),
  },
});

/** The largest series over the window; the rest becomes "Other" when the
 * rows are known to be the whole. */
export const topSeries = (
  id: string,
  input: string,
  limit: number,
  other: "off" | "verified",
): RecipeStep => ({
  id,
  kind: "seriesSplit",
  inputs: [input],
  params: {
    seriesField: "series",
    periodKeys: ["time"],
    weightField: "value",
    limit,
    other,
  },
});

/** Keep named categories only. The comparison also excludes missing and null cells. */
export const nonEmptyText = (
  id: string,
  input: string,
  fieldId: string,
): RecipeStep => ({
  id,
  kind: "filter",
  inputs: [input],
  params: { mode: "all", predicates: [{ fieldId, operator: "ne", value: "" }] },
});

/** Good, needs improvement and poor, as on the performance page. */
export function vitalBands(definitionId: string) {
  const name = definitionId.slice("performance.".length);
  const { good, poor } =
    METRIC_THRESHOLDS[name as keyof typeof METRIC_THRESHOLDS];
  const band = (
    value: number,
    role: "threshold-good" | "threshold-warn" | "threshold-bad",
  ) => ({ value, color: { kind: "semanticRole" as const, role } });
  return {
    poor,
    threshold: [
      band(0, "threshold-good"),
      band(good, "threshold-warn"),
      band(poor, "threshold-bad"),
    ],
  };
}
