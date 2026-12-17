import {
  type Binding,
  type BindingContext,
  type DashboardCard,
  type DashboardConfig,
  dashboardConfigSchema,
  type DashboardRangePreset,
  type DataShape,
  type DataSource,
  type VisualizationType,
} from "@/lib/custom-dashboards/contract/config";
import {
  BASE_LAYOUT_COLUMNS,
  type CardSize,
} from "@/lib/custom-dashboards/contract/sizes";
import { newEditorId } from "@/lib/custom-dashboards/editor/draft";

/**
 * Built-in templates are versioned pure config, never D1 rows. Instantiating
 * one creates fresh card and binding ids; later template changes never touch
 * dashboards created from an older version.
 *
 * Cards are listed in reading order and sized for the six-column desktop
 * grid, so first-fit placement fills every row without gaps; four and two
 * columns reflow the same order.
 */
export interface TemplateSlot {
  readonly definitionId: string;
  readonly shape: DataShape;
  readonly semanticParams?: Record<string, unknown>;
  /** Source placeholders, one binding each, e.g. ["primary", "secondary"]. */
  readonly sources: readonly string[];
  /** Per-binding source references, e.g. a goal or funnel id. */
  readonly sourceParams?: Record<string, string | number | boolean | null>;
  readonly context?: Partial<BindingContext>;
}

export interface TemplateCard {
  readonly visualization: VisualizationType;
  readonly size: CardSize;
  readonly options?: Record<string, unknown>;
  /** Localized at instantiation; empty titles are generated from the data. */
  readonly titleKey?: string;
  readonly slots: Readonly<Record<string, TemplateSlot>>;
}

/** Placeholder kinds: "team" maps to a team, every other name to a site. */
export type TemplateSourceKind = "site" | "team";

export interface DashboardTemplate {
  readonly id: string;
  readonly version: number;
  /** Source placeholders the user maps at creation. */
  readonly sourceSlots: readonly string[];
  readonly defaultRange?: DashboardRangePreset;
  readonly cards: readonly TemplateCard[];
}

export function templateSourceKind(slot: string): TemplateSourceKind {
  return slot === "team" ? "team" : "site";
}

type Trend = "area" | "sparkline" | "off";

const slot = (
  definitionId: string,
  shape: DataShape,
  source: string,
  extra: Partial<TemplateSlot> = {},
): TemplateSlot => ({ definitionId, shape, sources: [source], ...extra });

const metric = (
  definitionId: string,
  trend: Trend = "sparkline",
  extra: Partial<TemplateSlot> & { size?: CardSize; source?: string } = {},
): TemplateCard => {
  const { size = "cube", source = "primary", ...slotExtra } = extra;
  return {
    visualization: "metric",
    size,
    options: { trend },
    slots: { value: slot(definitionId, "scalar", source, slotExtra) },
  };
};

const series = (
  definitionId: string,
  style: "area" | "line" | "bar",
  extra: Partial<TemplateSlot> & {
    size?: CardSize;
    sources?: readonly string[];
  } = {},
): TemplateCard => {
  const { size = "bigCube", sources = ["primary"], ...slotExtra } = extra;
  return {
    visualization: "time-series",
    size,
    options: { style },
    slots: {
      series: { definitionId, shape: "time-series", sources, ...slotExtra },
    },
  };
};

const category = (
  visualization: "ranking" | "donut" | "ratio-bar" | "table" | "radar",
  definitionId: string,
  dimension: string,
  size: CardSize,
  source = "primary",
): TemplateCard => ({
  visualization,
  size,
  slots: {
    [visualization === "donut" || visualization === "ratio-bar"
      ? "distribution"
      : visualization === "table"
        ? "data"
        : visualization === "radar"
          ? "axes"
          : "items"]: slot(definitionId, "category-series", source, {
      semanticParams: { dimension },
    }),
  },
});

