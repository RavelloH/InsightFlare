import {
  type DashboardCardV2,
  type DashboardConfigV2,
  dashboardConfigV2Schema,
  serializeDashboardConfigV2,
} from "@/lib/custom-dashboards/contract/config-v2";
import {
  getCanvasPreset,
  P3_PRESETS,
  type PresetCategory,
} from "@/lib/custom-dashboards/contract/visualization-v2";

import { canvasDevFixtures } from "./canvas-dev-fixtures";
import {
  canvasCard,
  canvasCount,
  canvasEventQuery,
  canvasNumeric,
  canvasProperty,
  canvasTime,
} from "./canvas-showcase-helpers";
import { SPECIAL_CANVAS_CARDS } from "./canvas-showcase-special";

const model = canvasProperty("model", "/model", "string");
const version = canvasProperty("version", "/version", "string");
const source = {
  id: "source",
  field: { kind: "event", field: "source" },
} as const;
const count = canvasCount();
const samples = canvasEventQuery({ measures: [count] });
const measures = canvasEventQuery({
  measures: [
    count,
    canvasNumeric("averageDuration", "avg", "/durationMs"),
    canvasNumeric("totalTokens", "sum", "/tokens"),
  ],
});
const fromRange = canvasEventQuery({
  dimensions: [canvasTime()],
  interval: "day",
  measures: [count],
});
const timeModel = canvasEventQuery({
  dimensions: [canvasTime(), model],
  interval: "day",
  measures: [count],
});
const latestByModel = canvasEventQuery({
  dimensions: [model],
  measures: [count],
});
const timeRange = canvasEventQuery({
  dimensions: [canvasTime()],
  interval: "day",
  measures: [
    canvasNumeric("lower", "min", "/durationMs"),
    canvasNumeric("upper", "max", "/durationMs"),
    canvasNumeric("center", "avg", "/durationMs"),
  ],
});
const modelRange = canvasEventQuery({
  dimensions: [model],
  measures: [
    canvasNumeric("lower", "min", "/durationMs"),
    canvasNumeric("upper", "max", "/durationMs"),
    canvasNumeric("center", "avg", "/durationMs"),
  ],
});
const hierarchy = canvasEventQuery({
  dimensions: [model, version],
  measures: [count],
});
const portfolioCount = canvasEventQuery({
  dimensions: [canvasTime()],
  interval: "day",
  measures: [
    count,
    { id: "models", operation: "count_distinct", field: model.field },
  ],
});
const before = canvasEventQuery(
  { dimensions: [model], measures: [canvasCount("before")] },
  { id: "before", context: { range: { preset: "yesterday" } } },
);
const after = canvasEventQuery(
  { dimensions: [model], measures: [canvasCount("after")] },
  { id: "after", context: { range: { preset: "today" } } },
);
const pair = {
  id: "paired",
  kind: "align",
  inputs: ["before", "after"],
  params: {
    mode: "full",
    keys: [{ left: "model", right: "model" }],
    matchAbsent: "never",
    broadcast: "none",
    rightFields: [{ fieldId: "after", as: "after" }],
  },
};
const pairMembers = {
  category: [["paired", "model"]],
  before: [["paired", "before"]],
  after: [["paired", "after"]],
} as const;
const ordinalRank = {
  id: "ranked",
  kind: "window",
  inputs: ["q"],
  params: {
    operation: "rank",
    fieldId: "count",
    as: "rank",
    partitionBy: ["time"],
    order: [{ fieldId: "count", direction: "desc", absent: "last" }],
    ties: "dense",
  },
};
const sumDelta = canvasEventQuery({
  dimensions: [canvasTime()],
  interval: "day",
  measures: [canvasNumeric("delta", "sum", "/scoreDelta")],
});
const signedAvg = canvasEventQuery({
  dimensions: [model],
  measures: [canvasNumeric("score", "avg", "/scoreDelta")],
});

