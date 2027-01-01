import type { DataShape } from "./config";

/** duration-ms: time on site (minutes and seconds); latency-ms: web vitals. */
export type DataUnit =
  | "count"
  | "ratio"
  | "duration-ms"
  | "latency-ms"
  | "decimal"
  | "currency-minor";
/** Which direction of change is good; drives delta colouring. */
export type DataPolarity = "higher-better" | "lower-better" | "neutral";
export type DataSourceKind = "site" | "team" | "sites";

/** Extra configuration a definition needs in the editor. */
export type DefinitionParam =
  | "goal" // sourceParams.goalId
  | "funnel" // sourceParams.funnelId
  | "goal-basis" // semanticParams.basis
  | "statistic"; // semanticParams.statistic

export interface DataDefinition {
  readonly id: string;
  readonly category:
    | "traffic"
    | "events"
    | "goals"
    | "funnels"
    | "performance"
    | "realtime"
    | "retention"
    | "revenue"
    | "attribution"
    | "path"
    | "calculated";
  readonly unit: DataUnit;
  readonly polarity: DataPolarity;
  readonly shapes: readonly DataShape[];
  readonly sources: readonly DataSourceKind[];
  /** Shapes available for team sources (subset of `shapes`). */
  readonly teamShapes?: readonly DataShape[];
  /** Shapes available for explicit site sets (summed per site). */
  readonly sitesShapes?: readonly DataShape[];
  readonly params?: readonly DefinitionParam[];
  /** Live data: ignores the dashboard window and filters. */
  readonly realtime?: boolean;
}

function define(
  id: string,
  category: DataDefinition["category"],
  unit: DataUnit,
  polarity: DataPolarity,
  shapes: readonly DataShape[],
  extra: Partial<DataDefinition> = {},
): [string, DataDefinition] {
  return [
    id,
    { id, category, unit, polarity, shapes, sources: ["site"], ...extra },
  ];
}

const COUNT_SHAPES: readonly DataShape[] = [
  "scalar",
  "time-series",
  "category-series",
  "geo-series",
  "matrix",
];
const TEAM_ALL: Partial<DataDefinition> = {
  sources: ["site", "team", "sites"],
  teamShapes: ["scalar"],
  sitesShapes: ["scalar", "time-series"],
};
const TEAM_SERIES: Partial<DataDefinition> = {
  sources: ["site", "team", "sites"],
  // category-series: the team broken down by member site.
  teamShapes: ["scalar", "time-series", "category-series"],
  sitesShapes: ["scalar", "time-series"],
};

/**
 * Data the dashboard can bind today. Only entries with a working adapter are
 * listed: an unlisted definition renders "unsupported" instead of a guess.
 * Team totals sum each site's own distinct counts.
 */