const compareBars = (
  dimension: string,
  size: CardSize,
  definitionId = "traffic.views",
): TemplateCard => ({
  visualization: "category-bar",
  size,
  slots: {
    series: {
      definitionId,
      shape: "category-series",
      semanticParams: { dimension },
      sources: ["primary", "secondary"],
    },
  },
});

const calculated = (
  titleKey: string,
  operands: Record<string, Record<string, unknown>>,
  formula: string,
  format: "number" | "percent" | "decimal",
  polarity: "higher-better" | "lower-better" | "neutral",
): TemplateCard => ({
  visualization: "metric",
  size: "cube",
  titleKey,
  options: { trend: "off" },
  slots: {
    value: slot("calculated", "scalar", "primary", {
      semanticParams: {
        operands,
        formula,
        format: { kind: format, decimals: 1 },
        polarity,
      },
    }),
  },
});

const vital = (
  id: string,
  trend: Trend = "sparkline",
  extra: Partial<TemplateSlot> & { size?: CardSize } = {},
) => metric(id, trend, { semanticParams: { statistic: "p75" }, ...extra });

const vitalSeries = (id: string, size: CardSize = "bigCube") =>
  series(id, "line", { size, semanticParams: { statistic: "p75" } });

/** A ratio of two filtered reads over time, e.g. the mobile share. */
const calculatedSeries = (
  titleKey: string,
  operands: Record<string, Record<string, unknown>>,
  formula: string,
  format: "number" | "percent" | "decimal",
  polarity: "higher-better" | "lower-better" | "neutral",
): TemplateCard => ({
  ...series("calculated", "line", {
    size: "fat",
    semanticParams: {
      operands,
      formula,
      format: { kind: format, decimals: 1 },
      polarity,
    },
  }),
  titleKey,
});

const MOBILE = 'client.deviceType eq "mobile"';

/** A p75 trend read on mobile only, whatever the dashboard filter says. */
const mobileVitalSeries = (id: string, titleKey: string): TemplateCard => ({
  ...series(id, "line", {
    size: "fat",
    semanticParams: { statistic: "p75" },
    context: { filterMode: "independent", filterDsl: MOBILE },
  }),
  titleKey,
});

const geoMap = (definitionId = "traffic.visitors"): TemplateCard => ({
  visualization: "geo-map",
  size: "bigCube",
  slots: { geo: slot(definitionId, "geo-series", "primary") },
});

const heatmap = (definitionId: string, size: CardSize): TemplateCard => ({
  visualization: "heatmap",
  size,
  slots: { cells: slot(definitionId, "matrix", "primary") },
});

/**
 * Every built-in template fills whole rows of the six-column grid with a
 * clear hierarchy: a row of small key figures, a two-row band led by at most
 * one large (2x2) card with medium lists and trends beside it, and a closing
 * row of supporting cards. Large cards are never placed side by side. The
 * templates test checks that first-fit placement leaves no holes.
 */