/** A readable legend and tooltip name for a demo field. */
const named = (datasetId: string, fieldId: string, label: string) => ({
  ref: { datasetId, fieldId },
  style: { label },
});
const rangeNames = [
  named("q", "lower", "Fastest run"),
  named("q", "upper", "Slowest run"),
  named("q", "center", "Mean duration"),
];
const pairNames = [
  named("paired", "before", "Yesterday"),
  named("paired", "after", "Today"),
];

export const BASE_CANVAS_CARDS: readonly DashboardCardV2[] = [
  canvasCard(
    "metric",
    "Recorded model runs",
    [samples],
    { value: ["count"] },
    {
      description: "All selected model-run events in the report window.",
    },
  ),
  canvasCard(
    "metric-list",
    "Runs, latency and tokens",
    [measures],
    { values: ["count", "averageDuration", "totalTokens"] },
    {
      overrides: [
        {
          ref: { datasetId: "q", fieldId: "count" },
          style: { label: "Model runs" },
        },
        {
          ref: { datasetId: "q", fieldId: "averageDuration" },
          style: { label: "Mean duration", format: "duration" },
        },
        {
          ref: { datasetId: "q", fieldId: "totalTokens" },
          style: { label: "Tokens" },
        },
      ],
    },
  ),
  canvasCard(
    "gauge",
    "Mean latency / 750 ms target",
    [measures],
    { value: ["averageDuration"] },
    {
      options: { range: { min: 0, max: 1500 }, target: 750 },
      overrides: [
        {
          ref: { datasetId: "q", fieldId: "averageDuration" },
          style: { format: "duration" },
        },
      ],
    },
  ),
  canvasCard(
    "bullet",
    "Mean latency vs. 750 ms target",
    [measures],
    { actual: ["averageDuration"] },
    {
      options: { range: { min: 0, max: 1500 }, target: 750 },
      overrides: [
        {
          ref: { datasetId: "q", fieldId: "averageDuration" },
          style: { format: "duration" },
        },
      ],
    },
  ),
  canvasCard(
    "progress",
    "Runs toward 500",
    [samples],
    { actual: ["count"] },
    {
      options: { target: 500 },
    },
  ),

  canvasCard("line", "Model runs by day", [fromRange], {
    time: ["time"],
    value: ["count"],
  }),
  canvasCard("area", "Model runs across the report window", [fromRange], {
    time: ["time"],
    value: ["count"],
  }),
  canvasCard("time-bar", "Daily model-run counts", [fromRange], {
    time: ["time"],
    value: ["count"],
  }),
  canvasCard("step", "Recorded runs / daily steps", [fromRange], {
    time: ["time"],
    value: ["count"],
  }),
  canvasCard(
    "combo",
    "Daily runs and models observed",
    [portfolioCount],
    { time: ["time"], value: ["count", "models"] },
    {
      overrides: [
        named("q", "count", "Model runs"),
        {
          ref: { datasetId: "q", fieldId: "models" },
          style: { axis: "right", label: "Distinct models" },
        },
      ],
    },
  ),
  canvasCard(
    "range-band",
    "Daily latency / min, mean and max",
    [timeRange],
    {
      time: ["time"],
      lower: ["lower"],
      upper: ["upper"],
      center: ["center"],
    },
    { overrides: rangeNames },
  ),
  canvasCard(
    "bump",
    "Model rank by daily run count",
    [timeModel],
    {
      time: [["ranked", "time"]],
      rank: [["ranked", "rank"]],
      series: [["ranked", "model"]],
    },
    { transforms: [ordinalRank] },
  ),
  canvasCard(
    "streamgraph",
    "Daily runs by model",
    [timeModel],
    { time: ["time"], value: ["count"], series: ["model"] },
    {
      options: { stack: "stream" },
    },
  ),

  canvasCard(
    "category-bar",
    "Runs by model and event source",
    [canvasEventQuery({ dimensions: [model, source], measures: [count] })],
    {
      category: ["model"],
      value: ["count"],
      series: ["source"],
    },
    { options: { stack: "grouped", orientation: "horizontal" } },
  ),
  canvasCard("ranking", "Models ranked by recorded runs", [latestByModel], {
    category: ["model"],
    value: ["count"],
  }),
  canvasCard(
    "slope",
    "Model run counts / yesterday and today",
    [before, after],
    pairMembers,
    { transforms: [pair], overrides: pairNames },
  ),
  canvasCard(
    "dumbbell",
    "Model count change since yesterday",
    [before, after],
    pairMembers,
    { transforms: [pair], overrides: pairNames },
  ),
  canvasCard("lollipop", "Run frequency for each model", [latestByModel], {
    category: ["model"],
    value: ["count"],
  }),
  canvasCard(
    "diverging-bar",
    "Mean signed score change by model",
    [signedAvg],
    { category: ["model"], signedValue: ["score"] },
  ),
  canvasCard(
    "range-bar",
    "Min to max model latency",
    [modelRange],
    { category: ["model"], lower: ["lower"], upper: ["upper"] },
    { overrides: rangeNames },
  ),
  canvasCard("waterfall", "Daily signed score contributions", [sumDelta], {
    order: ["time"],
    delta: ["delta"],
  }),
  canvasCard(
    "pareto",
    "Concentration of runs by model",
    [latestByModel],
    { category: ["model"], weight: ["count"] },
    { overrides: [named("q", "count", "Model runs")] },
  ),
  canvasCard("radar", "Latency profile across models", [modelRange], {
    dimension: ["model"],
    value: ["center"],
  }),

  canvasCard("pie", "Share of model runs", [latestByModel], {
    category: ["model"],
    weight: ["count"],
  }),
  canvasCard("donut", "Run mix by model", [latestByModel], {
    category: ["model"],
    weight: ["count"],
  }),
  canvasCard(
    "ratio-bar",
    "Model composition / proportional bar",
    [latestByModel],
    { category: ["model"], weight: ["count"] },
  ),
  canvasCard(
    "waffle",
    "Model mix in 100 squares",
    [latestByModel],
    { category: ["model"], weight: ["count"] },
    {
      options: { waffleCells: 100 },
    },
  ),
  canvasCard("treemap", "Run volume by model and version", [hierarchy], {
    hierarchy: ["model", "version"],
    weight: ["count"],
  }),
  canvasCard("sunburst", "Model and version hierarchy", [hierarchy], {
    hierarchy: ["model", "version"],
    weight: ["count"],
  }),
  canvasCard("icicle", "Model-version run hierarchy", [hierarchy], {
    hierarchy: ["model", "version"],
    weight: ["count"],
  }),
  canvasCard("mosaic", "Joint model x version frequencies", [hierarchy], {
    categoryX: ["model"],
    categoryY: ["version"],
    weight: ["count"],
  }),
];

