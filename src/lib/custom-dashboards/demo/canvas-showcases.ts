import {
  type DashboardCardV2,
  dashboardCardV2Schema,
  type DashboardConfigV2,
  dashboardConfigV2Schema,
  serializeDashboardConfigV2,
} from "@/lib/custom-dashboards/contract/config-v2";
import type { CardSize } from "@/lib/custom-dashboards/contract/sizes";
import {
  getCanvasPreset,
  P3_PRESETS,
  type PresetCategory,
  type PresetId,
} from "@/lib/custom-dashboards/contract/visualization-v2";

import { canvasSampleCards, canvasUiTestFixtures } from "./canvas-dev-fixtures";
import {
  CANVAS_FIXTURE_EVENT_KEY,
  CANVAS_FIXTURE_SITE_ID,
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
  canvasCard("step", "Model runs by day / step line", [fromRange], {
    time: ["time"],
    value: ["count"],
  }),
  canvasCard("streamgraph", "Daily runs by model / stream", [timeModel], {
    time: ["time"],
    value: ["count"],
    series: ["model"],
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
  canvasCard(
    "dumbbell",
    "Model count change since yesterday",
    [before, after],
    pairMembers,
    { transforms: [pair], overrides: pairNames },
  ),
  canvasCard(
    "slope",
    "Model run counts / yesterday and today",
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
    isCanvasCategoryDashboard(id) ||
    // The gallery stays listed; its size and option pages open by address.
    isCanvasOptionsDashboard(id) ||
    (isCanvasUiTestPage(id) && import.meta.env.VITE_CANVAS_UI_TESTS !== "1")
  );
}
function isCanvasUiTestPage(id: string): boolean {
  return /^00000000-0000-4000-8000-0000000(0c30[6-8]|e[0-9a-f]{4})$/.test(id);
}
export function isCanvasCategoryDashboard(id: string): boolean {
  return /^00000000-0000-4000-8000-00000000c00[1-8]$/.test(id);
}

export type CanvasGalleryLocale = "en" | "zh";

type Names = readonly [en: string, zh: string];
type Roles = Readonly<Record<string, string | readonly string[]>>;

const NAMES = {
  views: ["Page views", "浏览量"],
  visitors: ["Visitors", "访客数"],
  sessions: ["Sessions", "会话数"],
  bounce: ["Bounce rate", "跳出率"],
  bounces: ["Bounces", "跳出数"],
  stay: ["Avg. visit duration", "平均停留时长"],
  depth: ["Views per visitor", "人均浏览量"],
  time: ["Date", "日期"],
  page: ["Page", "页面"],
  referrer: ["Referrer", "来源"],
  source: ["UTM source", "UTM 来源"],
  campaign: ["Campaign", "推广活动"],
  country: ["Country", "国家或地区"],
  browser: ["Browser", "浏览器"],
  os: ["Operating system", "操作系统"],
  device: ["Device", "设备"],
  shortest: ["Shortest", "最短"],
  longest: ["Longest", "最长"],
  typical: ["Average", "平均"],
  latency: ["Response time", "响应时间"],
  tokens: ["Tokens per reply", "单次回复 Token"],
  requests: ["Requests", "请求数"],
  model: ["AI model", "AI 模型"],
  channel: ["Channel", "调用渠道"],
  rating: ["Rating change", "评分变化"],
  site: ["Site", "站点"],
  conversion: ["Signup rate", "注册转化率"],
  signups: ["Signups", "注册数"],
  purchases: ["Purchases", "购买数"],
  lcp: ["LCP", "LCP"],
  inp: ["INP", "INP"],
  cls: ["CLS", "CLS"],
  ttfb: ["TTFB", "TTFB"],
} as const satisfies Record<string, Names>;
type NameKey = keyof typeof NAMES;

/**
 * The showcase dashboard: website analytics scenarios over the demo store,
 * each opened by a note, mixing sizes and repeating a chart where a scenario
 * calls for it. Cards are listed in reading order, by their top-left cell, so
 * the dense six-column grid fills two rows at a time without a gap.
 */
function galleryCards(locale: CanvasGalleryLocale) {
  const say = ([en, zh]: Names) => (locale === "zh" ? zh : en);
  const site = { type: "site", siteId: CANVAS_FIXTURE_SITE_ID } as const;
  const team = { type: "team", teamId: "demo-team-001" } as const;
  const inherit = { filterMode: "inherit" } as const;
  const mobile = { filterDsl: 'client.deviceType eq "mobile"' } as const;
  const mainstream = {
    filterDsl:
      'client.browser in ["Chrome", "Safari", "Edge", "Firefox", "Opera"]',
  } as const;
  const previous = { comparison: "previous" } as const;
  const tagged = { filterDsl: 'utm.source neq ""' } as const;
  const promoted = { filterDsl: 'utm.campaign neq ""' } as const;
  type Context = Record<string, unknown>;

  const explore = (definition: Context, context: Context = {}, id = "q") => ({
    id,
    kind: "explore",
    source: site,
    context: { ...inherit, ...context },
    definition: { measures: [], dimensions: [], ...definition },
  });
  const visits = (definition: Context, context?: Context) =>
    explore({ source: "visit", grain: "visit", ...definition }, context);
  const assistant = (definition: Context) =>
    explore({
      source: "event",
      grain: "event",
      eventTargets: [CANVAS_FIXTURE_EVENT_KEY],
      ...definition,
    });
  const metric = (id: string, name: string) => ({
    id,
    operation: "metric",
    metric: name,
  });
  const views = metric("views", "views");
  const visitors = metric("visitors", "visitors");
  const sessions = metric("sessions", "sessions");
  const bounce = metric("bounce", "bounceRate");
  const stay = metric("stay", "avgDurationMs");
  const dimension = (id: string, field: string) => ({
    id,
    field: { kind: "visit", field },
  });
  const page = dimension("page", "pathname");
  const referrer = dimension("referrer", "referrerHost");
  const utmSource = dimension("source", "utmSource");
  const campaign = dimension("campaign", "utmCampaign");
  const country = dimension("country", "country");
  const browser = dimension("browser", "browser");
  const os = dimension("os", "os");
  const device = dimension("device", "deviceType");
  const duration = { kind: "visit", field: "durationMs" } as const;
  const daily = (
    measures: readonly unknown[],
    dimensions: readonly unknown[] = [],
    context?: Context,
  ) =>
    visits(
      {
        dimensions: [dimension("time", "visitedAt"), ...dimensions],
        interval: "day",
        measures,
      },
      context,
    );
  const by = (
    dimensions: readonly unknown[],
    measures: readonly unknown[] = [views],
    sortBy?: string,
    context?: Context,
  ) =>
    visits(
      {
        dimensions,
        measures,
        ...(sortBy ? { sort: { id: sortBy, direction: "desc" } } : {}),
      },
      context,
    );
  const stayRange = [
    { id: "shortest", operation: "min", field: duration },
    { id: "longest", operation: "max", field: duration },
    { id: "typical", operation: "avg", field: duration },
  ];
  const edges = [0, 5_000, 15_000, 30_000, 60_000, 120_000, 240_000, 480_000];
  const stayShape = (
    operation: string,
    extra: Context = {},
    dimensions: readonly unknown[] = [],
    context?: Context,
  ) =>
    visits(
      {
        dimensions,
        statistics: [{ id: "stat", field: duration, operation, ...extra }],
      },
      context,
    );
  const fixed = (
    definitionId: string,
    shape: string,
    extra: {
      readonly source?: unknown;
      readonly sourceParams?: Record<string, string>;
      readonly semanticParams?: Record<string, string>;
      readonly context?: Context;
    } = {},
  ) => ({
    id: "q",
    kind: definitionId.startsWith("realtime.") ? "realtime" : "fixed",
    source: extra.source ?? site,
    context: { ...inherit, ...extra.context },
    definitionId,
    shape,
    sourceParams: extra.sourceParams ?? {},
    semanticParams: extra.semanticParams ?? {},
  });
  const goal = (
    definitionId: string,
    goalId: string,
    shape = "scalar",
    context?: Context,
  ) =>
    fixed(definitionId, shape, {
      sourceParams: { goalId },
      semanticParams: { basis: "sessions" },
      context,
    });
  const perSite = (definitionId: string) =>
    fixed(definitionId, "category-series", {
      source: team,
      semanticParams: { dimension: "site" },
    });
  const model = canvasProperty("model", "/model", "string");
  const perModel = assistant({
    dimensions: [
      model,
      { id: "channel", field: { kind: "event", field: "source" } },
    ],
    measures: [
      canvasNumeric("latency", "avg", "/durationMs"),
      canvasNumeric("tokens", "avg", "/tokens"),
      canvasCount("requests"),
    ],
  });
  const byModel = assistant({
    dimensions: [model],
    measures: [
      canvasCount("requests"),
      canvasNumeric("latency", "avg", "/durationMs"),
      canvasNumeric("tokens", "sum", "/tokens"),
    ],
  });
  const dailyModel = assistant({
    dimensions: [canvasTime(), model],
    interval: "day",
    measures: [canvasCount("requests")],
  });
  const aiTotals = assistant({
    measures: [
      canvasCount("requests"),
      canvasNumeric("latency", "avg", "/durationMs"),
      canvasNumeric("tokens", "sum", "/tokens"),
    ],
  });
  const ranked = (measure: string, series: string) => ({
    id: "ranked",
    kind: "window",
    inputs: ["q"],
    params: {
      operation: "rank",
      fieldId: measure,
      as: "rank",
      partitionBy: ["time"],
      order: [{ fieldId: measure, direction: "desc", absent: "last" }],
      ties: "dense",
    },
    series,
  });
  const bands = (limits: readonly number[]) =>
    limits.map((value, index) => ({
      value,
      color: {
        kind: "semanticRole",
        role: `threshold-${["good", "warn", "bad"][index]}`,
      },
    }));
  const percent = { format: "percent" };
  const time = { format: "duration" };
  const named = (key: NameKey, style: Context = {}) => ({
    label: say(NAMES[key]),
    ...style,
  });

  const cards: DashboardCardV2[] = [];
  const items: { cardId: string; size: CardSize }[] = [];
  const card = (
    preset: PresetId,
    size: CardSize,
    title: Names,
    query: unknown,
    roles: Roles,
    extra: {
      readonly options?: Context;
      readonly styles?: Readonly<Record<string, Context>>;
      readonly transforms?: readonly unknown[];
      readonly from?: string;
    } = {},
  ) => {
    const datasetId = extra.from ?? "q";
    const fields = [...new Set(Object.values(roles).flat())];
    const repeat = cards.filter(
      ({ visualization }) =>
        visualization.mode === "preset" && visualization.presetId === preset,
    ).length;
    const id = repeat ? `${preset}-${repeat + 1}` : preset;
    cards.push(
      dashboardCardV2Schema.parse({
        id,
        title: say(title),
        queries: query ? [query] : [],
        transforms: extra.transforms ?? [],
        visualization: {
          mode: "preset",
          presetId: preset,
          presetVersion: 1,
          bindings: Object.fromEntries(
            Object.entries(roles).map(([role, value]) => [
              role,
              [value].flat().map((fieldId) => ({ datasetId, fieldId })),
            ]),
          ),
          options: extra.options ?? {},
          overrides: fields.flatMap((fieldId) => {
            const style = {
              ...(fieldId in NAMES ? named(fieldId as NameKey) : {}),
              ...extra.styles?.[fieldId],
            };
            return Object.keys(style).length
              ? [{ ref: { datasetId, fieldId }, style }]
              : [];
          }),
        },
      }),
    );
    items.push({ cardId: id, size });
  };
  const note = (title: Names, text: Names) =>
    card("text", "tall", title, null, {}, { options: { text: say(text) } });
  const bumpCard = (
    size: CardSize,
    title: Names,
    query: unknown,
    measure: string,
    series: string,
  ) => {
    const { series: _series, ...transform } = ranked(measure, series);
    card(
      "bump",
      size,
      title,
      query,
      { time: "time", rank: "rank", series },
      { from: "ranked", transforms: [transform] },
    );
  };

  // ── Operations overview ──────────────────────────────────────────────
  note(
    ["Operations overview", "运营总览"],
    [
      "For site owners: today's numbers, the trend against last period, and every site of the team side by side.",
      "给站长和管理者：关键数字、与上一周期的走势对比，以及团队旗下各站点的横向比较。",
    ],
  );
  card(
    "line",
    "bigCube",
    ["Page views vs. previous period", "浏览量与上一周期"],
    daily([views], [], previous),
    { time: "time", value: "views" },
  );
  card(
    "metric",
    "cube",
    ["Page views", "浏览量"],
    daily([views], [], previous),
    { value: "views", trend: "views" },
  );
  card(
    "metric",
    "cube",
    ["Visitors online now", "当前在线访客"],
    fixed("realtime.active-visitors", "scalar"),
    { value: "value" },
  );
  card(
    "metric-list",
    "tall",
    ["Site at a glance", "站点概况"],
    by([], [views, visitors, sessions, bounce, stay], undefined, previous),
    { values: ["views", "visitors", "sessions", "bounce", "stay"] },
    { styles: { bounce: named("bounce", percent), stay: named("stay", time) } },
  );
  card(
    "metric",
    "cube",
    ["Sessions", "会话数"],
    by([], [sessions], undefined, previous),
    { value: "sessions" },
  );
  card(
    "gauge",
    "cube",
    ["Bounce rate", "跳出率"],
    by([], [bounce]),
    { value: "bounce" },
    {
      options: { range: { min: 0, max: 1 }, target: 0.45 },
      styles: { bounce: named("bounce", percent) },
    },
  );
  card(
    "area",
    "bigCube",
    ["Team traffic, all sites", "团队全部站点流量"],
    fixed("traffic.views", "time-series", { source: team }),
    { time: "time", value: "value" },
    { styles: { value: named("views") } },
  );
  card(
    "donut",
    "tall",
    ["Views by site", "各站点浏览量"],
    perSite("traffic.views"),
    { category: "category", weight: "value" },
    { styles: { category: named("site"), value: named("views") } },
  );
  card(
    "lollipop",
    "tall",
    ["Visitors by site", "各站点访客"],
    perSite("traffic.visitors"),
    { category: "category", value: "value" },
    { styles: { category: named("site"), value: named("visitors") } },
  );
  card(
    "combo",
    "bigCube",
    ["Page views and bounce rate", "浏览量与跳出率"],
    daily([views, bounce]),
    { time: "time", value: ["views", "bounce"] },
    {
      styles: {
        bounce: named("bounce", { axis: "right", ...percent }),
      },
    },
  );

  card(
    "line",
    "bigCube",
    ["Views, sessions and bounces", "浏览量、会话与跳出"],
    daily([views, sessions, metric("bounces", "bounces")]),
    { time: "time", value: ["views", "sessions", "bounces"] },
  );
  card(
    "line",
    "bigCube",
    ["Page views by browser", "各浏览器浏览趋势"],
    daily([views], [browser], mainstream),
    { time: "time", value: "views", series: "browser" },
  );
  card(
    "area",
    "bigCube",
    ["Device share over time", "设备占比变化"],
    daily([views], [device]),
    { time: "time", value: "views", series: "device" },
    { options: { stack: "percent" } },
  );

  // ── Growth and marketing ─────────────────────────────────────────────
  note(
    ["Growth & marketing", "增长与营销"],
    [
      "For marketers: where traffic comes from, which campaigns convert, and where signups drop off. Ratios here are formulas over two measures.",
      "给市场团队：流量从哪来、哪些推广带来转化、注册在哪一步流失。比率类卡片由两个指标的计算公式得出。",
    ],
  );
  card(
    "funnel",
    "bigCube",
    ["Signup funnel", "注册漏斗"],
    fixed("funnel.steps", "ordered-steps", {
      sourceParams: { funnelId: "demo-funnel-signup" },
    }),
    { step: "step" },
  );
  card(
    "metric",
    "cube",
    ["Signup rate", "注册转化率"],
    goal("goal.conversion-rate", "demo-goal-signup"),
    { value: "value" },
    { styles: { value: named("conversion") } },
  );
  card(
    "metric",
    "cube",
    ["Views per visitor", "人均浏览量"],
    by([], [views, visitors]),
    { value: "depth" },
    {
      from: "ratio",
      styles: {
        depth: named("depth", { format: "decimal", decimals: 2 }),
      },
      transforms: [
        {
          id: "ratio",
          kind: "formula",
          inputs: ["q"],
          params: {
            dialect: "expr-v1",
            outputs: [
              {
                fieldId: "depth",
                expression: "views / visitors",
                variables: [
                  { name: "views", ref: { datasetId: "q", fieldId: "views" } },
                  {
                    name: "visitors",
                    ref: { datasetId: "q", fieldId: "visitors" },
                  },
                ],
              },
            ],
          },
        },
      ],
    },
  );
  card(
    "donut",
    "tall",
    ["Traffic sources", "来源构成"],
    by([referrer], [views], "views"),
    { category: "referrer", weight: "views" },
  );
  card(
    "progress",
    "cube",
    ["Monthly view goal", "浏览量目标"],
    by([], [views]),
    { actual: "views" },
    { options: { target: 15_000 } },
  );
  card(
    "metric",
    "cube",
    ["Purchases", "购买数"],
    goal("goal.converted", "demo-goal-purchase"),
    { value: "value" },
    { styles: { value: named("purchases") } },
  );
  card(
    "ratio-bar",
    "fat",
    ["Campaign sources", "推广来源占比"],
    by([utmSource], [views], "views", tagged),
    { category: "source", weight: "views" },
  );
  card(
    "waterfall",
    "bigCube",
    ["How sources add up", "各来源累计贡献"],
    by([referrer], [sessions], "sessions"),
    { order: "referrer", delta: "sessions" },
  );
  card(
    "pareto",
    "bigCube",
    ["Campaigns that drive traffic", "带来流量的推广活动"],
    by([campaign], [views], "views", promoted),
    { category: "campaign", weight: "views" },
  );
  card(
    "time-bar",
    "fat",
    ["Daily campaign visitors", "每日推广访客"],
    daily([visitors], [], tagged),
    { time: "time", value: "visitors" },
  );

  card(
    "area",
    "bigCube",
    ["Views by campaign source", "各推广来源浏览量"],
    daily([views], [utmSource], tagged),
    { time: "time", value: "views", series: "source" },
    { options: { stack: "stacked" } },
  );
  card(
    "category-bar",
    "bigCube",
    ["Referrers, three measures", "各来源的访客、会话与浏览"],
    by([referrer], [visitors, sessions, views], "views"),
    { category: "referrer", value: ["visitors", "sessions", "views"] },
    { options: { stack: "grouped", orientation: "horizontal" } },
  );
  card(
    "category-bar",
    "bigCube",
    ["Campaigns by device", "各推广活动的设备分布"],
    by([campaign, device], [views], undefined, promoted),
    { category: "campaign", value: "views", series: "device" },
    { options: { stack: "grouped", orientation: "vertical" } },
  );

  // ── Content ──────────────────────────────────────────────────────────
  note(
    ["Content", "内容"],
    [
      "For editors: which pages are read, on which days, and whether readers come back.",
      "给内容运营：哪些页面被阅读、哪几天访问最多、读者是否回访。",
    ],
  );
  card(
    "table",
    "bigCube",
    ["Top pages", "热门页面"],
    by([page], [views, visitors, stay], "views"),
    { dimensions: "page", measures: ["views", "visitors", "stay"] },
    { styles: { stay: named("stay", time) } },
  );
  card(
    "lollipop",
    "tall",
    ["Most read pages", "阅读最多的页面"],
    by([page], [visitors], "visitors"),
    { category: "page", value: "visitors" },
  );
  card(
    "calendar-heatmap",
    "bigCube",
    ["Traffic calendar", "访问日历"],
    fixed("traffic.views", "time-series", {
      context: { range: { preset: "90d" } },
    }),
    { date: "time", value: "value" },
    { styles: { value: named("views") } },
  );
  card(
    "retention",
    "bigCube",
    ["Weekly retention", "周留存"],
    fixed("retention.cohorts", "cohort-matrix", {
      semanticParams: { granularity: "week" },
    }),
    { cohort: "cohort" },
  );
  bumpCard(
    "bigCube",
    ["Browser ranking over time", "浏览器排名变化"],
    daily([views], [browser], mainstream),
    "views",
    "browser",
  );
  card("step", "fat", ["Views per day", "每日浏览量阶梯"], daily([views]), {
    time: "time",
    value: "views",
  });
  card(
    "range-band",
    "fat",
    ["Visit duration range", "停留时长区间"],
    daily(stayRange),
    { time: "time", lower: "shortest", upper: "longest", center: "typical" },
    {
      styles: {
        shortest: named("shortest", time),
        longest: named("longest", time),
        typical: named("typical", time),
      },
    },
  );

  // ── Audience ─────────────────────────────────────────────────────────
  note(
    ["Audience", "受众"],
    [
      "For product and design: where visitors are and what they browse with. Any mark filters the whole page when clicked.",
      "给产品和设计：访客在哪里、用什么设备和浏览器。点击任意图形即可筛选整页。",
    ],
  );
  card(
    "geo-map",
    "bigCube",
    ["Where visitors are", "访客分布"],
    by([country], [views], "views"),
    { location: "country", value: "views" },
  );
  card(
    "waffle",
    "cube",
    ["Device mix", "设备构成"],
    by([device], [views], "views"),
    { category: "device", weight: "views" },
    { options: { waffleCells: 100 } },
  );
  card("pie", "cube", ["Devices", "设备占比"], by([device], [views], "views"), {
    category: "device",
    weight: "views",
  });
  card(
    "treemap",
    "tall",
    ["Operating systems", "操作系统"],
    by([os], [views], "views"),
    { hierarchy: "os", weight: "views" },
  );
  card(
    "radar",
    "cube",
    ["Duration by browser", "浏览器停留时长"],
    by([browser], [stay], undefined, mainstream),
    { dimension: "browser", value: "stay" },
    { styles: { stay: named("stay", time) } },
  );
  card(
    "sunburst",
    "cube",
    ["Device and browser", "设备与浏览器"],
    by([device, browser], [views], undefined, mainstream),
    { hierarchy: ["device", "browser"], weight: "views" },
  );
  card(
    "heatmap",
    "bigCube",
    ["Countries and browsers", "国家与浏览器"],
    by([browser, country], [sessions], undefined, mainstream),
    { x: "browser", y: "country", value: "sessions" },
  );
  card(
    "pivot-table",
    "bigCube",
    ["Sessions by country and device", "国家与设备交叉表"],
    by([country, device], [sessions]),
    { rows: "country", columns: "device", values: "sessions" },
  );
  card(
    "category-bar",
    "tall",
    ["Browsers by device", "浏览器的设备分布"],
    by([browser, device], [views], undefined, mainstream),
    { category: "browser", value: "views", series: "device" },
    { options: { stack: "stacked", orientation: "horizontal" } },
  );
  card(
    "dumbbell",
    "tall",
    ["Visitors and views", "访客与浏览量"],
    by([browser], [visitors, views], "views", mainstream),
    { category: "browser", before: "visitors", after: "views" },
  );
  card(
    "slope",
    "tall",
    ["Sessions to views", "从会话到浏览"],
    by([device], [sessions, views], "views"),
    { category: "device", before: "sessions", after: "views" },
  );
  card(
    "icicle",
    "bigCube",
    ["Device to page", "设备到页面"],
    by([device, page]),
    { hierarchy: ["device", "page"], weight: "views" },
  );
  card(
    "range-bar",
    "tall",
    ["Duration span", "停留时长跨度"],
    by([device], stayRange),
    { category: "device", lower: "shortest", upper: "longest" },
    {
      styles: {
        shortest: named("shortest", time),
        longest: named("longest", time),
      },
    },
  );
  card(
    "mosaic",
    "bigCube",
    ["Device by system", "设备与系统"],
    by([device, os]),
    { categoryX: "device", categoryY: "os", weight: "views" },
  );

  card(
    "radar",
    "bigCube",
    ["Browsers across devices", "各设备的浏览器分布"],
    by([browser, device], [views], undefined, mainstream),
    { dimension: "browser", value: "views", series: "device" },
  );
  card(
    "category-bar",
    "bigCube",
    ["Device share by country", "各国家的设备占比"],
    by([country, device]),
    { category: "country", value: "views", series: "device" },
    { options: { stack: "percent", orientation: "horizontal" } },
  );
  card(
    "time-bar",
    "bigCube",
    ["Last 7 days by device", "近 7 天各设备访客"],
    daily([visitors], [device], { range: { preset: "7d" } }),
    { time: "time", value: "visitors", series: "device" },
    { options: { stack: "grouped" } },
  );

  // ── Performance ──────────────────────────────────────────────────────
  note(
    ["Performance", "性能体验"],
    [
      "For developers: Web Vitals rated good, needs work or poor by threshold. Cards can keep a filter of their own, such as mobile only.",
      "给开发者：Web Vitals 按阈值评为良好、待改进或不佳。单张卡片可以固定自己的筛选条件，例如只看移动端。",
    ],
  );
  const vital = (
    size: CardSize,
    key: "lcp" | "inp" | "cls" | "ttfb",
    title: Names,
    limits: readonly number[],
    context?: Context,
  ) =>
    card(
      "metric",
      size,
      title,
      fixed(`performance.${key}`, "scalar", { context }),
      { value: "value" },
      {
        options: { threshold: bands(limits) },
        styles: { value: named(key) },
      },
    );
  vital(
    "cube",
    "lcp",
    ["Largest contentful paint", "最大内容绘制 LCP"],
    [0, 2_500, 4_000],
  );
  vital("cube", "inp", ["Interaction delay", "交互延迟 INP"], [0, 200, 500]);
  card(
    "line",
    "bigCube",
    ["LCP over time", "LCP 趋势"],
    fixed("performance.lcp", "time-series"),
    { time: "time", value: "value" },
    { styles: { value: named("lcp") } },
  );
  card(
    "lollipop",
    "tall",
    ["Top pages on mobile", "移动端热门页面"],
    by([page], [views], "views", mobile),
    { category: "page", value: "views" },
  );
  vital("cube", "cls", ["Layout shift", "布局偏移 CLS"], [0, 0.1, 0.25]);
  vital(
    "cube",
    "ttfb",
    ["Time to first byte", "首字节时间 TTFB"],
    [0, 800, 1_800],
  );
  card(
    "gauge",
    "bigCube",
    ["Mobile LCP", "移动端 LCP"],
    fixed("performance.lcp", "scalar", { context: mobile }),
    { value: "value" },
    {
      options: {
        range: { min: 0, max: 6_000 },
        target: 2_500,
        threshold: bands([0, 2_500, 4_000]),
      },
      styles: { value: named("lcp") },
    },
  );
  card(
    "histogram",
    "bigCube",
    ["Visit duration", "停留时长分布"],
    stayShape("histogram", { edges }),
    { bin: "stat_bin", frequency: "stat_frequency" },
  );
  card(
    "box-plot",
    "bigCube",
    ["Duration spread by browser", "各浏览器时长离散度"],
    stayShape("box_summary", {}, [browser], mainstream),
    {
      group: "browser",
      lower: "stat_lower",
      q1: "stat_q1",
      median: "stat_median",
      q3: "stat_q3",
      upper: "stat_upper",
    },
  );
  card(
    "violin",
    "bigCube",
    ["Duration by device", "各设备停留时长形态"],
    stayShape("density", { edges }, [device]),
    { group: "device", value: "stat_value", density: "stat_density" },
  );
  card(
    "cdf",
    "fat",
    ["Visits finished within", "停留时长累积占比"],
    stayShape("cdf", { edges }),
    { value: "stat_value", cumulativeRatio: "stat_cumulative_ratio" },
  );
  card(
    "streamgraph",
    "bigCube",
    ["Page views by device", "各设备浏览量"],
    daily([views], [device]),
    { time: "time", value: "views", series: "device" },
  );
  card(
    "density",
    "fat",
    ["Duration density, mobile", "移动端停留时长密度"],
    stayShape("density", { edges }, [], mobile),
    { value: "stat_value", density: "stat_density" },
  );

  // ── Custom events ────────────────────────────────────────────────────
  note(
    ["Custom events", "自定义事件"],
    [
      "For product and data teams: chart any property your events carry. Here, the store's AI assistant: speed, token use and answer ratings.",
      "给产品和数据团队：事件携带的任何属性都能画成图。这里是商店 AI 助手的响应速度、Token 用量和回答评分。",
    ],
  );
  card("metric", "cube", ["AI requests", "AI 请求数"], aiTotals, {
    value: "requests",
  });
  card(
    "metric",
    "cube",
    ["Average response time", "平均响应时间"],
    aiTotals,
    { value: "latency" },
    {
      options: { threshold: bands([0, 800, 1_500]) },
      styles: { latency: named("latency", time) },
    },
  );
  card(
    "histogram-2d",
    "bigCube",
    ["Reply time vs. length", "响应时间与回复长度"],
    assistant({
      statistics: [
        {
          id: "stat",
          field: { kind: "property", path: "/durationMs", valueType: "number" },
          operation: "histogram_2d",
          edges: [0, 200, 400, 700, 1_100, 1_600, 2_400, 3_500],
          y: { kind: "property", path: "/tokens", valueType: "number" },
          yEdges: [0, 200, 500, 900, 1_500, 2_200, 3_200, 4_500],
        },
      ],
    }),
    { binX: "stat_bin_x", binY: "stat_bin_y", frequency: "stat_frequency" },
    {
      styles: {
        stat_bin_x: named("latency"),
        stat_bin_y: named("tokens"),
      },
    },
  );
  card(
    "diverging-bar",
    "tall",
    ["Answer rating", "回答评分变化"],
    assistant({
      dimensions: [model],
      measures: [canvasNumeric("rating", "avg", "/scoreDelta")],
    }),
    { category: "model", signedValue: "rating" },
  );
  card(
    "metric",
    "cube",
    ["Tokens used", "Token 总量"],
    aiTotals,
    { value: "tokens" },
    { styles: { tokens: { label: say(["Tokens", "Token 数"]) } } },
  );
  card(
    "bullet",
    "cube",
    ["Speed target", "速度目标"],
    aiTotals,
    { actual: "latency" },
    {
      options: { range: { min: 0, max: 2_000 }, target: 1_000 },
      styles: { latency: named("latency", time) },
    },
  );
  card(
    "scatter",
    "bigCube",
    ["Models: cost and speed", "模型的用量与速度"],
    perModel,
    { x: "tokens", y: "latency", label: "model", color: "channel" },
    { styles: { latency: named("latency", time) } },
  );
  card(
    "bubble",
    "bigCube",
    ["Requests by model", "模型请求规模"],
    perModel,
    {
      x: "tokens",
      y: "latency",
      size: "requests",
      color: "channel",
      label: "model",
    },
    { styles: { latency: named("latency", time) } },
  );
  card(
    "bubble-matrix",
    "bigCube",
    ["Models across channels", "模型与调用渠道"],
    perModel,
    { x: "channel", y: "model", size: "requests", color: "channel" },
  );
  card(
    "time-bar",
    "bigCube",
    ["Daily requests by model", "各模型每日请求"],
    dailyModel,
    { time: "time", value: "requests", series: "model" },
    { options: { stack: "stacked" } },
  );
  card(
    "line",
    "bigCube",
    ["Response time per day", "每日响应时间"],
    assistant({
      dimensions: [canvasTime()],
      interval: "day",
      measures: [canvasNumeric("latency", "avg", "/durationMs")],
    }),
    { time: "time", value: "latency" },
    { styles: { latency: named("latency", time) } },
  );
  card(
    "table",
    "bigCube",
    ["Model usage", "模型用量明细"],
    byModel,
    { dimensions: "model", measures: ["requests", "latency", "tokens"] },
    {
      styles: {
        latency: named("latency", time),
        tokens: { label: say(["Tokens", "Token 数"]) },
      },
    },
  );

  return { cards, items };
}

export function canvasGalleryDashboard(
  locale: CanvasGalleryLocale,
): CanvasShowcase {
  const { cards, items } = galleryCards(locale);
  const shown = new Set(
    cards.map(({ visualization }) =>
      visualization.mode === "preset" ? visualization.presetId : "",
    ),
  );
  if (
    P3_PRESETS.some(({ id }) => !shown.has(id)) ||
    items.some(({ cardId, size }, index) => {
      const visual = cards[index]!.visualization;
      return (
        cards[index]!.id !== cardId ||
        visual.mode !== "preset" ||
        !getCanvasPreset(visual.presetId)?.allowedSizes.includes(size)
      );
    })
  )
    throw Error("Canvas gallery must show every preset in an allowed size");
  return {
    id: CANVAS_GALLERY_DASHBOARD_ID,
    name: locale === "zh" ? "能力展示" : "Showcase",
    description:
      locale === "zh"
        ? "一个页面，六类场景：看看自定义仪表盘能为运营、市场、内容、产品和开发做什么。"
        : "One page, six scenarios: what custom dashboards do for operations, marketing, content, product and engineering.",
    config: dashboardConfigV2Schema.parse({
      version: 2,
      defaults: { range: { preset: "30d" } },
      cards,
      layout: { baseColumns: 6, items },
    }),
  };
}
export function isCanvasSizeProofDashboard(id: string): boolean {
  return /^00000000-0000-4000-8000-00000000c10[1-8]$/.test(id);
}

/**
 * Visible pages that show every card type in every allowed size, plus each
 * option a renderer draws differently. The 256-card limit keeps them to one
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
    vary("table", "top3", "Top 3 models by recorded runs", {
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
      ["gauge--bigCube", "bigCube"],
      ["gauge_threshold", "bigCube"],
      ["bullet_threshold", "fat"],
      ["bullet--cube", "cube"],
      ["bullet--fat", "fat"],
      ["progress--cube", "cube"],
      ["progress--fat", "fat"],
      ["progress_threshold", "fat"],
    ],
  ],
  [
    "Trends",
    [
      ["streamgraph--fat", "fat"],
      ["step--bigCube", "bigCube"],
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
      ["streamgraph--bigCube", "bigCube"],
      ["combo--fat", "fat"],
      ["combo--bigCube", "bigCube"],
      ["range-band--bigCube", "bigCube"],
      ["range-band--fat", "fat"],
      ["bump--bigCube", "bigCube"],
      ["bump--fat", "fat"],
      ["line_monotone", "fat"],
      ["line_zero-baseline", "fat"],
      ["time-bar_labels", "fat"],
    ],
  ],
  [
    "Comparisons and rankings",
    [
      ["slope--bigCube", "bigCube"],
      ["slope--fat", "fat"],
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
      ["range-bar--tall", "tall"],
      ["range-bar--bigCube", "bigCube"],
      ["range-bar--fat", "fat"],
      ["diverging-bar--bigCube", "bigCube"],
      ["diverging-bar--tall", "tall"],
      ["diverging-bar--fat", "fat"],
      ["slope--tall", "tall"],
      ["category-bar--tall", "tall"],
      ["category-bar_stacked", "bigCube"],
      ["category-bar--bigCube", "bigCube"],
      ["category-bar_percent", "bigCube"],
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
      ["violin--bigCube", "bigCube"],
      ["cdf--bigCube", "bigCube"],
      ["cdf--fat", "fat"],
      ["density--fat", "fat"],
      ["density--bigCube", "bigCube"],
      ["histogram-2d--bigCube", "bigCube"],
      ["histogram-2d--fat", "fat"],
      ["violin--fat", "fat"],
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
      ["text--fat", "fat"],
      ["text_note", "fat"],
      ["text--bigCube", "bigCube"],
      ["retention--bigCube", "bigCube"],
      ["table--bigCube", "bigCube"],
      ["table--fat", "fat"],
      ["table--tall", "tall"],
      ["table_top5", "fat"],
      ["table--cube", "cube"],
      ["table_top3", "bigCube"],
      ["funnel--bigCube", "bigCube"],
      ["funnel--tall", "tall"],
      ["text--cube", "cube"],
      ["funnel--fat", "fat"],
    ],
  ],
] as const;

export function demoCanvasShowcases(
  locale: CanvasGalleryLocale = "en",
): CanvasShowcase[] {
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
    canvasGalleryDashboard(locale),
    ...pages,
    ...canvasUiTestFixtures(cards, variants, canvasSampleCards(cards)),
    ...dashboards,
    {
      id: CANVAS_STRESS_DASHBOARD_ID,
      name: "Canvas 44-card workload",
      description: "All 44 real Demo query presets in one dashboard.",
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