export const DASHBOARD_TEMPLATES: readonly DashboardTemplate[] = [
  { id: "blank", version: 1, sourceSlots: [], cards: [] },
  {
    // Is the site healthy this week, and where is the traffic coming from?
    id: "traffic-overview",
    version: 4,
    sourceSlots: ["primary"],
    defaultRange: "7d",
    cards: [
      metric("traffic.visitors", "area"),
      metric("traffic.views", "area"),
      metric("traffic.sessions"),
      metric("traffic.bounce-rate"),
      metric("traffic.avg-duration"),
      metric("traffic.views-per-session"),
      series("traffic.visitors", "bar"),
      category("ranking", "traffic.views", "page.path", "tall"),
      category("ranking", "traffic.visitors", "source.domain", "tall"),
      category("ranking", "traffic.visitors", "geo.country", "tall"),
      category("ratio-bar", "traffic.visitors", "client.deviceType", "tall"),
      category("donut", "traffic.visitors", "source.channel", "fat"),
      category("ranking", "traffic.sessions", "page.entry", "fat"),
      category("ranking", "traffic.visitors", "client.browser", "fat"),
    ],
  },
  {
    // Which pages are read, how people enter and leave, and when they read.
    id: "content",
    version: 4,
    sourceSlots: ["primary"],
    defaultRange: "30d",
    cards: [
      metric("traffic.views", "area"),
      metric("traffic.visitors"),
      metric("traffic.sessions"),
      metric("traffic.views-per-session"),
      // The time-on-page trend has its own card below.
      metric("traffic.avg-duration", "off"),
      metric("traffic.bounce-rate"),
      category("table", "traffic.views", "page.path", "bigCube"),
      category("ranking", "traffic.views", "page.title", "tall"),
      category("ranking", "traffic.sessions", "page.entry", "tall"),
      category("ranking", "traffic.sessions", "page.exit", "tall"),
      category("ratio-bar", "traffic.views", "client.deviceType", "tall"),
      series("traffic.views", "bar", { size: "fat" }),
      heatmap("traffic.views", "fat"),
      series("traffic.avg-duration", "line", { size: "fat" }),
    ],
  },
  {
    // Which channels and referrers bring visitors, and where they land.
    id: "acquisition",
    version: 4,
    sourceSlots: ["primary"],
    defaultRange: "30d",
    cards: [
      metric("traffic.visitors", "area"),
      metric("traffic.sessions"),
      metric("traffic.views"),
      // The bounce-rate trend has its own card below.
      metric("traffic.bounce-rate", "off"),
      metric("traffic.avg-duration"),
      calculated(
        "viewsPerVisitor",
        {
          A: { definitionId: "traffic.views" },
          B: { definitionId: "traffic.visitors" },
        },
        "A / B",
        "decimal",
        "higher-better",
      ),
      category("table", "traffic.visitors", "source.domain", "bigCube"),
      category("ranking", "traffic.visitors", "source.link", "tall"),
      category("ranking", "traffic.sessions", "page.entry", "tall"),
      category("donut", "traffic.visitors", "source.channel", "fat"),
      series("traffic.visitors", "bar", { size: "fat" }),
      category("ranking", "traffic.visitors", "geo.country", "fat"),
      category("ratio-bar", "traffic.visitors", "client.deviceType", "fat"),
      series("traffic.bounce-rate", "line", { size: "fat" }),
    ],
  },
  {
    // Who the visitors are and what they browse with; places live in the
    // geography template.
    id: "audience",
    version: 3,
    sourceSlots: ["primary"],
    defaultRange: "30d",
    cards: [
      metric("traffic.visitors", "area"),
      metric("traffic.views"),
      metric("traffic.sessions"),
      metric("traffic.avg-duration"),
      metric("traffic.bounce-rate"),
      metric("traffic.views-per-session"),
      category("table", "traffic.visitors", "client.browser", "bigCube"),
      category("ranking", "traffic.visitors", "client.osVersion", "tall"),
      category("ranking", "traffic.visitors", "client.screenSize", "tall"),
      category("ranking", "traffic.visitors", "client.language", "tall"),
      category("ratio-bar", "traffic.visitors", "client.deviceType", "tall"),
      series("traffic.visitors", "bar", { size: "fat" }),
      calculatedSeries(
        "mobileShare",
        {
          A: { definitionId: "traffic.visitors", filterDsl: MOBILE },
          B: { definitionId: "traffic.visitors" },
        },
        "A / B",
        "percent",
        "neutral",
      ),
      category("ranking", "traffic.visitors", "geo.country", "fat"),
    ],
  },
  {
    // What visitors do on the site, and whether they come back.
    id: "engagement",
    version: 3,
    sourceSlots: ["primary"],
    defaultRange: "30d",
    cards: [
      metric("event.count", "area"),
      metric("event.visitors"),
      calculated(
        "eventParticipation",
        {
          A: { definitionId: "event.visitors" },
          B: { definitionId: "traffic.visitors" },
        },
        "A / B",
        "percent",
        "higher-better",
      ),
      metric("event.sessions"),
      // These two trends have their own cards below.
      metric("traffic.avg-duration", "off"),
      metric("traffic.views-per-session", "off"),
      {
        visualization: "retention",
        size: "bigCube",
        slots: {
          cohorts: slot("retention.cohorts", "cohort-matrix", "primary", {
            semanticParams: { granularity: "week" },
          }),
        },
      },
      category("ranking", "event.count", "event.name", "tall"),
      category("ranking", "traffic.sessions", "page.exit", "tall"),
      series("event.count", "bar", { size: "fat" }),
      series("traffic.avg-duration", "line", { size: "fat" }),
      series("traffic.views-per-session", "line", { size: "fat" }),
      series("traffic.bounce-rate", "line", { size: "fat" }),
      category("ranking", "traffic.views", "page.path", "fat"),
    ],
  },
  {
    // Do pages feel fast? p75 against the Core Web Vitals thresholds.
    id: "web-vitals",
    version: 3,
    sourceSlots: ["primary"],
    defaultRange: "30d",
    cards: [
      // Each trend has its own card below, so the figures stay plain.
      vital("performance.lcp", "off"),
      vital("performance.inp", "off"),
      vital("performance.cls", "off"),
      vital("performance.fcp", "off"),
      vital("performance.ttfb", "off"),
      {
        ...vital("performance.lcp", "sparkline", {
          context: { filterMode: "independent", filterDsl: MOBILE },
        }),
        titleKey: "mobileLcp",
      },
      vitalSeries("performance.lcp"),
      vitalSeries("performance.inp", "fat"),
      vitalSeries("performance.cls", "fat"),
      vitalSeries("performance.fcp", "fat"),
      vitalSeries("performance.ttfb", "fat"),
      mobileVitalSeries("performance.inp", "mobileInp"),
      mobileVitalSeries("performance.cls", "mobileCls"),
      // How much of the traffic the mobile figures speak for.
      category("ratio-bar", "traffic.visitors", "client.deviceType", "fat"),
    ],
  },
  {
    // Two sites side by side on the same scale.
    id: "site-comparison",
    version: 4,
    sourceSlots: ["primary", "secondary"],
    defaultRange: "30d",
    cards: [
      series("traffic.visitors", "line", { sources: ["primary", "secondary"] }),
      ...(
        [
          "traffic.views",
          "traffic.bounce-rate",
          "traffic.avg-duration",
          "traffic.views-per-session",
        ] as const
      ).map((definitionId) =>
        series(definitionId, "line", {
          size: "fat",
          sources: ["primary", "secondary"],
        }),
      ),
      ...(
        [
          "client.deviceType",
          "source.channel",
          "geo.country",
          "client.browser",
          "client.osVersion",
          "client.language",
        ] as const
      ).map((dimension) => compareBars(dimension, "tall", "traffic.visitors")),
    ],
  },
  {
    // The whole team at once, and which member sites carry it.
    // Three rows: team sources offer few breakdowns, and a fourth row would
    // only repeat the site table.
    id: "team-overview",
    version: 5,
    sourceSlots: ["team"],
    defaultRange: "30d",
    cards: [
      metric("traffic.visitors", "area", { source: "team" }),
      metric("traffic.views", "area", { source: "team" }),
      // Team totals have no series beyond visitors and views.
      metric("traffic.sessions", "off", { source: "team" }),
      metric("traffic.bounce-rate", "off", { source: "team" }),
      metric("traffic.avg-duration", "off", { source: "team" }),
      metric("traffic.views-per-session", "off", { source: "team" }),
      category("table", "traffic.visitors", "site", "bigCube", "team"),
      series("traffic.visitors", "bar", { size: "fat", sources: ["team"] }),
      series("traffic.views", "bar", { size: "fat", sources: ["team"] }),
      category("donut", "traffic.visitors", "site", "fat", "team"),
      category("ratio-bar", "traffic.views", "site", "fat", "team"),
    ],
  },
  {
    // Which countries, regions and languages to serve and localize for.
    id: "geography",
    version: 1,
    sourceSlots: ["primary"],
    defaultRange: "30d",
    cards: [
      metric("traffic.visitors", "area"),
      metric("traffic.sessions"),
      metric("traffic.avg-duration"),
      metric("traffic.bounce-rate"),
      category("ratio-bar", "traffic.visitors", "geo.continent", "fat"),
      geoMap(),
      category("ranking", "traffic.visitors", "geo.country", "tall"),
      category("ranking", "traffic.visitors", "geo.region", "tall"),
      category("ranking", "traffic.visitors", "geo.city", "tall"),
      category("ranking", "traffic.visitors", "client.language", "tall"),
      series("traffic.visitors", "bar", { size: "fat" }),
      category("ranking", "traffic.visitors", "geo.timezone", "fat"),
      category("ranking", "traffic.visitors", "geo.organization", "fat"),
    ],
  },
  {
    // A launch or campaign day: who is here now and what brought them.
    id: "today",
    version: 2,
    sourceSlots: ["primary"],
    defaultRange: "today",
    cards: [
      metric("realtime.active-visitors", "off"),
      metric("traffic.visitors", "area"),
      metric("traffic.views", "area"),
      metric("traffic.sessions"),
      metric("traffic.bounce-rate"),
      metric("traffic.avg-duration"),
      series("traffic.visitors", "bar"),
      category("ranking", "traffic.views", "page.path", "tall"),
      category("ranking", "traffic.visitors", "source.domain", "tall"),
      category("ranking", "traffic.visitors", "source.link", "tall"),
      category("ranking", "event.count", "event.name", "tall"),
      category("donut", "traffic.visitors", "source.channel", "fat"),
      category("ratio-bar", "traffic.visitors", "client.deviceType", "fat"),
      category("ranking", "traffic.visitors", "geo.country", "fat"),
    ],
  },
];