const showcaseDefinitions = [
  ["metric", "Canvas / Metrics and targets"],
  ["trend", "Canvas / Trends and rank"],
  ["comparison", "Canvas / Comparisons and rankings"],
  ["composition", "Canvas / Composition"],
  ["distribution", "Canvas / Distribution and actual samples"],
  ["multivariate", "Canvas / Multidimensional views"],
  ["business", "Canvas / Funnels and retention"],
  ["content", "Canvas / Table and text"],
] as const satisfies readonly (readonly [PresetCategory, string])[];

export interface CanvasShowcase {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly config: DashboardConfigV2;
}

const prefix = "00000000-0000-4000-8000-00000000c";
export const CANVAS_STRESS_DASHBOARD_ID = prefix + "999";
export const CANVAS_POOL_PROOF_DASHBOARD_ID = prefix + "998";
export const CANVAS_GALLERY_DASHBOARD_ID = prefix + "000";
/**
 * The personal dashboard list shows one gallery with every card type. The
 * per-category pages, size proofs, stress and pool fixtures stay reachable
 * by id for tests and QA gates but are left out of the list.
 */
export function isHiddenCanvasShowcase(id: string): boolean {
  return (
    id === CANVAS_STRESS_DASHBOARD_ID ||
    id === CANVAS_POOL_PROOF_DASHBOARD_ID ||
    isCanvasSizeProofDashboard(id) ||
    isCanvasCategoryDashboard(id)
  );
}
export function isCanvasCategoryDashboard(id: string): boolean {
  return /^00000000-0000-4000-8000-00000000c00[1-8]$/.test(id);
}