export const DATA_DEFINITIONS: Readonly<Record<string, DataDefinition>> =
  Object.fromEntries([
    define("revenue.gross", "revenue", "currency-minor", "higher-better", [
      "scalar",
      "time-series",
      "category-series",
    ]),
    define("revenue.net", "revenue", "currency-minor", "higher-better", [
      "scalar",
      "time-series",
      "category-series",
    ]),
    define("revenue.refunds", "revenue", "currency-minor", "lower-better", [
      "scalar",
      "time-series",
      "category-series",
    ]),
    define("revenue.orders", "revenue", "count", "higher-better", [
      "scalar",
      "time-series",
      "category-series",
    ]),
    define("revenue.aov", "revenue", "currency-minor", "higher-better", [
      "scalar",
    ]),
    define(
      "attribution.conversions",
      "attribution",
      "decimal",
      "higher-better",
      ["scalar", "time-series", "category-series"],
    ),
    define(
      "attribution.conversion-rate",
      "attribution",
      "ratio",
      "higher-better",
      ["scalar"],
    ),
    define(
      "attribution.revenue",
      "attribution",
      "currency-minor",
      "higher-better",
      ["scalar", "category-series"],
    ),
    define("path.sessions", "path", "count", "neutral", [
      "scalar",
      "category-series",
    ]),
    define("path.total", "path", "count", "neutral", ["scalar"]),
    define("path.started", "path", "count", "neutral", ["scalar"]),
    define("path.average-steps", "path", "decimal", "neutral", ["scalar"]),
    define("path.edges", "path", "count", "neutral", ["category-series"]),
    define(
      "traffic.visitors",
      "traffic",
      "count",
      "higher-better",
      COUNT_SHAPES.filter((shape) => shape !== "matrix"),
      TEAM_SERIES,
    ),
    define(
      "traffic.views",
      "traffic",
      "count",
      "higher-better",
      COUNT_SHAPES,
      TEAM_SERIES,
    ),
    define(
      "traffic.sessions",
      "traffic",
      "count",
      "higher-better",
      COUNT_SHAPES,
      { ...TEAM_ALL, teamShapes: ["scalar", "category-series"] },
    ),
    define(
      "traffic.bounces",
      "traffic",
      "count",
      "lower-better",
      ["scalar", "time-series"],
      TEAM_ALL,
    ),
    define(
      "traffic.bounce-rate",
      "traffic",
      "ratio",
      "lower-better",
      ["scalar", "time-series"],
      TEAM_ALL,
    ),
    define(
      "traffic.avg-duration",
      "traffic",
      "duration-ms",
      "higher-better",
      ["scalar", "time-series"],
      TEAM_ALL,
    ),
    define(
      "traffic.views-per-session",
      "traffic",
      "decimal",
      "higher-better",
      ["scalar", "time-series"],
      TEAM_ALL,
    ),
    define("event.count", "events", "count", "higher-better", [
      "scalar",
      "time-series",
      "category-series",
    ]),
    define("event.types", "events", "count", "neutral", ["scalar"]),
    define("event.sessions", "events", "count", "higher-better", ["scalar"]),
    define("event.visitors", "events", "count", "higher-better", ["scalar"]),
    define("event.avg-per-session", "events", "decimal", "neutral", ["scalar"]),
    define(
      "goal.conversion-rate",
      "goals",
      "ratio",
      "higher-better",
      ["scalar", "time-series"],
      { params: ["goal", "goal-basis"] },
    ),
    define(
      "goal.converted",
      "goals",
      "count",
      "higher-better",
      ["scalar", "time-series"],
      { params: ["goal", "goal-basis"] },
    ),
    define(
      "goal.total",
      "goals",
      "count",
      "neutral",
      ["scalar", "time-series"],
      { params: ["goal", "goal-basis"] },
    ),
    define(
      "funnel.steps",
      "funnels",
      "count",
      "higher-better",
      ["ordered-steps"],
      { params: ["funnel"] },
    ),
    define(
      "performance.lcp",
      "performance",
      "latency-ms",
      "lower-better",
      ["scalar", "time-series"],
      { params: ["statistic"] },
    ),
    define(
      "performance.fcp",
      "performance",
      "latency-ms",
      "lower-better",
      ["scalar", "time-series"],
      { params: ["statistic"] },
    ),
    define(
      "performance.ttfb",
      "performance",
      "latency-ms",
      "lower-better",
      ["scalar", "time-series"],
      { params: ["statistic"] },
    ),
    define(
      "performance.inp",
      "performance",
      "latency-ms",
      "lower-better",
      ["scalar", "time-series"],
      { params: ["statistic"] },
    ),
    define(
      "performance.cls",
      "performance",
      "decimal",
      "lower-better",
      ["scalar", "time-series"],
      { params: ["statistic"] },
    ),
    define(
      "realtime.active-visitors",
      "realtime",
      "count",
      "neutral",
      ["scalar"],
      { realtime: true },
    ),
    define("retention.cohorts", "retention", "ratio", "higher-better", [
      "cohort-matrix",
    ]),
    // Unit and polarity come from the card's own format settings.
    define("calculated", "calculated", "decimal", "neutral", [
      "scalar",
      "time-series",
    ]),
  ]);

/** Definitions that can fill `shape` for a source kind. */
export function definitionsForShape(
  shape: DataShape,
  source: DataSourceKind = "site",
): DataDefinition[] {
  return Object.values(DATA_DEFINITIONS).filter(
    (definition) =>
      definition.sources.includes(source) &&
      (source === "team"
        ? (definition.teamShapes ?? [])
        : source === "sites"
          ? (definition.sitesShapes ?? [])
          : definition.shapes
      ).includes(shape),
  );
}

export function dataDefinition(id: string): DataDefinition | undefined {
  return Object.hasOwn(DATA_DEFINITIONS, id) ? DATA_DEFINITIONS[id] : undefined;
}

/** Relative change; null when the reference is missing or zero. */
export function relativeChange(
  current: number | null,
  reference: number | null,
): number | null {
  if (current === null || reference === null || reference === 0) return null;
  return (current - reference) / Math.abs(reference);
}

export type ChangeTone = "positive" | "negative" | "neutral";

/** Changes shown as 0.0% are flat: no direction and no color. */
export function isFlatChange(change: number): boolean {
  return Math.abs(change) < 0.0005;
}

export function changeTone(
  change: number | null,
  polarity: DataPolarity,
): ChangeTone {
  if (change === null || isFlatChange(change) || polarity === "neutral")
    return "neutral";
  const up = change > 0;
  return up === (polarity === "higher-better") ? "positive" : "negative";
}
