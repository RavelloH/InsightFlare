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
import type {
  DashboardPreset,
  DashboardPresetSources,
} from "@/lib/custom-dashboards/presets/dashboards";
import { presetChoiceValues } from "@/lib/custom-dashboards/presets/instantiate";
import type {
  CardPresetDefinition,
  CardPresetValue,
} from "@/lib/custom-dashboards/presets/types";

export const SOURCES: Readonly<Record<DataSource["type"], DataSource>> = {
  site: { type: "site", siteId: "site-a" },
  sites: { type: "sites", siteIds: ["site-a", "site-b"] },
  team: { type: "team", teamId: "team-a" },
};

type Answers = Readonly<Record<string, CardPresetValue>>;

/** Every combination of source kind and choice a preset offers. */
export function presetAnswers(preset: CardPresetDefinition): Answers[] {
  return preset.params.reduce<Answers[]>(
    (combinations, param) =>
      combinations.flatMap((values) => {
        const options = (): readonly CardPresetValue[] => {
          switch (param.kind) {
            case "source":
              return param.id === "baseline"
                ? [{ type: "site", siteId: "site-b" }]
                : param.accepts.map((kind) => SOURCES[kind]);
            case "choice":
              return presetChoiceValues(param, values);
            case "number":
              return [param.initial ?? 100];
            case "event":
              return ["custom:signup"];
            case "property":
              return [param.valueType === "string" ? "/plan" : "/" + param.id];
            default:
              return [param.kind + "-1"];
          }
        };
        return options().map((option) => ({ ...values, [param.id]: option }));
      }),
    [{}],
  );
}

/** Every way the slots of a dashboard preset can be filled. */
export const dashboardSources = ({
  slots,
}: DashboardPreset): DashboardPresetSources[] =>
  slots.reduce<DashboardPresetSources[]>(
    (all, { id, accepts }) =>
      all.flatMap((sources) =>
        accepts.map((kind) => ({
          ...sources,
          [id]:
            id === "secondary"
              ? { type: "site" as const, siteId: "site-b" }
              : SOURCES[kind],
        })),
      ),
    [{}],
  );

// Historical inputs for V1 migration and parity tests only.
const DEMO_SITE_ID = "demo-site-001";
function metricCard(
  id: string,
  title: string,
  definitionId: string,
  trend: "area" | "sparkline" | "off" = "area",
) {
  return {
    id,
    title,
    visualization: { type: "metric" as const, options: { trend } },
    slots: {
      value: {
        type: { definitionId, shape: "scalar" as const, semanticParams: {} },
        bindings: [
          {
            id: `${id}-b1`,
            source: { type: "site" as const, siteId: DEMO_SITE_ID },
            context: { filterMode: "inherit" as const },
          },
        ],
      },
    },
  };
}

export function demoOverviewConfig(): DashboardConfig {
  return dashboardConfigSchema.parse({
    defaults: { range: { preset: "7d" }, comparison: { mode: "previous" } },
    cards: [
      metricCard("visitors", "", "traffic.visitors"),
      metricCard("views", "", "traffic.views"),
      metricCard("sessions", "", "traffic.sessions"),
      metricCard("bounce", "", "traffic.bounce-rate"),
      metricCard("duration", "", "traffic.avg-duration", "sparkline"),
      metricCard("per-session", "", "traffic.views-per-session", "sparkline"),
    ],
    layout: {
      baseColumns: 6,
      items: [
        { cardId: "visitors", size: "cube" },
        { cardId: "views", size: "cube" },
        { cardId: "sessions", size: "bigCube" },
        { cardId: "bounce", size: "fat" },
        { cardId: "duration", size: "cube" },
        { cardId: "per-session", size: "cube" },
      ],
    },
  });
}

interface LegacySlot {
  readonly definitionId: string;
  readonly shape: DataShape;
  readonly semanticParams?: Record<string, unknown>;
  readonly sources: readonly string[];
  /** Per-binding source references, e.g. a goal or funnel id. */
  readonly sourceParams?: Record<string, string | number | boolean | null>;
  readonly context?: Partial<BindingContext>;
}