/**
 * The gallery's reading order and sizes: grouped by kind and chosen so the
 * six-column grid fills 23 full rows with no empty cell.
 */
const GALLERY_LAYOUT = [
  ["metric", "cube"],
  ["gauge", "cube"],
  ["progress", "cube"],
  ["bullet", "cube"],
  ["metric-list", "fat"],
  ["line", "fat"],
  ["area", "fat"],
  ["time-bar", "fat"],
  ["step", "fat"],
  ["combo", "fat"],
  ["range-band", "fat"],
  ["bump", "bigCube"],
  ["streamgraph", "bigCube"],
  ["slope", "bigCube"],
  ["category-bar", "tall"],
  ["ranking", "tall"],
  ["dumbbell", "tall"],
  ["lollipop", "tall"],
  ["diverging-bar", "tall"],
  ["range-bar", "tall"],
  ["waterfall", "bigCube"],
  ["pareto", "bigCube"],
  ["radar", "bigCube"],
  ["treemap", "bigCube"],
  ["sunburst", "bigCube"],
  ["pie", "cube"],
  ["donut", "cube"],
  ["waffle", "cube"],
  ["ratio-bar", "cube"],
  ["icicle", "bigCube"],
  ["mosaic", "bigCube"],
  ["histogram", "bigCube"],
  ["box-plot", "bigCube"],
  ["violin", "bigCube"],
  ["histogram-2d", "bigCube"],
  ["scatter", "bigCube"],
  ["bubble", "bigCube"],
  ["cdf", "fat"],
  ["density", "fat"],
  ["heatmap", "bigCube"],
  ["bubble-matrix", "bigCube"],
  ["calendar-heatmap", "bigCube"],
  ["geo-map", "bigCube"],
  ["funnel", "bigCube"],
  ["retention", "bigCube"],
  ["table", "bigCube"],
  ["pivot-table", "bigCube"],
  ["text", "bigCube"],
] as const;
export function isCanvasSizeProofDashboard(id: string): boolean {
  return /^00000000-0000-4000-8000-00000000c10[1-8]$/.test(id);
}

/**
 * Visible pages that show every card type in every allowed size, plus each
 * option a renderer draws differently. The 48-card limit keeps them to one
 * page per kind of card. "type--size" is the default card at that size and
 * "type_variant" is the same card type with one option changed. Each order
 * fills the six-column grid with no empty cell.
 */
export function isCanvasOptionsDashboard(id: string): boolean {
  return /^00000000-0000-4000-8000-00000000c20[1-7]$/.test(id);
}

type Options = Extract<
  DashboardCardV2["visualization"],
  { mode: "preset" }
>["options"];

