import {
  type DashboardCardV2,
  dashboardCardV2Schema,
} from "@/lib/custom-dashboards/contract/config-v2";
import type { PresetId } from "@/lib/custom-dashboards/contract/visualization-v2";
import {
  DEMO_CANVAS_EVENT_KEY,
  DEMO_CANVAS_EVENT_SITE_ID,
} from "@/lib/demo/realtime/canvas-events";

const site = { type: "site", siteId: DEMO_CANVAS_EVENT_SITE_ID } as const;
const context = {
  filterMode: "inherit",
  filterDsl: "",
  scopePreference: "auto",
  comparison: "off",
} as const;
const model = {
  id: "model",
  field: { kind: "property", path: "/model", valueType: "string" },
} as const;
const source = {
  id: "source",
  field: { kind: "event", field: "source" },
} as const;
const duration = {
  kind: "property",
  path: "/durationMs",
  valueType: "number",
} as const;
const tokens = {
  kind: "property",
  path: "/tokens",
  valueType: "number",
} as const;
const count = { id: "runs", operation: "count", entity: "event" } as const;
const views = { id: "views", operation: "metric", metric: "views" } as const;
const edges = [0, 100, 250, 500, 1000, 2000, 3500];
const tokenEdges = [0, 100, 300, 750, 1500, 2500, 4500];

function events(definition: Record<string, unknown>) {
  return {
    id: "data",
    kind: "explore",
    source: site,
    context,
    definition: {
      source: "event",
      grain: "event",
      eventTargets: [DEMO_CANVAS_EVENT_KEY],
      measures: [count],
      dimensions: [],
      ...definition,
    },
  };
}

function visits(definition: Record<string, unknown>) {
  return {
    id: "data",
    kind: "explore",
    source: site,
    context,
    definition: {
      source: "visit",
      grain: "visit",
      measures: [views],
      dimensions: [],
      ...definition,
    },
  };
}

function fixed(
  definitionId: string,
  shape: string,
  sourceParams: Record<string, string> = {},
  semanticParams: Record<string, string> = {},
) {
  return {
    id: "data",
    kind: "fixed",
    source: site,
    context,
    definitionId,
    shape,
    sourceParams,
    semanticParams,
  };
}

function distribution(
  operation: string,
  options: Record<string, unknown>,
  dimensions: readonly unknown[] = [],
) {
  return events({
    dimensions,
    measures: [],
    statistics: [{ id: "stat", field: duration, operation, ...options }],
  });
}

type Roles = Readonly<Record<string, string | readonly string[]>>;
function make(
  id: PresetId,
  title: string,
  query: unknown,
  roles: Roles,
  options: Record<string, unknown> = {},
): DashboardCardV2 {
  const bindings = Object.fromEntries(
    Object.entries(roles).map(([role, fields]) => [
      role,
      (typeof fields === "string" ? [fields] : fields).map((fieldId) => ({
        datasetId: "data",
        fieldId,
      })),
    ]),
  );
  return dashboardCardV2Schema.parse({
    id: `canvas-${id}`,
    title,
    queries: query ? [query] : [],
    transforms: [],
    visualization: {
      mode: "preset",
      presetId: id,
      presetVersion: 1,
      bindings,
      options,
    },
  });
}

/** Ranked by the first measure, unless another one is named. */
function pairedMeasures(rankedBy?: string) {
  return events({
    ...(rankedBy ? { sort: { id: rankedBy, direction: "desc" } } : {}),
    dimensions: [model, source],
    measures: [
      { id: "duration", operation: "avg", field: duration },
      { id: "tokens", operation: "avg", field: tokens },
      count,
    ],
  });
}

/** Violins: the density of run duration, one lane per model. */
export const CANVAS_VIOLIN_CARD: DashboardCardV2 = make(
  "violin",
  "Run duration density by model / violins",
  distribution("density", { edges }, [model]),
  { group: "model", value: "stat_value", density: "stat_density" },
);

/** Seed configuration only: every chart fetches existing Demo facts through
 * the real bounded Explore or fixed-card query path. No pre-rendered values. */
export const SPECIAL_CANVAS_CARDS: readonly DashboardCardV2[] = [
  make(
    "histogram",
    "Run duration histogram",
    distribution("histogram", { edges }),
    { bin: "stat_bin", frequency: "stat_frequency" },
  ),
  make(
    "box-plot",
    "Run duration by model",
    distribution("box_summary", {}, [model]),
    {
      group: "model",
      lower: "stat_lower",
      q1: "stat_q1",
      median: "stat_median",
      q3: "stat_q3",
      upper: "stat_upper",
    },
  ),
  make("cdf", "Cumulative run duration", distribution("cdf", { edges }), {
    value: "stat_value",
    cumulativeRatio: "stat_cumulative_ratio",
  }),
  make(
    "density",
    "Run duration probability density",
    distribution("density", { edges }),
    { value: "stat_value", density: "stat_density" },
  ),
  make(
    "histogram-2d",
    "Duration and token usage (paired facts)",
    distribution("histogram_2d", { edges, y: tokens, yEdges: tokenEdges }),
    { binX: "stat_bin_x", binY: "stat_bin_y", frequency: "stat_frequency" },
  ),
  make(
    "scatter",
    "Model and source: mean tokens vs mean duration",
    pairedMeasures(),
    { x: "tokens", y: "duration", label: "model", color: "source" },
  ),
  make(
    "bubble",
    "Token usage, duration, and number of runs",
    pairedMeasures(),
    {
      x: "tokens",
      y: "duration",
      size: "runs",
      color: "source",
      label: "model",
    },
  ),
  make(
    "heatmap",
    "Run counts by model and source",
    events({ dimensions: [model, source] }),
    { x: "model", y: "source", value: "runs" },
  ),
  make(
    "bubble-matrix",
    "Run volume by model and source",
    events({ dimensions: [model, source] }),
    { x: "model", y: "source", size: "runs", color: "source" },
  ),
  make(
    "calendar-heatmap",
    "Visits by reporting day",
    visits({
      dimensions: [{ id: "day", field: { kind: "visit", field: "visitedAt" } }],
      interval: "day",
    }),
    { date: "day", value: "views" },
  ),
  make(
    "geo-map",
    "Recorded visits by country",
    visits({
      dimensions: [
        { id: "location", field: { kind: "visit", field: "country" } },
      ],
    }),
    { location: "location", value: "views" },
  ),
  make(
    "funnel",
    "Signup funnel",
    fixed("funnel.steps", "ordered-steps", { funnelId: "demo-funnel-signup" }),
    { step: "step", count: "count", conversion: "conversion" },
  ),
  make(
    "retention",
    "Weekly retention",
    fixed("retention.cohorts", "cohort-matrix", {}, { granularity: "week" }),
    { cohort: "cohort", age: "age", retention: "retention" },
  ),
  make("table", "Model usage and duration", pairedMeasures(count.id), {
    dimensions: ["model", "source"],
    measures: ["runs", "tokens", "duration"],
  }),
  make(
    "pivot-table",
    "Model runs by collection source",
    events({ dimensions: [model, source] }),
    { rows: "model", columns: "source", values: "runs" },
  ),
  make(
    "text",
    "About this demo",
    null,
    {},
    {
      text: "These dashboards query seeded Demo facts. Server runs are independent events; browser runs link to existing visits. Displayed density and cumulative results identify their approximation.",
    },
  ),
  CANVAS_VIOLIN_CARD,
];