interface LegacyCard {
  readonly visualization: VisualizationType;
  readonly size: CardSize;
  readonly options?: Record<string, unknown>;
  readonly title?: string;
  readonly slots: Readonly<Record<string, LegacySlot>>;
}

function binding(source: DataSource, spec: LegacySlot): Binding {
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

export function legacyFixture(
  {
    cards: input,
    defaultRange = "30d",
  }: { cards: LegacyCard[]; defaultRange?: DashboardRangePreset },
  { primary }: { primary: DataSource },
): DashboardConfig {
  const cards: DashboardCard[] = [];
  const items: { cardId: string; size: CardSize }[] = [];
  for (const spec of input) {
    const id = newEditorId("c");
    cards.push({
      id,
      title: spec.title ?? "",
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
              binding(
                name === "secondary"
                  ? { type: "site", siteId: DEMO_SITE_ID }
                  : primary,
                slotSpec,
              ),
            ),
          },
        ]),
      ),
    });
    items.push({ cardId: id, size: spec.size });
  }
  return dashboardConfigSchema.parse({
    defaults: {
      range: { preset: defaultRange },
      comparison: { mode: "previous" },
    },
    cards,
    layout: { baseColumns: BASE_LAYOUT_COLUMNS, items },
  });
}

// The 148 original cards, with repeated slot shapes and binding defaults factored out.
const shapes = {
  metric: ["value", "scalar"],
  "time-series": ["series", "time-series"],
  ranking: ["items", "category-series"],
  "ratio-bar": ["distribution", "category-series"],
  donut: ["distribution", "category-series"],
  funnel: ["steps", "ordered-steps"],
  "category-bar": ["series", "category-series"],
  retention: ["cohorts", "cohort-matrix"],
  table: ["data", "category-series"],
  heatmap: ["cells", "matrix"],
  "geo-map": ["geo", "geo-series"],
} as const;
function oldCard(
  visualization: keyof typeof shapes | "text",
  size: CardSize,
  definitionId: string,
  semanticParams: Record<string, unknown> = {},
  options: Record<string, unknown> = {},
  extra: Partial<LegacySlot> = {},
  title?: string,
): LegacyCard {
  if (visualization === "text")
    return { visualization, size, options, title, slots: {} };
  const [key, shape] = shapes[visualization];
  return {
    visualization,
    size,
    options,
    title,
    slots: {
      [key]: {
        definitionId,
        shape,
        semanticParams,
        sources: ["primary"],
        ...extra,
      },
    },
  };
}
export function legacyDashboards() {
  const site = (siteId: string): DataSource => ({ type: "site", siteId });
  const rows: { id: string; name: string; config: DashboardConfig }[] = [];
  function row(
    id: string,
    name: string,
    primary: DataSource,
    defaultRange: DashboardRangePreset,
    cards: LegacyCard[],
  ) {
    const config = legacyFixture({ cards, defaultRange }, { primary });
    rows.push({ id: "00000000-0000-4000-8000-00000000d" + id, name, config });
  }
  const figure = (id: string, trend: string) =>
    oldCard("metric", "cube", id, {}, { trend });
  const group = (
    type: "ranking" | "ratio-bar" | "table" | "donut",
    size: CardSize,
    id: string,
    dimension: string,
  ) => oldCard(type, size, id, { dimension });
  const trend = (size: CardSize, id: string, style: string) =>
    oldCard("time-series", size, id, {}, { style });
  row("001", "Website overview", site("demo-site-001"), "7d", [
    figure("traffic.visitors", "area"),
    figure("traffic.views", "area"),
    figure("traffic.sessions", "sparkline"),
    figure("traffic.bounce-rate", "sparkline"),
    figure("traffic.avg-duration", "sparkline"),
    figure("traffic.views-per-session", "sparkline"),
    trend("bigCube", "traffic.visitors", "bar"),
    group("ranking", "tall", "traffic.views", "page.path"),
    group("ranking", "tall", "traffic.sessions", "page.entry"),
    group("ranking", "tall", "traffic.visitors", "source.domain"),
    group("ranking", "tall", "traffic.visitors", "geo.country"),
    group("ratio-bar", "fat", "traffic.visitors", "client.deviceType"),
    group("donut", "fat", "traffic.visitors", "source.channel"),
    group("ranking", "fat", "traffic.visitors", "client.browser"),
  ]);
  row("003", "Conversions", site("demo-site-001"), "30d", [
    oldCard(
      "metric",
      "cube",
      "goal.conversion-rate",
      { basis: "sessions" },
      { trend: "area" },
      { sourceParams: { goalId: "demo-goal-signup" } },
    ),
    oldCard(
      "metric",
      "cube",
      "goal.converted",
      { basis: "sessions" },
      { trend: "sparkline" },
      { sourceParams: { goalId: "demo-goal-signup" } },
    ),
    oldCard(
      "metric",
      "cube",
      "goal.conversion-rate",
      { basis: "sessions" },
      { trend: "area" },
      { sourceParams: { goalId: "demo-goal-purchase" } },
    ),
    oldCard(
      "metric",
      "cube",
      "goal.converted",
      { basis: "sessions" },
      { trend: "sparkline" },
      { sourceParams: { goalId: "demo-goal-purchase" } },
    ),
    oldCard(
      "metric",
      "cube",
      "calculated",
      {
        operands: {
          A: {
            definitionId: "goal.converted",
            goalId: "demo-goal-purchase",
            semanticParams: { basis: "sessions" },
          },
          B: {
            definitionId: "goal.converted",
            goalId: "demo-goal-signup",
            semanticParams: { basis: "sessions" },
          },
        },
        formula: "A / B",
        format: { kind: "percent", decimals: 1 },
        polarity: "higher-better",
      },
      { trend: "off" },
      {},
      "Signup to purchase",
    ),
    oldCard(
      "metric",
      "cube",
      "goal.converted",
      { basis: "sessions" },
      { trend: "sparkline" },
      {
        sourceParams: { goalId: "demo-goal-signup" },
        context: {
          filterMode: "independent",
          filterDsl: 'client.deviceType eq "mobile"',
          scopePreference: "auto",
        },
      },
      "Mobile signups",
    ),
    oldCard(
      "funnel",
      "bigCube",
      "funnel.steps",
      {},
      {},
      { sourceParams: { funnelId: "demo-funnel-checkout" } },
    ),
    oldCard(
      "time-series",
      "fat",
      "goal.conversion-rate",
      { basis: "sessions" },
      { style: "area" },
      { sourceParams: { goalId: "demo-goal-signup" } },
    ),
    oldCard(
      "time-series",
      "fat",
      "goal.conversion-rate",
      { basis: "sessions" },
      { style: "line" },
      { sourceParams: { goalId: "demo-goal-purchase" } },
    ),
    oldCard(
      "time-series",
      "fat",
      "goal.converted",
      { basis: "sessions" },
      { style: "bar" },
      { sourceParams: { goalId: "demo-goal-purchase" } },
    ),
    trend("fat", "event.count", "bar"),
    group("ranking", "fat", "event.count", "event.name"),
    group("donut", "fat", "traffic.sessions", "source.channel"),
    oldCard(
      "text",
      "fat",
      "",
      {},
      {
        text: "Conversion rates use sessions as the basis. Click any bar or row to filter the whole dashboard; the mobile signups card keeps its own fixed filter.",
      },
      {},
      "How to read this",
    ),
  ]);
  row("004", "Store vs. corporate site", site("demo-site-002"), "30d", [
    oldCard(
      "time-series",
      "bigCube",
      "traffic.visitors",
      {},
      { style: "line" },
      { sources: ["primary", "secondary"] },
    ),
    oldCard(
      "time-series",
      "fat",
      "traffic.views",
      {},
      { style: "line" },
      { sources: ["primary", "secondary"] },
    ),
    oldCard(
      "time-series",
      "fat",
      "traffic.bounce-rate",
      {},
      { style: "line" },
      { sources: ["primary", "secondary"] },
    ),
    oldCard(
      "time-series",
      "fat",
      "traffic.avg-duration",
      {},
      { style: "line" },
      { sources: ["primary", "secondary"] },
    ),
    oldCard(
      "time-series",
      "fat",
      "traffic.views-per-session",
      {},
      { style: "line" },
      { sources: ["primary", "secondary"] },
    ),
    oldCard(
      "category-bar",
      "tall",
      "traffic.visitors",
      { dimension: "client.deviceType" },
      {},
      { sources: ["primary", "secondary"] },
    ),
    oldCard(
      "category-bar",
      "tall",
      "traffic.visitors",
      { dimension: "source.channel" },
      {},
      { sources: ["primary", "secondary"] },
    ),
    oldCard(
      "category-bar",
      "tall",
      "traffic.visitors",
      { dimension: "geo.country" },
      {},
      { sources: ["primary", "secondary"] },
    ),
    oldCard(
      "category-bar",
      "tall",
      "traffic.visitors",
      { dimension: "client.browser" },
      {},
      { sources: ["primary", "secondary"] },
    ),
    oldCard(
      "category-bar",
      "tall",
      "traffic.visitors",
      { dimension: "client.osVersion" },
      {},
      { sources: ["primary", "secondary"] },
    ),
    oldCard(
      "category-bar",
      "tall",
      "traffic.visitors",
      { dimension: "client.language" },
      {},
      { sources: ["primary", "secondary"] },
    ),
  ]);
  row("005", "Web Vitals", site("demo-site-002"), "30d", [
    oldCard(
      "metric",
      "cube",
      "performance.lcp",
      { statistic: "p75" },
      { trend: "off" },
    ),
    oldCard(
      "metric",
      "cube",
      "performance.inp",
      { statistic: "p75" },
      { trend: "off" },
    ),
    oldCard(
      "metric",
      "cube",
      "performance.cls",
      { statistic: "p75" },
      { trend: "off" },
    ),
    oldCard(
      "metric",
      "cube",
      "performance.fcp",
      { statistic: "p75" },
      { trend: "off" },
    ),
    oldCard(
      "metric",
      "cube",
      "performance.ttfb",
      { statistic: "p75" },
      { trend: "off" },
    ),
    oldCard(
      "metric",
      "cube",
      "performance.lcp",
      { statistic: "p75" },
      { trend: "sparkline" },
      {
        context: {
          filterMode: "independent",
          filterDsl: 'client.deviceType eq "mobile"',
          scopePreference: "auto",
        },
      },
      "Mobile LCP (p75)",
    ),
    oldCard(
      "time-series",
      "bigCube",
      "performance.lcp",
      { statistic: "p75" },
      { style: "line" },
    ),
    oldCard(
      "time-series",
      "fat",
      "performance.inp",
      { statistic: "p75" },
      { style: "line" },
    ),
    oldCard(
      "time-series",
      "fat",
      "performance.cls",
      { statistic: "p75" },
      { style: "line" },
    ),
    oldCard(
      "time-series",
      "fat",
      "performance.fcp",
      { statistic: "p75" },
      { style: "line" },
    ),
    oldCard(
      "time-series",
      "fat",
      "performance.ttfb",
      { statistic: "p75" },
      { style: "line" },
    ),
    oldCard(
      "time-series",
      "fat",
      "performance.inp",
      { statistic: "p75" },
      { style: "line" },
      {
        context: {
          filterMode: "independent",
          filterDsl: 'client.deviceType eq "mobile"',
          scopePreference: "auto",
        },
      },
      "Mobile INP (p75)",
    ),
    oldCard(
      "time-series",
      "fat",
      "performance.cls",
      { statistic: "p75" },
      { style: "line" },
      {
        context: {
          filterMode: "independent",
          filterDsl: 'client.deviceType eq "mobile"',
          scopePreference: "auto",
        },
      },
      "Mobile CLS (p75)",
    ),
    group("ratio-bar", "fat", "traffic.visitors", "client.deviceType"),
  ]);
  row("006", "Engagement", site("demo-site-001"), "30d", [
    figure("event.count", "area"),
    figure("event.visitors", "sparkline"),
    oldCard(
      "metric",
      "cube",
      "calculated",
      {
        operands: {
          A: { definitionId: "event.visitors" },
          B: { definitionId: "traffic.visitors" },
        },
        formula: "A / B",
        format: { kind: "percent", decimals: 1 },
        polarity: "higher-better",
      },
      { trend: "off" },
      {},
      "Event participation",
    ),
    figure("event.sessions", "sparkline"),
    figure("traffic.avg-duration", "off"),
    figure("traffic.views-per-session", "off"),
    oldCard("retention", "bigCube", "retention.cohorts", {
      granularity: "week",
    }),
    group("ranking", "tall", "event.count", "event.name"),
    group("ranking", "tall", "traffic.sessions", "page.exit"),
    trend("fat", "event.count", "bar"),
    trend("fat", "traffic.avg-duration", "line"),
    trend("fat", "traffic.views-per-session", "line"),
    trend("fat", "traffic.bounce-rate", "line"),
    group("ranking", "fat", "traffic.views", "page.path"),
  ]);
  row("007", "Newsroom content", site("demo-site-003"), "30d", [
    figure("traffic.views", "area"),
    figure("traffic.visitors", "sparkline"),
    figure("traffic.sessions", "sparkline"),
    figure("traffic.views-per-session", "sparkline"),
    figure("traffic.bounce-rate", "sparkline"),
    figure("traffic.avg-duration", "off"),
    group("table", "bigCube", "traffic.views", "page.path"),
    group("ranking", "bigCube", "traffic.views", "page.title"),
    group("ranking", "tall", "traffic.sessions", "page.entry"),
    group("ranking", "tall", "traffic.sessions", "page.exit"),
    trend("bigCube", "traffic.views", "bar"),
    oldCard("heatmap", "bigCube", "traffic.views"),
    trend("fat", "traffic.avg-duration", "line"),
    group("ratio-bar", "fat", "traffic.views", "client.deviceType"),
  ]);
  row("010", "Newsroom readers by place", site("demo-site-003"), "30d", [
    figure("traffic.visitors", "area"),
    figure("traffic.sessions", "sparkline"),
    figure("traffic.avg-duration", "sparkline"),
    figure("traffic.bounce-rate", "sparkline"),
    group("ratio-bar", "fat", "traffic.visitors", "geo.continent"),
    oldCard("geo-map", "bigCube", "traffic.visitors"),
    group("ranking", "tall", "traffic.visitors", "geo.country"),
    group("ranking", "tall", "traffic.visitors", "geo.region"),
    group("ranking", "tall", "traffic.visitors", "geo.city"),
    group("ranking", "tall", "traffic.visitors", "client.language"),
    trend("fat", "traffic.visitors", "bar"),
    group("ranking", "fat", "traffic.visitors", "geo.timezone"),
    group("ranking", "fat", "traffic.visitors", "geo.organization"),
  ]);
  row("011", "Store today", site("demo-site-002"), "today", [
    figure("realtime.active-visitors", "off"),
    figure("traffic.visitors", "area"),
    figure("traffic.views", "area"),
    figure("traffic.sessions", "sparkline"),
    figure("traffic.bounce-rate", "sparkline"),
    figure("traffic.avg-duration", "sparkline"),
    trend("bigCube", "traffic.visitors", "bar"),
    group("ranking", "bigCube", "traffic.views", "page.path"),
    group("ranking", "bigCube", "traffic.visitors", "source.link"),
    group("ranking", "tall", "traffic.visitors", "source.domain"),
    group("ranking", "tall", "event.count", "event.name"),
    group("donut", "fat", "traffic.visitors", "source.channel"),
    group("ratio-bar", "fat", "traffic.visitors", "client.deviceType"),
    group("ranking", "fat", "traffic.visitors", "geo.country"),
    group("ranking", "fat", "traffic.sessions", "page.entry"),
  ]);
  row(
    "002",
    "Team overview",
    { type: "team", teamId: "demo-team-001" },
    "30d",
    [
      figure("traffic.visitors", "area"),
      figure("traffic.views", "area"),
      figure("traffic.sessions", "off"),
      figure("traffic.bounce-rate", "off"),
      figure("traffic.avg-duration", "off"),
      figure("traffic.views-per-session", "off"),
      group("table", "bigCube", "traffic.visitors", "site"),
      trend("fat", "traffic.visitors", "bar"),
      trend("fat", "traffic.views", "bar"),
      group("donut", "fat", "traffic.visitors", "site"),
      group("ratio-bar", "fat", "traffic.views", "site"),
    ],
  );
  row("008", "Store acquisition", site("demo-site-002"), "30d", [
    figure("traffic.visitors", "area"),
    figure("traffic.sessions", "sparkline"),
    figure("traffic.views", "sparkline"),
    figure("traffic.avg-duration", "sparkline"),
    figure("traffic.bounce-rate", "off"),
    oldCard(
      "metric",
      "cube",
      "calculated",
      {
        operands: {
          A: { definitionId: "traffic.views" },
          B: { definitionId: "traffic.visitors" },
        },
        formula: "A / B",
        format: { kind: "decimal", decimals: 1 },
        polarity: "higher-better",
      },
      { trend: "off" },
      {},
      "Views per visitor",
    ),
    group("table", "bigCube", "traffic.visitors", "source.domain"),
    group("ranking", "bigCube", "traffic.visitors", "source.link"),
    group("ranking", "bigCube", "traffic.sessions", "page.entry"),
    trend("bigCube", "traffic.visitors", "bar"),
    group("donut", "fat", "traffic.visitors", "source.channel"),
    group("ranking", "fat", "traffic.visitors", "geo.country"),
    group("ratio-bar", "fat", "traffic.visitors", "client.deviceType"),
    trend("fat", "traffic.bounce-rate", "line"),
  ]);
  row("009", "Audience & devices", site("demo-site-001"), "30d", [
    figure("traffic.visitors", "area"),
    figure("traffic.views", "sparkline"),
    figure("traffic.sessions", "sparkline"),
    figure("traffic.avg-duration", "sparkline"),
    figure("traffic.bounce-rate", "sparkline"),
    figure("traffic.views-per-session", "sparkline"),
    group("table", "bigCube", "traffic.visitors", "client.browser"),
    group("ranking", "tall", "traffic.visitors", "client.osVersion"),
    group("ranking", "tall", "traffic.visitors", "client.screenSize"),
    group("ranking", "tall", "traffic.visitors", "client.language"),
    group("ratio-bar", "tall", "traffic.visitors", "client.deviceType"),
    trend("fat", "traffic.visitors", "bar"),
    oldCard(
      "time-series",
      "fat",
      "calculated",
      {
        operands: {
          A: {
            definitionId: "traffic.visitors",
            filterDsl: 'client.deviceType eq "mobile"',
          },
          B: { definitionId: "traffic.visitors" },
        },
        formula: "A / B",
        format: { kind: "percent", decimals: 1 },
        polarity: "neutral",
      },
      { style: "line" },
      {},
      "Mobile visitor share",
    ),
    group("ranking", "fat", "traffic.visitors", "geo.country"),
  ]);
  return rows;
}