function optionVariants(cards: readonly DashboardCardV2[]): DashboardCardV2[] {
  const named = (card: DashboardCardV2, variant: string): DashboardCardV2 => {
    const visual = card.visualization;
    if (visual.mode !== "preset") throw Error("Canvas variant needs a preset");
    return { ...card, id: visual.presetId + "_" + variant };
  };
  const vary = (
    presetId: string,
    variant: string,
    title: string,
    options: Options,
  ): DashboardCardV2 => {
    const card = cards.find(({ id }) => id === presetId);
    if (card?.visualization.mode !== "preset")
      throw Error("Unknown Canvas showcase preset " + presetId);
    return named(
      {
        ...card,
        title,
        visualization: {
          ...card.visualization,
          options: { ...card.visualization.options, ...options },
        },
      },
      variant,
    );
  };
  const history = canvasEventQuery(
    { dimensions: [canvasTime()], interval: "day", measures: [count] },
    { id: "history" },
  );
  const trended = (variant: "area" | "sparkline", title: string) =>
    named(
      canvasCard(
        "metric",
        title,
        [samples, history],
        { value: ["count"], trend: [["history", "count"]] },
        { options: { trend: variant } },
      ),
      variant,
    );
  const byModel = (
    presetId: "line" | "area" | "time-bar",
    variant: string,
    title: string,
    options: Options = {},
  ) =>
    named(
      canvasCard(
        presetId,
        title,
        [timeModel],
        { time: ["time"], value: ["count"], series: ["model"] },
        { options },
      ),
      variant,
    );
  const band = (
    value: number,
    role: "threshold-good" | "threshold-warn",
  ): NonNullable<Options["threshold"]>[number] => ({
    value,
    color: { kind: "semanticRole", role },
  });
  return [
    trended("area", "Recorded model runs / area trend"),
    trended("sparkline", "Recorded model runs / sparkline"),
    vary("gauge", "threshold", "Mean latency / 500 and 1000 ms marks", {
      threshold: [band(500, "threshold-good"), band(1000, "threshold-warn")],
    }),
    vary("bullet", "threshold", "Mean latency / 500 and 1000 ms bands", {
      threshold: [band(500, "threshold-good"), band(1000, "threshold-warn")],
    }),
    vary("progress", "threshold", "Runs toward 500 / 250 checkpoint", {
      threshold: [band(250, "threshold-warn")],
    }),
    byModel("line", "series", "Daily runs for each model"),
    byModel("line", "legend-hidden", "Daily runs for each model / no legend", {
      legend: "hide",
    }),
    vary("line", "monotone", "Daily runs / smoothed line", {
      interpolation: "monotone",
    }),
    vary("line", "zero-baseline", "Daily runs / axis from zero", {
      zeroBaseline: true,
    }),
    vary("time-bar", "labels", "Daily runs / value labels", {
      labels: "always",
    }),
    byModel("area", "stacked", "Daily runs by model / stacked", {
      stack: "stacked",
    }),
    byModel("area", "percent", "Daily model share / 100% stacked", {
      stack: "percent",
    }),
    byModel("time-bar", "grouped", "Daily runs by model / grouped bars", {
      stack: "grouped",
    }),
    byModel("time-bar", "stacked", "Daily runs by model / stacked bars", {
      stack: "stacked",
    }),
    byModel("time-bar", "percent", "Daily model share / 100% bars", {
      stack: "percent",
    }),
    vary("category-bar", "vertical", "Runs by model and source / vertical", {
      orientation: "vertical",
      stack: "grouped",
    }),
    vary("category-bar", "stacked", "Runs by model and source / stacked", {
      orientation: "vertical",
      stack: "stacked",
    }),
    vary("category-bar", "percent", "Source share for each model / 100%", {
      orientation: "vertical",
      stack: "percent",
    }),
    vary("ranking", "top3", "Top 3 models by recorded runs", {
      displayLimit: 3,
    }),
    vary("waffle", "50", "Model mix in 50 squares", { waffleCells: 50 }),
    vary("table", "top5", "Model usage / first 5 rows", { displayLimit: 5 }),
    vary("text", "note", "Short note", {
      text: "Text cards hold notes like this one. Every other card on this page reads demo observations.",
    }),
  ];
}

