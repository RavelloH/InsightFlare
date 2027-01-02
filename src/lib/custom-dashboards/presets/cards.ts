import { revenueCurrencies } from "@insightflare/sdk-core/currencies";

import {
  align,
  along,
  byCategory,
  countOf,
  eventTime,
  explore,
  fixed,
  formula,
  hasReport,
  metric,
  nonEmptyText,
  overTime,
  percentile,
  property,
  ratio,
  type RecipeQuery,
  reduce,
  scalar,
  SCOPED_DIMENSIONS,
  sessionField,
  topSeries,
  visitField,
  visitorField,
  vitalBands,
} from "./recipes";
import type {
  CardPresetDefinition,
  CardPresetParam,
  RecipeContext,
  SourceKind,
} from "./types";

const EVERY_SOURCE: readonly SourceKind[] = ["site", "sites", "team"];
const source = (
  accepts: readonly SourceKind[] = EVERY_SOURCE,
  id = "source",
): CardPresetParam => ({ id, kind: "source", accepts });
const site = source(["site"]);
const baseline = source(["site"], "baseline");
const group = source(["team", "sites"]);

const choice = (
  id: string,
  vocabulary: Extract<CardPresetParam, { kind: "choice" }>["vocabulary"],
  values: readonly string[],
  extra: Partial<Extract<CardPresetParam, { kind: "choice" }>> = {},
): CardPresetParam => ({
  id,
  kind: "choice",
  vocabulary,
  values,
  initial: values[0]!,
  ...extra,
});

const COUNTS = ["traffic.visitors", "traffic.views", "traffic.sessions"];
const VIEWS_FIRST = ["traffic.views", "traffic.visitors", "traffic.sessions"];
const FIGURES = [
  ...COUNTS,
  "traffic.bounce-rate",
  "traffic.avg-duration",
  "traffic.views-per-session",
];
const figure = (
  values: readonly string[],
  extra?: Parameters<typeof choice>[3],
) => choice("metric", "definition", values, extra);
const dimension = (values: readonly string[]) => {
  const scoped = values.filter((id) => SCOPED_DIMENSIONS.includes(id));
  return choice("dimension", "dimension", values, {
    valuesFor: { team: scoped, sites: scoped },
  });
};
const interval = choice("interval", "interval", ["day", "week", "month"]);
const vital = choice("metric", "definition", [
  "performance.lcp",
  "performance.inp",
  "performance.cls",
  "performance.fcp",
  "performance.ttfb",
]);
const statistic = choice("statistic", "stat", ["p75", "p50", "p95", "avg"]);
const event: CardPresetParam = { id: "event", kind: "event", source: "source" };
const eventProperty = (
  valueType: "number" | "string",
  id = "property",
): CardPresetParam => ({
  id,
  kind: "property",
  event: "event",
  source: "source",
  valueType,
});

const duration = visitField("durationMs");
/** Per page view, unlike the time on site of a whole session. */
const readTime = reduce("avg", duration);
const views = metric("views");
const time = { time: visitField("visitedAt") };
/** Which series are largest is only known of a complete period, and the
 * previous one is not proven to be: these leave the header Compare aside. */
const uncompared = { comparison: "never" } as const;

/** A figure with its own history behind it, when a report has one. */
function kpi(ctx: RecipeContext, definitionId: string) {
  const from = ctx.source();
  const trend = hasReport(definitionId, "time-series", from);
  return {
    queries: [
      scalar("value", from, definitionId),
      ...(trend ? [overTime("trend", from, definitionId)] : []),
    ],
    bind: {
      value: [["value", "value"] as const],
      ...(trend ? { trend: [["trend", "value"] as const] } : {}),
    },
    options: { trend: trend ? ("sparkline" as const) : ("off" as const) },
  };
}

const vitalQuery = (
  id: string,
  ctx: RecipeContext,
  shape: "scalar" | "time-series",
  statisticId = ctx.text("statistic"),
): RecipeQuery =>
  fixed(id, ctx.source(), ctx.text("metric"), shape, {
    semanticParams: { statistic: statisticId },
  });

const numeric = (ctx: RecipeContext, id = "property") =>
  property(ctx.text(id), "number");

/** A bar for each whole number, as almost all visits need. The chart says how
 * many lie beyond the last. */
const ONE_TO_TEN = Array.from({ length: 11 }, (_, index) => index + 1);

/** Ten equal steps from zero to the largest value the user expects. */
const steps = (max: number) =>
  Array.from({ length: 11 }, (_, index) => (max * index) / 10);

/**
 * Every card preset, in the order lists show them. A preset is a question a
 * site owner asks, not a chart type: one chart may answer several, and its
 * result is an ordinary card the editor opens like any other.
 */
