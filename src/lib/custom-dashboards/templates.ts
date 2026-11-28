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

const vital = (id: string, trend: Trend = "sparkline") =>
  metric(id, trend, { semanticParams: { statistic: "p75" } });

export const DASHBOARD_TEMPLATES: readonly DashboardTemplate[] = [
  { id: "blank", version: 1, sourceSlots: [], cards: [] },
  {
    id: "traffic-overview",
    version: 2,
    sourceSlots: ["primary"],
    defaultRange: "7d",
    cards: [
      metric("traffic.visitors", "area"),
      metric("traffic.views", "area"),
      metric("traffic.sessions"),
      metric("traffic.bounce-rate"),
      metric("traffic.avg-duration"),
      metric("traffic.views-per-session"),
      series("traffic.visitors", "area"),
      category("ranking", "traffic.views", "page.path", "tall"),
      category("ranking", "traffic.visitors", "source.domain", "tall"),
      category("donut", "traffic.visitors", "client.deviceType", "cube"),
      category("donut", "traffic.visitors", "source.channel", "cube"),
      category("ratio-bar", "traffic.visitors", "client.browser", "fat"),
      {
        visualization: "geo-map",
        size: "bigCube",
        slots: { geo: slot("traffic.visitors", "geo-series", "primary") },
      },
      {
        visualization: "heatmap",
        size: "bigCube",
        slots: { cells: slot("traffic.views", "matrix", "primary") },
      },
      category("ranking", "traffic.visitors", "geo.country", "tall"),
      category("ranking", "traffic.visitors", "client.language", "tall"),
    ],
  },
  {
    id: "content",
    version: 2,
    sourceSlots: ["primary"],
    defaultRange: "30d",
    cards: [
      metric("traffic.views", "area"),
      metric("traffic.views-per-session"),
      metric("traffic.avg-duration"),
      metric("traffic.bounce-rate"),
      series("traffic.views", "bar", { size: "fat" }),
      category("table", "traffic.views", "page.path", "bigCube"),
      category("ranking", "traffic.sessions", "page.entry", "tall"),
      category("ranking", "traffic.sessions", "page.exit", "tall"),
      category("ranking", "traffic.views", "page.title", "tall"),
      category("ranking", "traffic.visitors", "source.domain", "tall"),
    ],
  },
  {
    id: "acquisition",
    version: 2,
    sourceSlots: ["primary"],
    defaultRange: "30d",
    cards: [
      metric("traffic.visitors", "area"),
      metric("traffic.sessions"),
      metric("traffic.bounce-rate"),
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
      category("donut", "traffic.visitors", "source.channel", "fat"),
      series("traffic.visitors", "area"),
      category("ranking", "traffic.visitors", "source.domain", "tall"),
      category("ranking", "traffic.sessions", "page.entry", "tall"),
      {
        visualization: "geo-map",
        size: "bigCube",
        slots: { geo: slot("traffic.visitors", "geo-series", "primary") },
      },
      category("ranking", "traffic.visitors", "geo.country", "fat"),
      category("ranking", "traffic.visitors", "geo.continent", "fat"),
      category("ratio-bar", "traffic.visitors", "client.language", "fat"),
    ],
  },
  {
    id: "audience",
    version: 1,
    sourceSlots: ["primary"],
    defaultRange: "30d",
    cards: [
      metric("traffic.visitors", "area"),
      metric("traffic.sessions"),
      calculated(
        "mobileShare",
        {
          A: {
            definitionId: "traffic.visitors",
            filterDsl: 'client.deviceType eq "mobile"',
          },
          B: { definitionId: "traffic.visitors" },
        },
        "A / B",
        "percent",
        "neutral",
      ),
      metric("traffic.avg-duration"),
      category("ratio-bar", "traffic.visitors", "client.deviceType", "fat"),
      category("radar", "traffic.visitors", "client.browser", "bigCube"),
      category("ranking", "traffic.visitors", "client.osVersion", "tall"),
      category("ranking", "traffic.visitors", "client.screenSize", "tall"),
      category("ranking", "traffic.visitors", "client.language", "tall"),
      category("ranking", "traffic.visitors", "geo.continent", "tall"),
      {
        visualization: "geo-map",
        size: "bigCube",
        slots: { geo: slot("traffic.visitors", "geo-series", "primary") },
      },
      {
        visualization: "heatmap",
        size: "bigCube",
        slots: { cells: slot("traffic.sessions", "matrix", "primary") },
      },
      category("ranking", "traffic.visitors", "geo.timezone", "tall"),
      category("ranking", "traffic.visitors", "geo.organization", "tall"),
    ],
  },
  {
    id: "engagement",
    version: 1,
    sourceSlots: ["primary"],
    defaultRange: "30d",
    cards: [
      metric("event.count", "area"),
      metric("event.visitors"),
      metric("event.sessions"),
      metric("event.avg-per-session", "off"),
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
      metric("realtime.active-visitors", "off"),
      series("event.count", "bar"),
      category("ranking", "event.count", "event.name", "tall"),
      {
        visualization: "retention",
        size: "bigCube",
        slots: {
          cohorts: slot("retention.cohorts", "cohort-matrix", "primary", {
            semanticParams: { granularity: "week" },
          }),
        },
      },
      metric("traffic.views-per-session"),
      metric("traffic.avg-duration"),
    ],
  },
  {
    id: "web-vitals",
    version: 1,
    sourceSlots: ["primary"],
    defaultRange: "30d",
    cards: [
      vital("performance.lcp"),
      vital("performance.inp"),
      vital("performance.cls"),
      vital("performance.fcp"),
      vital("performance.ttfb"),
      metric("traffic.bounce-rate"),
      series("performance.lcp", "line", {
        semanticParams: { statistic: "p75" },
      }),
      series("performance.inp", "line", {
        semanticParams: { statistic: "p75" },
      }),
      series("performance.ttfb", "line", {
        semanticParams: { statistic: "p75" },
      }),
    ],
  },
  {
    id: "site-comparison",
    version: 2,
    sourceSlots: ["primary", "secondary"],
    defaultRange: "30d",
    cards: [
      series("traffic.visitors", "line", { sources: ["primary", "secondary"] }),
      series("traffic.views", "line", { sources: ["primary", "secondary"] }),
      compareBars("client.deviceType", "fat", "traffic.visitors"),
      compareBars("source.channel", "fat", "traffic.visitors"),
      compareBars("geo.country", "bigCube", "traffic.visitors"),
      compareBars("client.browser", "bigCube", "traffic.visitors"),
      series("traffic.bounce-rate", "line", {
        sources: ["primary", "secondary"],
      }),
    ],
  },
  {
    id: "team-overview",
    version: 3,
    sourceSlots: ["team"],
    defaultRange: "30d",
    cards: [
      series("traffic.visitors", "area", { sources: ["team"] }),
      series("traffic.views", "area", { sources: ["team"] }),
      metric("traffic.visitors", "area", { source: "team" }),
      // Team totals have no series beyond visitors and views: list the rest.
      {
        visualization: "metric-list",
        size: "tall",
        slots: Object.fromEntries(
          [
            "traffic.sessions",
            "traffic.bounce-rate",
            "traffic.avg-duration",
            "traffic.views-per-session",
            "traffic.bounces",
          ].map((definitionId, index) => [
            `metric-${index + 1}`,
            slot(definitionId, "scalar", "team"),
          ]),
        ),
      },
      metric("traffic.views", "area", { source: "team" }),
      // Which member sites carry the team.
      category("table", "traffic.visitors", "site", "bigCube", "team"),
      category("donut", "traffic.visitors", "site", "bigCube", "team"),
      category("ratio-bar", "traffic.views", "site", "tall", "team"),
      category("ranking", "traffic.sessions", "site", "tall", "team"),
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