export function findTemplate(id: string): DashboardTemplate | undefined {
  return DASHBOARD_TEMPLATES.find((template) => template.id === id);
}

function binding(source: DataSource, spec: TemplateSlot): Binding {
  return {
    id: newEditorId("b"),
    source,
    sourceParams: spec.sourceParams ?? {},
    context: {
      filterMode: "inherit",
      filterDsl: "",
      scopePreference: "auto",
      ...spec.context,
    },
  };
}

/**
 * Builds a config from a template once every placeholder is mapped. Returns
 * null while a required source is missing, so callers cannot create a
 * dashboard with silently guessed sources. `titles` localizes `titleKey`.
 */
export function instantiateTemplate(
  template: DashboardTemplate,
  sources: Readonly<Record<string, DataSource | undefined>>,
  titles: Readonly<Record<string, string>> = {},
): DashboardConfig | null {
  if (template.sourceSlots.some((name) => !sources[name])) return null;
  const cards: DashboardCard[] = [];
  const items: { cardId: string; size: CardSize }[] = [];
  for (const spec of template.cards) {
    const id = newEditorId("c");
    cards.push({
      id,
      title: (spec.titleKey && titles[spec.titleKey]) || "",
      description: "",
      visualization: { type: spec.visualization, options: spec.options ?? {} },
      slots: Object.fromEntries(
        Object.entries(spec.slots).map(([slotId, slotSpec]) => [
          slotId,
          {
            type: {
              definitionId: slotSpec.definitionId,
              shape: slotSpec.shape,
              semanticParams: slotSpec.semanticParams ?? {},
            },
            bindings: slotSpec.sources.map((name) =>
              binding(sources[name] as DataSource, slotSpec),
            ),
          },
        ]),
      ),
    });
    items.push({ cardId: id, size: spec.size });
  }
  return dashboardConfigSchema.parse({
    defaults: {
      range: { preset: template.defaultRange ?? "30d" },
      comparison: { mode: "previous" },
    },
    cards,
    layout: { baseColumns: BASE_LAYOUT_COLUMNS, items },
  });
}