export const CARD_PRESETS: readonly CardPresetDefinition[] = [
  // Overview: how much, when, and whether that is good.
  {
    id: "traffic-kpi",
    version: 1,
    category: "overview",
    featured: true,
    chart: "metric",
    size: "cube",
    params: [source(), figure(FIGURES)],
    build: (ctx) => {
      const id = ctx.text("metric");
      const plan = kpi(ctx, id);
      return {
        chart: "metric",
        ...plan,
        // Explore calls every quotient a ratio; this one is not a share.
        styles:
          id === "traffic.views-per-session"
            ? [
                {
                  field: ["value", "value"],
                  style: { format: "decimal", decimals: 2 },
                },
              ]
            : [],
        titledByData: true,
      };
    },
  },
  {
    id: "traffic-summary",
    version: 1,
    category: "overview",
    chart: "metric-list",
    size: "fat",
    params: [source()],
    build: (ctx) => ({
      chart: "metric-list",
      queries: [
        explore("summary", ctx.source(), "visit", {
          measures: {
            views,
            visitors: metric("visitors"),
            sessions: metric("sessions"),
            bounceRate: metric("bounceRate"),
          },
        }),
      ],
      bind: { values: ["views", "visitors", "sessions", "bounceRate"] },
    }),
  },
  {
    id: "traffic-trend",
    version: 1,
    category: "overview",
    featured: true,
    chart: "area",
    size: "fat",
    params: [source(), figure(FIGURES)],
    build: (ctx) => ({
      chart: "area",
      queries: [overTime("trend", ctx.source(), ctx.text("metric"))],
      bind: { time: ["time"], value: ["value"] },
      titledByData: true,
    }),
  },
  {
    id: "daily-traffic",
    version: 1,
    category: "overview",
    chart: "time-bar",
    size: "fat",
    params: [source(), figure(COUNTS)],
    build: (ctx) => ({
      chart: "time-bar",
      queries: [overTime("trend", ctx.source(), ctx.text("metric"))],
      bind: { time: ["time"], value: ["value"] },
      titledByData: true,
    }),
  },
  {
    id: "views-and-visitors",
    version: 1,
    category: "overview",
    featured: true,
    chart: "combo",
    size: "bigCube",
    params: [source()],
    build: (ctx) => ({
      chart: "combo",
      queries: [
        overTime("views", ctx.source(), "traffic.views"),
        overTime("visitors", ctx.source(), "traffic.visitors"),
      ],
      bind: {
        time: [["views", "time"]],
        value: [
          ["views", "value"],
          ["visitors", "value"],
        ],
      },
    }),
  },
  {
    id: "previous-period",
    version: 1,
    category: "overview",
    chart: "line",
    size: "fat",
    params: [source(), figure(FIGURES)],
    build: (ctx) => ({
      chart: "line",
      queries: [
        overTime("trend", ctx.source(), ctx.text("metric"), {
          context: { comparison: "previous" },
        }),
      ],
      bind: { time: ["time"], value: ["value"] },
    }),
  },
  {
    id: "active-hours",
    version: 1,
    category: "overview",
    featured: true,
    chart: "heatmap",
    size: "bigCube",
    params: [site, figure(["traffic.views", "traffic.sessions"])],
    build: (ctx) => ({
      chart: "heatmap",
      queries: [fixed("hours", ctx.source(), ctx.text("metric"), "matrix")],
      bind: { x: ["x"], y: ["y"], value: ["value"] },
      titledByData: true,
    }),
  },
  {
    id: "activity-calendar",
    version: 2,
    category: "overview",
    chart: "calendar-heatmap",
    size: "bigCube",
    params: [source()],
    build: (ctx) => ({
      chart: "calendar-heatmap",
      queries: [overTime("days", ctx.source(), "traffic.views")],
      bind: { date: ["time"], value: ["value"] },
    }),
  },
  {
    id: "traffic-goal",
    version: 1,
    category: "overview",
    chart: "progress",
    size: "cube",
    params: [
      source(),
      figure(COUNTS),
      {
        id: "target",
        kind: "number",
        min: 1,
        max: 1_000_000_000,
        initial: 10_000,
      },
    ],
    build: (ctx) => ({
      chart: "progress",
      queries: [scalar("actual", ctx.source(), ctx.text("metric"))],
      bind: { actual: ["value"] },
      options: { target: ctx.number("target") },
    }),
  },
  {
    id: "cumulative-traffic",
    version: 1,
    category: "overview",
    chart: "step",
    size: "fat",
    params: [source()],
    build: (ctx) => ({
      chart: "step",
      queries: [overTime("trend", ctx.source(), "traffic.views")],
      transforms: [along("total", "trend", "cumulativeSum", "running")],
      bind: { time: ["time"], value: ["running"] },
    }),
  },

  // Acquisition: where the traffic comes from.
  {
    id: "channel-share",
    version: 1,
    category: "acquisition",
    featured: true,
    chart: "donut",
    size: "fat",
    params: [site, figure(COUNTS)],
    build: (ctx) => ({
      chart: "donut",
      queries: [
        byCategory(
          "channels",
          ctx.source(),
          ctx.text("metric"),
          "source.channel",
        ),
      ],
      bind: { category: ["category"], weight: ["value"] },
      titledByData: true,
    }),
  },
  {
    id: "top-sources",
    version: 2,
    category: "acquisition",
    featured: true,
    chart: "table",
    size: "fat",
    params: [
      source(),
      dimension(["source.domain", "source.link"]),
      figure(["traffic.visitors", "traffic.views"]),
    ],
    build: (ctx) => ranking(ctx),
  },
  {
    id: "campaigns",
    version: 2,
    category: "acquisition",
    chart: "category-bar",
    size: "fat",
    params: [
      source(),
      choice("dimension", "field", ["utmCampaign", "utmSource", "utmMedium"]),
    ],
    build: (ctx) => ({
      chart: "category-bar",
      queries: [
        explore("all", ctx.source(), "visit", {
          dimensions: {
            category: visitField(ctx.text("dimension") as "utmCampaign"),
          },
          measures: { visitors: metric("visitors") },
          top: "visitors",
        }),
      ],
      // Most visits carry no campaign; they would hide the ones that do.
      transforms: [nonEmptyText("tagged", "all", "category")],
      bind: { category: ["category"], value: ["visitors"] },
      options: { orientation: "horizontal", displayLimit: 10 },
    }),
  },
  {
    id: "source-trend",
    version: 1,
    category: "acquisition",
    chart: "time-bar",
    size: "bigCube",
    params: [source(), interval],
    build: (ctx) => ({
      chart: "time-bar",
      queries: [
        explore("all", ctx.source(), "visit", {
          dimensions: { ...time, series: visitField("referrerHost") },
          measures: { value: views },
          context: uncompared,
          interval: ctx.text("interval"),
        }),
      ],
      transforms: [topSeries("top", "all", 5, "verified")],
      bind: { time: ["time"], value: ["value"], series: ["series"] },
      options: { stack: "stacked" },
    }),
  },
  {
    id: "source-quality",
    version: 1,
    category: "acquisition",
    chart: "bubble",
    size: "bigCube",
    params: [source()],
    build: (ctx) => ({
      chart: "bubble",
      queries: [
        explore("sources", ctx.source(), "visit", {
          dimensions: { source: visitField("referrerHost") },
          measures: {
            visitors: metric("visitors"),
            bounceRate: metric("bounceRate"),
            views,
          },
          top: "visitors",
        }),
      ],
      bind: {
        x: ["visitors"],
        y: ["bounceRate"],
        size: ["views"],
        label: ["source"],
      },
      options: { displayLimit: 40 },
    }),
  },
  {
    id: "source-ranking",
    version: 1,
    category: "acquisition",
    chart: "bump",
    size: "bigCube",
    params: [source(), choice("interval", "interval", ["week", "day"])],
    build: (ctx) => ({
      chart: "bump",
      queries: [
        explore("all", ctx.source(), "visit", {
          dimensions: { ...time, series: visitField("referrerHost") },
          measures: { value: views },
          interval: ctx.text("interval"),
        }),
      ],
      transforms: [
        topSeries("top", "all", 6, "off"),
        along("ranked", "top", "rank", "rank", { partitionBy: ["time"] }),
      ],
      bind: { time: ["time"], rank: ["rank"], series: ["series"] },
    }),
  },
  {
    id: "campaign-breakdown",
    version: 1,
    category: "acquisition",
    chart: "sunburst",
    size: "bigCube",
    params: [source()],
    build: (ctx) => ({
      chart: "sunburst",
      queries: [
        explore("campaigns", ctx.source(), "visit", {
          dimensions: {
            medium: visitField("utmMedium"),
            source: visitField("utmSource"),
          },
          measures: { value: views },
          top: "value",
        }),
      ],
      bind: { hierarchy: ["medium", "source"], weight: ["value"] },
    }),
  },

  // Content: what is read, and how thoroughly.
  {
    id: "top-pages",
    version: 1,
    category: "content",
    featured: true,
    chart: "table",
    size: "fat",
    params: [
      source(),
      dimension(["page.path", "page.title", "page.hostname"]),
      figure(VIEWS_FIRST),
    ],
    build: (ctx) => ranking(ctx),
  },
  {
    id: "entry-exit-pages",
    version: 2,
    category: "content",
    chart: "lollipop",
    size: "fat",
    params: [
      site,
      choice("dimension", "dimension", ["page.entry", "page.exit"]),
    ],
    build: (ctx) => ({
      chart: "lollipop",
      queries: [
        byCategory(
          "pages",
          ctx.source(),
          "traffic.sessions",
          ctx.text("dimension"),
        ),
      ],
      bind: { category: ["category"], value: ["value"] },
      options: { displayLimit: 8 },
      titledByData: true,
    }),
  },
  {
    id: "page-concentration",
    version: 1,
    category: "content",
    chart: "pareto",
    size: "bigCube",
    params: [site],
    build: (ctx) => ({
      chart: "pareto",
      queries: [
        byCategory("pages", ctx.source(), "traffic.views", "page.path"),
      ],
      bind: { category: ["category"], weight: ["value"] },
      options: { displayLimit: 12 },
    }),
  },
  {
    id: "page-trend",
    version: 1,
    category: "content",
    chart: "area",
    size: "bigCube",
    params: [source(), interval],
    build: (ctx) => ({
      chart: "area",
      queries: [
        explore("all", ctx.source(), "visit", {
          dimensions: { ...time, series: visitField("pathname") },
          measures: { value: views },
          context: uncompared,
          interval: ctx.text("interval"),
        }),
      ],
      transforms: [topSeries("top", "all", 5, "off")],
      bind: { time: ["time"], value: ["value"], series: ["series"] },
    }),
  },
  {
    id: "page-quality",
    version: 1,
    category: "content",
    chart: "scatter",
    size: "bigCube",
    params: [source()],
    build: (ctx) => ({
      chart: "scatter",
      queries: [
        explore("pages", ctx.source(), "visit", {
          dimensions: { page: visitField("pathname") },
          measures: { views, duration: readTime },
          top: "views",
        }),
      ],
      bind: { x: ["views"], y: ["duration"], label: ["page"] },
      options: { displayLimit: 50 },
    }),
  },
  {
    id: "typical-read-time",
    version: 2,
    category: "content",
    chart: "dumbbell",
    size: "fat",
    params: [source()],
    build: (ctx) => ({
      chart: "dumbbell",
      queries: [
        explore("pages", ctx.source(), "visit", {
          dimensions: { page: visitField("pathname") },
          measures: { views, mean: readTime },
          statistics: { median: { operation: "median", field: duration } },
          top: "views",
        }),
      ],
      bind: { category: ["page"], before: ["median"], after: ["mean"] },
      options: { displayLimit: 6 },
    }),
  },
  {
    id: "read-time-range",
    version: 1,
    category: "content",
    chart: "range-band",
    size: "fat",
    params: [source(), interval],
    build: (ctx) => ({
      chart: "range-band",
      queries: [
        explore("spread", ctx.source(), "visit", {
          dimensions: time,
          statistics: {
            lower: percentile(duration, 0.25),
            center: { operation: "median", field: duration },
            upper: percentile(duration, 0.75),
          },
          interval: ctx.text("interval"),
        }),
      ],
      bind: {
        time: ["time"],
        lower: ["lower"],
        center: ["center"],
        upper: ["upper"],
      },
    }),
  },
  {
    id: "read-time-distribution",
    version: 1,
    category: "content",
    chart: "histogram",
    size: "fat",
    params: [source()],
    build: (ctx) => ({
      chart: "histogram",
      queries: [
        explore("spread", ctx.source(), "visit", {
          statistics: {
            duration: { operation: "histogram", field: duration, bins: 12 },
          },
        }),
      ],
      bind: { bin: ["duration_bin"], frequency: ["duration_frequency"] },
    }),
  },
  {
    id: "read-time-share",
    version: 1,
    category: "content",
    chart: "cdf",
    size: "fat",
    params: [source()],
    build: (ctx) => ({
      chart: "cdf",
      queries: [
        explore("spread", ctx.source(), "visit", {
          statistics: {
            duration: { operation: "cdf", field: duration, bins: 16 },
          },
        }),
      ],
      bind: {
        value: ["duration_value"],
        cumulativeRatio: ["duration_cumulative_ratio"],
      },
    }),
  },

  // Audience: who visits, from where, on what, and whether they return.
  {
    id: "world-map",
    version: 1,
    category: "audience",
    featured: true,
    chart: "geo-map",
    size: "bigCube",
    params: [source(), figure(COUNTS)],
    build: (ctx) => {
      const from = ctx.source();
      const report = from.type === "site";
      return {
        chart: "geo-map",
        queries: [
          report
            ? fixed("places", from, ctx.text("metric"), "geo-series")
            : byCategory("places", from, ctx.text("metric"), "geo.country"),
        ],
        bind: {
          location: [report ? "location" : "category"],
          value: ["value"],
        },
      };
    },
  },
  {
    id: "top-places",
    version: 1,
    category: "audience",
    chart: "table",
    size: "tall",
    params: [
      source(),
      dimension([
        "geo.country",
        "geo.region",
        "geo.city",
        "geo.continent",
        "geo.timezone",
        "geo.organization",
      ]),
      figure(COUNTS),
    ],
    build: (ctx) => ranking(ctx),
  },
  {
    id: "device-share",
    version: 1,
    category: "audience",
    featured: true,
    chart: "ratio-bar",
    size: "fat",
    params: [
      source(),
      figure(VIEWS_FIRST, {
        valuesFor: { team: ["traffic.views"], sites: ["traffic.views"] },
      }),
    ],
    build: (ctx) => ({
      chart: "ratio-bar",
      queries: [
        byCategory(
          "devices",
          ctx.source(),
          ctx.text("metric"),
          "client.deviceType",
        ),
      ],
      bind: { category: ["category"], weight: ["value"] },
      titledByData: true,
    }),
  },
  {
    id: "top-technology",
    version: 1,
    category: "audience",
    chart: "table",
    size: "tall",
    params: [
      source(),
      dimension([
        "client.browser",
        "client.osVersion",
        "client.screenSize",
        "client.language",
      ]),
      figure(COUNTS),
    ],
    build: (ctx) => ranking(ctx),
  },
  {
    id: "browser-share",
    version: 1,
    category: "audience",
    chart: "pie",
    size: "cube",
    params: [source()],
    build: (ctx) => ({
      chart: "pie",
      queries: [
        byCategory("browsers", ctx.source(), "traffic.views", "client.browser"),
      ],
      bind: { category: ["category"], weight: ["value"] },
      titledByData: true,
    }),
  },
  {
    id: "language-profile",
    version: 1,
    category: "audience",
    chart: "radar",
    size: "bigCube",
    params: [
      site,
      choice("dimension", "dimension", [
        "client.language",
        "client.browser",
        "geo.continent",
      ]),
    ],
    build: (ctx) => ({
      chart: "radar",
      queries: [
        byCategory(
          "profile",
          ctx.source(),
          "traffic.visitors",
          ctx.text("dimension"),
        ),
      ],
      bind: { dimension: ["category"], value: ["value"] },
    }),
  },
  {
    id: "device-mix",
    version: 1,
    category: "audience",
    chart: "waffle",
    size: "cube",
    params: [source()],
    build: (ctx) => ({
      chart: "waffle",
      queries: [
        byCategory(
          "devices",
          ctx.source(),
          "traffic.views",
          "client.deviceType",
        ),
      ],
      bind: { category: ["category"], weight: ["value"] },
    }),
  },
  {
    id: "browsers-by-device",
    version: 1,
    category: "audience",
    chart: "mosaic",
    size: "bigCube",
    params: [source()],
    build: (ctx) => ({
      chart: "mosaic",
      queries: [
        explore("mix", ctx.source(), "visit", {
          dimensions: {
            device: visitField("deviceType"),
            browser: visitField("browser"),
          },
          measures: { value: views },
          top: "value",
        }),
      ],
      bind: {
        categoryX: ["device"],
        categoryY: ["browser"],
        weight: ["value"],
      },
    }),
  },
  {
    id: "places-breakdown",
    version: 1,
    category: "audience",
    chart: "treemap",
    size: "bigCube",
    params: [source()],
    build: (ctx) => ({
      chart: "treemap",
      queries: [
        explore("places", ctx.source(), "visit", {
          dimensions: {
            country: visitField("country"),
            region: visitField("region"),
          },
          measures: { value: views },
          top: "value",
        }),
      ],
      bind: { hierarchy: ["country", "region"], weight: ["value"] },
    }),
  },
  {
    id: "technology-breakdown",
    version: 1,
    category: "audience",
    chart: "icicle",
    size: "bigCube",
    params: [source()],
    build: (ctx) => ({
      chart: "icicle",
      queries: [
        explore("mix", ctx.source(), "visit", {
          dimensions: {
            device: visitField("deviceType"),
            os: visitField("os"),
            browser: visitField("browser"),
          },
          measures: { value: views },
          top: "value",
        }),
      ],
      bind: { hierarchy: ["device", "os", "browser"], weight: ["value"] },
    }),
  },
  {
    id: "country-by-device",
    version: 1,
    category: "audience",
    chart: "pivot-table",
    size: "bigCube",
    params: [source()],
    build: (ctx) => ({
      chart: "pivot-table",
      queries: [
        explore("mix", ctx.source(), "visit", {
          dimensions: {
            country: visitField("country"),
            device: visitField("deviceType"),
          },
          measures: { value: metric("visitors") },
          top: "value",
        }),
      ],
      bind: { rows: ["country"], columns: ["device"], values: ["value"] },
    }),
  },
  {
    id: "returning-visitors",
    version: 1,
    category: "audience",
    featured: true,
    chart: "retention",
    size: "bigCube",
    params: [site, choice("interval", "interval", ["week", "day"])],
    build: (ctx) => ({
      chart: "retention",
      queries: [
        fixed("cohorts", ctx.source(), "retention.cohorts", "cohort-matrix", {
          semanticParams: { granularity: ctx.text("interval") },
        }),
      ],
      bind: { cohort: ["cohort"] },
      titledByData: true,
    }),
  },
  {
    id: "visit-frequency",
    version: 1,
    category: "audience",
    chart: "histogram",
    size: "fat",
    params: [source()],
    build: (ctx) => ({
      chart: "histogram",
      queries: [
        explore("visitors", ctx.source(), "visitor", {
          statistics: {
            sessions: {
              operation: "histogram",
              field: visitorField("sessions"),
              edges: ONE_TO_TEN,
            },
          },
        }),
      ],
      bind: { bin: ["sessions_bin"], frequency: ["sessions_frequency"] },
    }),
  },
  {
    id: "session-depth",
    version: 1,
    category: "audience",
    chart: "histogram",
    size: "fat",
    params: [source()],
    build: (ctx) => ({
      chart: "histogram",
      queries: [
        explore("sessions", ctx.source(), "session", {
          statistics: {
            views: {
              operation: "histogram",
              field: sessionField("views"),
              edges: ONE_TO_TEN,
            },
          },
        }),
      ],
      bind: { bin: ["views_bin"], frequency: ["views_frequency"] },
    }),
  },
  {
    id: "session-length-by-device",
    version: 1,
    category: "audience",
    chart: "violin",
    size: "bigCube",
    params: [source()],
    build: (ctx) => ({
      chart: "violin",
      queries: [
        explore("sessions", ctx.source(), "session", {
          dimensions: { device: sessionField("deviceType") },
          statistics: {
            length: {
              operation: "density",
              field: sessionField("durationMs"),
              bins: 16,
            },
          },
        }),
      ],
      bind: {
        group: ["device"],
        value: ["length_value"],
        density: ["length_density"],
      },
    }),
  },

  // Events and conversion: what visitors do.
  {
    id: "event-kpi",
    version: 1,
    category: "events",
    chart: "metric",
    size: "cube",
    params: [
      site,
      figure([
        "event.count",
        "event.visitors",
        "event.sessions",
        "event.types",
        "event.avg-per-session",
      ]),
    ],
    build: (ctx) => ({
      chart: "metric",
      ...kpi(ctx, ctx.text("metric")),
      titledByData: true,
    }),
  },
  {
    id: "top-events",
    version: 2,
    category: "events",
    featured: true,
    chart: "table",
    size: "fat",
    params: [site],
    build: (ctx) => ({
      chart: "table",
      queries: [
        byCategory("events", ctx.source(), "event.count", "event.name"),
      ],
      bind: { dimensions: ["category"], measures: ["value"] },
      titledByData: true,
    }),
  },
  {
    id: "events-over-time",
    version: 1,
    category: "events",
    chart: "time-bar",
    size: "fat",
    params: [site],
    build: (ctx) => ({
      chart: "time-bar",
      queries: [overTime("trend", ctx.source(), "event.count")],
      bind: { time: ["time"], value: ["value"] },
      titledByData: true,
    }),
  },
  {
    id: "event-trend",
    version: 1,
    category: "events",
    chart: "line",
    size: "fat",
    params: [site, event, interval],
    build: (ctx) => ({
      chart: "line",
      queries: [
        explore("trend", ctx.source(), "event", {
          event: ctx.text("event"),
          dimensions: { time: eventTime },
          measures: { events: countOf("event"), visitors: countOf("visitor") },
          interval: ctx.text("interval"),
        }),
      ],
      bind: { time: ["time"], value: ["events", "visitors"] },
    }),
  },
  {
    id: "event-participation",
    version: 1,
    category: "events",
    chart: "metric",
    size: "cube",
    params: [site],
    build: (ctx) => ({
      chart: "metric",
      queries: [
        scalar("active", ctx.source(), "event.visitors"),
        scalar("all", ctx.source(), "traffic.visitors"),
      ],
      transforms: [ratio("share", "active", "all")],
      bind: { value: ["value"] },
      options: { trend: "off" },
      styles: [
        {
          field: "value",
          style: {
            // Named as the card is, so that it is not named twice.
            label: ctx.title,
            format: "percent",
            decimals: 1,
            polarity: "positive-up",
          },
        },
      ],
    }),
  },
  {
    id: "property-values",
    version: 1,
    category: "events",
    chart: "category-bar",
    size: "fat",
    params: [site, event, eventProperty("string")],
    build: (ctx) => ({
      chart: "category-bar",
      queries: [
        explore("values", ctx.source(), "event", {
          event: ctx.text("event"),
          dimensions: { category: property(ctx.text("property"), "string") },
          measures: { value: countOf("event") },
          top: "value",
        }),
      ],
      bind: { category: ["category"], value: ["value"] },
      options: { orientation: "horizontal", displayLimit: 10 },
    }),
  },
  {
    id: "property-statistics",
    version: 1,
    category: "events",
    chart: "metric-list",
    size: "fat",
    params: [site, event, eventProperty("number")],
    build: (ctx) => ({
      chart: "metric-list",
      queries: [
        explore("figures", ctx.source(), "event", {
          event: ctx.text("event"),
          measures: {
            sum: reduce("sum", numeric(ctx)),
            average: reduce("avg", numeric(ctx)),
          },
          statistics: {
            median: { operation: "median", field: numeric(ctx) },
            p90: percentile(numeric(ctx), 0.9),
          },
        }),
      ],
      bind: { values: ["sum", "average", "median", "p90"] },
    }),
  },
  {
    id: "property-distribution",
    version: 1,
    category: "events",
    chart: "density",
    size: "fat",
    params: [site, event, eventProperty("number")],
    build: (ctx) => ({
      chart: "density",
      queries: [
        explore("spread", ctx.source(), "event", {
          event: ctx.text("event"),
          statistics: {
            spread: { operation: "density", field: numeric(ctx), bins: 16 },
          },
        }),
      ],
      bind: { value: ["spread_value"], density: ["spread_density"] },
    }),
  },
  {
    id: "property-by-device",
    version: 1,
    category: "events",
    chart: "box-plot",
    size: "bigCube",
    params: [site, event, eventProperty("number")],
    build: (ctx) => ({
      chart: "box-plot",
      queries: [
        explore("spread", ctx.source(), "event", {
          event: ctx.text("event"),
          dimensions: { device: visitField("deviceType") },
          statistics: {
            spread: { operation: "box_summary", field: numeric(ctx) },
          },
        }),
      ],
      bind: {
        group: ["device"],
        lower: ["spread_lower"],
        q1: ["spread_q1"],
        median: ["spread_median"],
        q3: ["spread_q3"],
        upper: ["spread_upper"],
      },
    }),
  },
  {
    id: "property-pair",
    version: 1,
    category: "events",
    chart: "histogram-2d",
    size: "bigCube",
    params: [
      site,
      event,
      eventProperty("number"),
      eventProperty("number", "secondProperty"),
      { id: "max", kind: "number", min: 0.001, max: 1e12 },
      { id: "secondMax", kind: "number", min: 0.001, max: 1e12 },
    ],
    build: (ctx) => ({
      chart: "histogram-2d",
      queries: [
        explore("pairs", ctx.source(), "event", {
          event: ctx.text("event"),
          statistics: {
            pair: {
              operation: "histogram_2d",
              field: numeric(ctx),
              y: numeric(ctx, "secondProperty"),
              edges: steps(ctx.number("max")),
              yEdges: steps(ctx.number("secondMax")),
            },
          },
        }),
      ],
      bind: {
        binX: ["pair_bin_x"],
        binY: ["pair_bin_y"],
        frequency: ["pair_frequency"],
      },
    }),
  },
  {
    id: "revenue-net",
    version: 1,
    category: "overview",
    featured: true,
    chart: "metric",
    size: "cube",
    params: [
      site,
      choice("currency", "definition", revenueCurrencies(), { initial: "USD" }),
    ],
    build: (ctx) => {
      // Orders in other currencies are converted, not left out.
      const domain = {
        kind: "revenue" as const,
        convertTo: ctx.text("currency"),
      };
      return {
        chart: "metric",
        queries: [
          fixed("amount", ctx.source(), "revenue.net", "scalar", { domain }),
          fixed("trend", ctx.source(), "revenue.net", "time-series", {
            domain,
          }),
        ],
        bind: { value: [["amount", "value"]], trend: [["trend", "value"]] },
        options: { trend: "sparkline" },
      };
    },
  },
  {
    id: "attributed-channels",
    version: 1,
    category: "acquisition",
    featured: true,
    chart: "table",
    size: "fat",
    params: [site, { id: "goal", kind: "goal", source: "source" }],
    build: (ctx) => ({
      chart: "table",
      queries: [
        fixed(
          "credits",
          ctx.source(),
          "attribution.conversions",
          "category-series",
          {
            domain: {
              kind: "attribution",
              conversion: { kind: "goal", goalId: ctx.text("goal") },
            },
          },
        ),
      ],
      bind: { dimensions: ["label"], measures: ["value"] },
    }),
  },
  {
    id: "session-paths",
    version: 1,
    category: "audience",
    featured: true,
    chart: "table",
    size: "fat",
    params: [site],
    build: (ctx) => ({
      chart: "table",
      queries: [
        fixed("paths", ctx.source(), "path.sessions", "category-series", {
          domain: { kind: "path" },
        }),
      ],
      bind: { dimensions: ["label"], measures: ["value"] },
    }),
  },
  {
    id: "conversion-funnel",
    version: 1,
    category: "events",
    featured: true,
    chart: "funnel",
    size: "bigCube",
    params: [site, { id: "funnel", kind: "funnel", source: "source" }],
    build: (ctx) => ({
      chart: "funnel",
      queries: [
        fixed("steps", ctx.source(), "funnel.steps", "ordered-steps", {
          sourceParams: { funnelId: ctx.text("funnel") },
        }),
      ],
      bind: { step: ["step"] },
      titledByData: true,
    }),
  },
  {
    id: "goal-rate",
    version: 1,
    category: "events",
    chart: "metric",
    size: "cube",
    params: [site, { id: "goal", kind: "goal", source: "source" }],
    build: (ctx) => {
      const goal = { sourceParams: { goalId: ctx.text("goal") } };
      const id = "goal.conversion-rate";
      return {
        chart: "metric",
        queries: [
          fixed("value", ctx.source(), id, "scalar", goal),
          fixed("trend", ctx.source(), id, "time-series", goal),
        ],
        bind: { value: [["value", "value"]], trend: [["trend", "value"]] },
        options: { trend: "area" },
      };
    },
  },
  {
    id: "goal-target",
    version: 1,
    category: "events",
    chart: "bullet",
    size: "fat",
    params: [
      site,
      { id: "goal", kind: "goal", source: "source" },
      {
        id: "target",
        kind: "number",
        min: 0.001,
        max: 1,
        initial: 0.05,
        percent: true,
      },
    ],
    build: (ctx) => ({
      chart: "bullet",
      queries: [
        fixed("rate", ctx.source(), "goal.conversion-rate", "scalar", {
          sourceParams: { goalId: ctx.text("goal") },
        }),
      ],
      bind: { actual: ["value"] },
      options: { target: ctx.number("target") },
    }),
  },

  // Performance and realtime.
  {
    id: "vital-kpi",
    version: 1,
    category: "performance",
    featured: true,
    chart: "metric",
    size: "cube",
    params: [site, vital, statistic],
    build: (ctx) => ({
      chart: "metric",
      queries: [
        vitalQuery("value", ctx, "scalar"),
        vitalQuery("trend", ctx, "time-series"),
      ],
      bind: { value: [["value", "value"]], trend: [["trend", "value"]] },
      options: {
        trend: "sparkline",
        threshold: vitalBands(ctx.text("metric")).threshold,
      },
      titledByData: true,
    }),
  },
  {
    id: "vital-gauge",
    version: 1,
    category: "performance",
    chart: "gauge",
    size: "cube",
    params: [site, vital, statistic],
    build: (ctx) => {
      const { poor, threshold } = vitalBands(ctx.text("metric"));
      return {
        chart: "gauge",
        queries: [vitalQuery("value", ctx, "scalar")],
        bind: { value: ["value"] },
        options: { range: { min: 0, max: poor * 1.5 }, threshold },
        titledByData: true,
      };
    },
  },
  {
    id: "vital-trend",
    version: 1,
    category: "performance",
    chart: "line",
    size: "fat",
    params: [site, vital, statistic],
    build: (ctx) => ({
      chart: "line",
      queries: [vitalQuery("trend", ctx, "time-series")],
      bind: { time: ["time"], value: ["value"] },
      titledByData: true,
    }),
  },
  {
    id: "vital-range",
    version: 1,
    category: "performance",
    chart: "range-band",
    size: "bigCube",
    params: [site, vital],
    build: (ctx) => ({
      chart: "range-band",
      queries: [
        vitalQuery("low", ctx, "time-series", "p50"),
        vitalQuery("middle", ctx, "time-series", "p75"),
        vitalQuery("high", ctx, "time-series", "p95"),
      ],
      transforms: [
        align("pair", ["low", "middle"], "time", { value: "center" }),
        align("spread", ["pair", "high"], "time", { value: "upper" }),
      ],
      bind: {
        time: ["time"],
        lower: ["value"],
        center: ["center"],
        upper: ["upper"],
      },
      styles: [
        { field: "value", style: { label: "p50" } },
        { field: "center", style: { label: "p75" } },
        { field: "upper", style: { label: "p95" } },
      ],
    }),
  },
  {
    id: "online-now",
    version: 1,
    category: "performance",
    featured: true,
    chart: "metric",
    size: "cube",
    params: [site],
    build: (ctx) => ({
      chart: "metric",
      queries: [scalar("value", ctx.source(), "realtime.active-visitors")],
      bind: { value: ["value"] },
      options: { trend: "off" },
      titledByData: true,
    }),
  },

  // Several sites, or the whole team. Visitors are counted within each site.
  {
    id: "site-ranking",
    version: 2,
    category: "sites",
    featured: true,
    chart: "table",
    size: "fat",
    params: [group, figure(VIEWS_FIRST)],
    build: (ctx) => ranking(ctx, "site"),
  },
  {
    id: "site-scoreboard",
    version: 2,
    category: "sites",
    chart: "table",
    size: "bigCube",
    params: [group],
    build: (ctx) =>
      ctx.source().type === "team"
        ? {
            // Site totals come from the same rollups as the team KPI and share.
            chart: "table",
            queries: [
              byCategory("sites", ctx.source(), "traffic.views", "site"),
            ],
            bind: {
              dimensions: ["category"],
              measures: ["views", "visitors"],
            },
          }
        : {
            chart: "table",
            queries: [
              explore("sites", ctx.source(), "visit", {
                dimensions: { site: visitField("site") },
                measures: {
                  views,
                  visitors: metric("visitors"),
                },
                top: "views",
              }),
            ],
            bind: {
              dimensions: ["site"],
              measures: ["views", "visitors"],
            },
          },
  },
  {
    id: "site-share",
    version: 1,
    category: "sites",
    chart: "donut",
    size: "fat",
    params: [group],
    build: (ctx) => ({
      chart: "donut",
      queries: [byCategory("sites", ctx.source(), "traffic.views", "site")],
      bind: { category: ["category"], weight: ["value"] },
    }),
  },
  {
    id: "site-trend",
    version: 1,
    category: "sites",
    featured: true,
    chart: "streamgraph",
    size: "bigCube",
    params: [group, interval],
    build: (ctx) => ({
      chart: "streamgraph",
      queries: [
        explore("sites", ctx.source(), "visit", {
          dimensions: { ...time, series: visitField("site") },
          measures: { value: views },
          interval: ctx.text("interval"),
        }),
      ],
      bind: { time: ["time"], value: ["value"], series: ["series"] },
    }),
  },
  {
    id: "site-comparison",
    version: 1,
    category: "sites",
    featured: true,
    chart: "line",
    size: "fat",
    params: [site, baseline, figure(FIGURES)],
    build: (ctx) => ({
      chart: "line",
      queries: [
        overTime("first", ctx.source(), ctx.text("metric")),
        overTime("second", ctx.source("baseline"), ctx.text("metric")),
      ],
      bind: {
        time: [["first", "time"]],
        value: [
          ["first", "value"],
          ["second", "value"],
        ],
      },
      titledByData: true,
    }),
  },
  {
    id: "site-comparison-bars",
    version: 1,
    category: "sites",
    chart: "category-bar",
    size: "tall",
    params: [site, baseline, breakdownOfTwo(), figure(COUNTS)],
    build: (ctx) => ({
      chart: "category-bar",
      queries: ["source", "baseline"].map((id) =>
        byCategory(
          id,
          ctx.source(id),
          ctx.text("metric"),
          ctx.text("dimension"),
        ),
      ),
      bind: {
        category: [["source", "category"]],
        value: [
          ["source", "value"],
          ["baseline", "value"],
        ],
      },
      options: { orientation: "horizontal" },
      titledByData: true,
    }),
  },
  {
    id: "site-differences",
    version: 1,
    category: "sites",
    chart: "slope",
    size: "bigCube",
    params: [site, baseline, breakdownOfTwo()],
    build: (ctx) => ({
      chart: "slope",
      queries: ["source", "baseline"].map((id) =>
        byCategory(
          id,
          ctx.source(id),
          "traffic.visitors",
          ctx.text("dimension"),
        ),
      ),
      transforms: [
        align("both", ["source", "baseline"], "category", { value: "other" }),
      ],
      bind: { category: ["category"], before: ["value"], after: ["other"] },
      options: { displayLimit: 8 },
      styles: [
        { field: "value", style: { label: ctx.name("source") } },
        { field: "other", style: { label: ctx.name("baseline") } },
      ],
    }),
  },
  {
    id: "site-by-device",
    version: 1,
    category: "sites",
    chart: "bubble-matrix",
    size: "bigCube",
    params: [
      group,
      choice("dimension", "field", ["deviceType", "browser", "country"]),
    ],
    build: (ctx) => ({
      chart: "bubble-matrix",
      queries: [
        explore("mix", ctx.source(), "visit", {
          dimensions: {
            site: visitField("site"),
            category: visitField(ctx.text("dimension") as "browser"),
          },
          measures: { value: views },
          top: "value",
        }),
      ],
      bind: { x: ["category"], y: ["site"], size: ["value"] },
    }),
  },
  {
    id: "site-read-time",
    version: 1,
    category: "sites",
    chart: "range-bar",
    size: "fat",
    params: [group],
    build: (ctx) => ({
      chart: "range-bar",
      queries: [
        explore("spread", ctx.source(), "visit", {
          dimensions: { site: visitField("site") },
          statistics: {
            lower: percentile(duration, 0.25),
            upper: percentile(duration, 0.75),
          },
        }),
      ],
      bind: { category: ["site"], lower: ["lower"], upper: ["upper"] },
    }),
  },

  // Advanced: calculations worth starting from.
  {
    id: "traffic-gap",
    version: 2,
    category: "advanced",
    chart: "diverging-bar",
    size: "fat",
    params: [site, baseline, figure(VIEWS_FIRST)],
    build: (ctx) => ({
      chart: "diverging-bar",
      queries: [
        overTime("first", ctx.source(), ctx.text("metric")),
        overTime("second", ctx.source("baseline"), ctx.text("metric")),
      ],
      transforms: [
        align("both", ["first", "second"], "time", { value: "other" }),
        formula("gap", "both", "gap", "value - other", ["value", "other"]),
      ],
      bind: { category: ["time"], signedValue: ["gap"] },
      styles: [{ field: "gap", style: { label: ctx.title } }],
    }),
  },
  {
    id: "daily-change",
    version: 2,
    category: "advanced",
    chart: "waterfall",
    size: "bigCube",
    params: [source(), figure(VIEWS_FIRST)],
    build: (ctx) => ({
      chart: "waterfall",
      queries: [overTime("trend", ctx.source(), ctx.text("metric"))],
      transforms: [along("change", "trend", "difference", "change")],
      bind: { order: ["time"], delta: ["change"] },
      styles: [{ field: "change", style: { label: ctx.title } }],
    }),
  },
  {
    id: "moving-average",
    version: 2,
    category: "advanced",
    chart: "line",
    size: "bigCube",
    params: [source(), figure(VIEWS_FIRST)],
    build: (ctx) => ({
      chart: "line",
      queries: [overTime("trend", ctx.source(), ctx.text("metric"))],
      transforms: [
        along("smooth", "trend", "rollingAvg", "average", { frame: 7 }),
      ],
      bind: { time: ["time"], value: ["value", "average"] },
      styles: [
        { field: "value", style: { lineStyle: "dot" } },
        { field: "average", style: { label: ctx.title } },
      ],
    }),
  },
  {
    id: "growth-index",
    version: 1,
    category: "advanced",
    chart: "line",
    size: "bigCube",
    params: [site, baseline, figure(VIEWS_FIRST)],
    build: (ctx) => ({
      chart: "line",
      queries: [
        overTime("first", ctx.source(), ctx.text("metric")),
        overTime("second", ctx.source("baseline"), ctx.text("metric")),
      ],
      transforms: ["first", "second"].map((input) => ({
        id: input + "Index",
        kind: "normalize",
        inputs: [input],
        params: {
          method: "indexBase100",
          fieldId: "value",
          as: "index",
          partitionBy: [],
          order: [{ fieldId: "time", direction: "asc", absent: "last" }],
        },
      })),
      bind: {
        time: [["firstIndex", "time"]],
        value: [
          ["firstIndex", "index"],
          ["secondIndex", "index"],
        ],
      },
    }),
  },
  {
    id: "weighted-read-time",
    version: 1,
    category: "advanced",
    chart: "time-bar",
    size: "fat",
    params: [source()],
    build: (ctx) => ({
      chart: "time-bar",
      queries: [
        explore("days", ctx.source(), "visit", {
          dimensions: time,
          measures: {
            average: readTime,
            reads: metric("durationViews"),
          },
          interval: "day",
        }),
      ],
      // A week's average is the days' averages weighed by what each counted.
      transforms: [
        {
          id: "weeks",
          kind: "group",
          inputs: ["days"],
          params: {
            keys: ["time"],
            time: { fieldId: "time", interval: "week" },
            measures: [
              {
                fieldId: "average",
                as: "value",
                operator: "weightedAvg",
                weightFieldId: "reads",
              },
            ],
          },
        },
      ],
      bind: { time: ["time"], value: ["value"] },
    }),
  },
  {
    id: "note",
    version: 1,
    category: "advanced",
    chart: "text",
    size: "fat",
    params: [],
    build: (ctx) => ({
      chart: "text",
      queries: [],
      bind: {},
      options: { text: ctx.title },
    }),
  },
];

/** The breakdowns of two single sites set against each other. */
function breakdownOfTwo(): CardPresetParam {
  return choice("dimension", "dimension", [
    "client.deviceType",
    "source.channel",
    "geo.country",
    "client.browser",
    "client.osVersion",
    "client.language",
  ]);
}

/** Categories by one figure, most first. */
function ranking(ctx: RecipeContext, by = ctx.text("dimension")) {
  return {
    chart: "table" as const,
    queries: [byCategory("ranking", ctx.source(), ctx.text("metric"), by)],
    bind: { dimensions: ["category"], measures: ["value"] },
    titledByData: true as const,
  };
}

const BY_ID: ReadonlyMap<string, CardPresetDefinition> = new Map(
  CARD_PRESETS.map((preset) => [preset.id, preset]),
);
export function getCardPreset(id: string): CardPresetDefinition | undefined {
  return BY_ID.get(id);
}