const OPTION_PAGES = [
  [
    "Metrics and targets",
    [
      ["metric--cube", "cube"],
      ["metric--bigCube", "bigCube"],
      ["metric--fat", "fat"],
      ["metric_sparkline", "cube"],
      ["metric_area", "cube"],
      ["metric-list--bigCube", "bigCube"],
      ["metric-list--tall", "tall"],
      ["metric-list--fat", "fat"],
      ["gauge--cube", "cube"],
      ["gauge--fat", "fat"],
      ["gauge--tall", "tall"],
      ["gauge--bigCube", "bigCube"],
      ["gauge_threshold", "fat"],
      ["bullet--tall", "tall"],
      ["bullet_threshold", "bigCube"],
      ["bullet--cube", "cube"],
      ["bullet--fat", "fat"],
      ["bullet--bigCube", "bigCube"],
      ["progress--tall", "tall"],
      ["progress--bigCube", "bigCube"],
      ["progress--cube", "cube"],
      ["progress_threshold", "bigCube"],
      ["progress--fat", "fat"],
    ],
  ],
  [
    "Trends",
    [
      ["line--fat", "fat"],
      ["line--bigCube", "bigCube"],
      ["line_series", "fat"],
      ["line_legend-hidden", "fat"],
      ["area--fat", "fat"],
      ["area_stacked", "bigCube"],
      ["area--bigCube", "bigCube"],
      ["area_percent", "fat"],
      ["time-bar--fat", "fat"],
      ["time-bar_grouped", "fat"],
      ["time-bar_stacked", "bigCube"],
      ["time-bar--bigCube", "bigCube"],
      ["time-bar_percent", "fat"],
      ["step--fat", "fat"],
      ["step--bigCube", "bigCube"],
      ["combo--fat", "fat"],
      ["combo--bigCube", "bigCube"],
      ["range-band--bigCube", "bigCube"],
      ["range-band--fat", "fat"],
      ["bump--bigCube", "bigCube"],
      ["bump--fat", "fat"],
      ["streamgraph--bigCube", "bigCube"],
      ["streamgraph--fat", "fat"],
      ["line_monotone", "fat"],
      ["line_zero-baseline", "fat"],
      ["time-bar_labels", "fat"],
    ],
  ],
  [
    "Comparisons and rankings",
    [
      ["lollipop--fat", "fat"],
      ["lollipop--bigCube", "bigCube"],
      ["lollipop--tall", "tall"],
      ["lollipop--cube", "cube"],
      ["dumbbell--bigCube", "bigCube"],
      ["dumbbell--tall", "tall"],
      ["dumbbell--fat", "fat"],
      ["pareto--fat", "fat"],
      ["pareto--bigCube", "bigCube"],
      ["radar--bigCube", "bigCube"],
      ["radar--cube", "cube"],
      ["waterfall--fat", "fat"],
      ["waterfall--bigCube", "bigCube"],
      ["ranking--tall", "tall"],
      ["ranking_top3", "cube"],
      ["ranking--bigCube", "bigCube"],
      ["ranking--cube", "cube"],
      ["ranking--fat", "fat"],
      ["slope--fat", "fat"],
      ["slope--bigCube", "bigCube"],
      ["slope--tall", "tall"],
      ["range-bar--tall", "tall"],
      ["range-bar--bigCube", "bigCube"],
      ["range-bar--fat", "fat"],
      ["diverging-bar--bigCube", "bigCube"],
      ["diverging-bar--tall", "tall"],
      ["diverging-bar--fat", "fat"],
      ["category-bar--tall", "tall"],
      ["category-bar_stacked", "fat"],
      ["category-bar--bigCube", "bigCube"],
      ["category-bar_percent", "fat"],
      ["category-bar_vertical", "bigCube"],
      ["category-bar--fat", "fat"],
    ],
  ],
  [
    "Composition",
    [
      ["pie--bigCube", "bigCube"],
      ["pie--cube", "cube"],
      ["pie--fat", "fat"],
      ["donut--cube", "cube"],
      ["donut--fat", "fat"],
      ["donut--bigCube", "bigCube"],
      ["donut--tall", "tall"],
      ["ratio-bar--tall", "tall"],
      ["ratio-bar--bigCube", "bigCube"],
      ["ratio-bar--fat", "fat"],
      ["ratio-bar--cube", "cube"],
      ["waffle--cube", "cube"],
      ["waffle--bigCube", "bigCube"],
      ["waffle_50", "bigCube"],
      ["treemap--fat", "fat"],
      ["treemap--tall", "tall"],
      ["treemap--cube", "cube"],
      ["treemap--bigCube", "bigCube"],
      ["sunburst--bigCube", "bigCube"],
      ["sunburst--cube", "cube"],
      ["icicle--bigCube", "bigCube"],
      ["icicle--fat", "fat"],
      ["mosaic--bigCube", "bigCube"],
      ["mosaic--fat", "fat"],
    ],
  ],
  [
    "Distribution",
    [
      ["histogram--fat", "fat"],
      ["histogram--bigCube", "bigCube"],
      ["box-plot--fat", "fat"],
      ["box-plot--bigCube", "bigCube"],
      ["violin--fat", "fat"],
      ["violin--bigCube", "bigCube"],
      ["cdf--bigCube", "bigCube"],
      ["cdf--fat", "fat"],
      ["density--fat", "fat"],
      ["density--bigCube", "bigCube"],
      ["histogram-2d--bigCube", "bigCube"],
      ["histogram-2d--fat", "fat"],
    ],
  ],
  [
    "Multidimensional views",
    [
      ["scatter--fat", "fat"],
      ["scatter--bigCube", "bigCube"],
      ["bubble--fat", "fat"],
      ["bubble--bigCube", "bigCube"],
      ["heatmap--fat", "fat"],
      ["heatmap--bigCube", "bigCube"],
      ["bubble-matrix--bigCube", "bigCube"],
      ["bubble-matrix--fat", "fat"],
      ["calendar-heatmap--fat", "fat"],
      ["calendar-heatmap--bigCube", "bigCube"],
      ["geo-map--bigCube", "bigCube"],
      ["geo-map--fat", "fat"],
    ],
  ],
  [
    "Funnels, tables and text",
    [
      ["pivot-table--bigCube", "bigCube"],
      ["text--tall", "tall"],
      ["text--cube", "cube"],
      ["text--fat", "fat"],
      ["text_note", "cube"],
      ["text--bigCube", "bigCube"],
      ["retention--bigCube", "bigCube"],
      ["table--bigCube", "bigCube"],
      ["table--fat", "fat"],
      ["table--tall", "tall"],
      ["table_top5", "fat"],
      ["funnel--bigCube", "bigCube"],
      ["funnel--tall", "tall"],
      ["funnel--fat", "fat"],
    ],
  ],
] as const;

export function demoCanvasShowcases(): CanvasShowcase[] {
  const cards = [...BASE_CANVAS_CARDS, ...SPECIAL_CANVAS_CARDS].map((card) =>
    card.visualization.mode === "preset"
      ? { ...card, id: card.visualization.presetId }
      : card,
  );
  if (
    cards.length !== P3_PRESETS.length ||
    new Set(cards.map((card) => card.id)).size !== cards.length ||
    P3_PRESETS.some((preset) => !cards.some((card) => card.id === preset.id))
  )
    throw Error("Incomplete Canvas showcase coverage");
  const dashboards = showcaseDefinitions.flatMap(([category, name], index) => {
    const common = cards.filter(
      (card) => getCanvasPreset(card.id)?.category === category,
    );
    const defaults = { range: { preset: "7d" } };
    const user = dashboardConfigV2Schema.parse({
      version: 2,
      defaults,
      cards: common,
      layout: {
        baseColumns: 6,
        items: common.map((card) => ({
          cardId: card.id,
          size: getCanvasPreset(card.id)?.defaultSize,
        })),
      },
    });
    const variants = common.flatMap((card) =>
      (getCanvasPreset(card.id)?.allowedSizes ?? []).map((size) => ({
        card: { ...card, id: card.id + "--" + size },
        size,
      })),
    );
    const proof = dashboardConfigV2Schema.parse({
      version: 2,
      defaults,
      cards: variants.map(({ card }) => card),
      layout: {
        baseColumns: 6,
        items: variants.map(({ card, size }) => ({ cardId: card.id, size })),
      },
    });
    return [
      {
        id: prefix + String(index + 1).padStart(3, "0"),
        name,
        description: "Demo fixture observations. No production data.",
        config: user,
      },
      {
        id: prefix + String(index + 101),
        name: name + " / Size coverage",
        description: "Demo observations in every allowed card footprint.",
        config: proof,
      },
    ];
  });
  const stress = dashboardConfigV2Schema.parse({
    version: 2,
    defaults: { range: { preset: "7d" } },
    cards,
    layout: {
      baseColumns: 6,
      items: cards.map((card) => ({
        cardId: card.id,
        size: getCanvasPreset(card.id)?.defaultSize,
      })),
    },
  });
  if (serializeDashboardConfigV2(stress) === null)
    throw Error("Canvas stress fixture exceeds the production byte budget");
  if (
    GALLERY_LAYOUT.length !== cards.length ||
    GALLERY_LAYOUT.some(
      ([id, size]) =>
        !cards.some((card) => card.id === id) ||
        !getCanvasPreset(id)?.allowedSizes.includes(size),
    )
  )
    throw Error("Canvas gallery must show every preset in an allowed size");
  const gallery = dashboardConfigV2Schema.parse({
    version: 2,
    defaults: { range: { preset: "7d" } },
    cards,
    layout: {
      baseColumns: 6,
      items: GALLERY_LAYOUT.map(([cardId, size]) => ({ cardId, size })),
    },
  });
  const variants = optionVariants(cards);
  const pages = OPTION_PAGES.map(([name, layout], index) => {
    const pageCards = layout.map(([cardId]) => {
      const [presetId, size] = cardId.split("--");
      const card = size
        ? cards.find(({ id }) => id === presetId)
        : variants.find(({ id }) => id === cardId);
      if (!card) throw Error("Unknown Canvas showcase card " + cardId);
      return { ...card, id: cardId };
    });
    return {
      id: prefix + String(index + 201),
      name: "All card types · " + name,
      description:
        "Each card type in every allowed size and with each option it draws differently, using demo observations.",
      config: dashboardConfigV2Schema.parse({
        version: 2,
        defaults: { range: { preset: "7d" } },
        cards: pageCards,
        layout: {
          baseColumns: 6,
          items: layout.map(([cardId, size]) => ({ cardId, size })),
        },
      }),
    };
  });
  const shown = new Set(
    pages.flatMap(({ config }) => config.cards.map(({ id }) => id)),
  );
  if (
    P3_PRESETS.some(({ id, allowedSizes }) =>
      allowedSizes.some((size) => !shown.has(id + "--" + size)),
    ) ||
    variants.some(({ id }) => !shown.has(id))
  )
    throw Error("Canvas option pages must show every size and every variant");
  const pool = dashboardConfigV2Schema.parse({
    version: 2,
    defaults: { range: { preset: "7d" } },
    layout: {
      baseColumns: 6,
      items: [
        { cardId: "line", size: "fat" },
        { cardId: "area", size: "fat" },
      ],
    },
    cards: [
      canvasCard("line", "Original canonical query", [fromRange], {
        time: ["time"],
        value: ["count"],
      }),
      canvasCard(
        "area",
        "Same facts, card-local output",
        [{ ...fromRange, id: "only-this-card" }],
        {
          time: [["sorted-local", "time"]],
          value: [["sorted-local", "count"]],
        },
        {
          transforms: [
            {
              id: "sorted-local",
              kind: "sort",
              inputs: ["only-this-card"],
              params: {
                order: [{ fieldId: "time", direction: "asc", absent: "last" }],
              },
            },
          ],
        },
      ),
    ],
  });
  return [
    {
      id: CANVAS_GALLERY_DASHBOARD_ID,
      name: "All card types",
      description:
        "Every card type on one page, grouped by kind, with demo observations. The pages named after it show every size and option.",
      config: gallery,
    },
    ...pages,
    // TEMPORARY development pages; remove with canvas-dev-fixtures.ts.
    ...canvasDevFixtures(cards),
    ...dashboards,
    {
      id: CANVAS_STRESS_DASHBOARD_ID,
      name: "Canvas 48-card workload",
      description: "All 48 real Demo query presets in one dashboard.",
      config: stress,
    },
    {
      id: CANVAS_POOL_PROOF_DASHBOARD_ID,
      name: "Canvas shared fact-query proof",
      description:
        "Two cards share one source operation while preserving their own transforms.",
      config: pool,
    },
  ];
}
