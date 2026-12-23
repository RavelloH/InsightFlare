import {
  type CanvasTransform,
  canvasTransformSchema,
} from "@/lib/analytics/canvas-transforms";
import {
  type DashboardCardV2,
  type DashboardQueryV2,
  dashboardQueryV2Schema,
} from "@/lib/custom-dashboards/contract/config-v2";
import {
  getCanvasPreset,
  type PresetId,
} from "@/lib/custom-dashboards/contract/visualization-v2";
import { newEditorId } from "@/lib/custom-dashboards/editor/draft";
import { inferCanvasCardSchema } from "@/lib/custom-dashboards/query/canvas-card-schema";

import {
  autoBindVisual,
  type BindableField,
  newVisual,
  queryContext,
  type VisitDimension,
  type VisitMetric,
} from "./canvas-editor-model";

/**
 * Starting data for every chart, so a chart picked before any data still
 * previews something that fits it. Charts a site's page views can describe
 * read fixed reports (rollups, no size limit) where one exists, and Explore
 * otherwise. Field ids are named after the chart's roles where that is
 * possible, so binding them is unambiguous.
 */
export type ScaffoldFact = "visit" | "event";
export interface ScaffoldContext {
  readonly siteId: string;
  /** What the card already reads; event data keeps its examples on events. */
  readonly fact?: ScaffoldFact;
  /** Read visits themselves, not the preset metric a chart may start from. */
  readonly explore?: boolean;
  /** Where to read, when that is more than the one site. */
  readonly source?: DashboardQueryV2["source"];
  /** A funnel of the site, for the funnel chart. */
  readonly funnelId?: string;
}

type Query = Record<string, unknown>;
interface Plan {
  readonly queries: readonly Query[];
  readonly transforms?: readonly Record<string, unknown>[];
}

const fixed = (
  definitionId: string,
  shape: string,
  extra: Record<string, unknown> = {},
): Query => ({ kind: "fixed", definitionId, shape, ...extra });
const category = (dimension: string) =>
  fixed("traffic.views", "category-series", {
    semanticParams: { dimension },
  });

type VisitMeasure =
  VisitMetric | { readonly id: string; readonly op: "min" | "max" | "avg" };
interface VisitRecipe {
  readonly dimensions: readonly VisitDimension[];
  readonly measures: readonly VisitMeasure[];
  readonly statistics?: readonly Record<string, unknown>[];
}
const duration = { kind: "visit", field: "durationMs" } as const;

function visit(recipe: VisitRecipe): Query {
  const time = recipe.dimensions.includes("visitedAt");
  const first = recipe.measures[0];
  return {
    kind: "explore",
    definition: {
      source: "visit",
      grain: "visit",
      dimensions: recipe.dimensions.map((field) => ({
        id: field,
        field: { kind: "visit", field },
      })),
      measures: recipe.measures.map((measure) =>
        typeof measure === "string"
          ? { id: measure, operation: "metric", metric: measure }
          : { id: measure.id, operation: measure.op, field: duration },
      ),
      ...(recipe.statistics ? { statistics: recipe.statistics } : {}),
      ...(time ? { interval: "day" } : {}),
      ...(!time && recipe.dimensions.length && first
        ? {
            sort: {
              id: typeof first === "string" ? first : first.id,
              direction: "desc",
            },
          }
        : {}),
    },
  };
}

const EVENT_ENTITY = {
  views: "event",
  visitors: "visitor",
  sessions: "session",
} as const;
/** The same example read from custom events instead of page visits. */
function event(recipe: VisitRecipe): Query | null {
  if (recipe.statistics) return null;
  const measures = recipe.measures.flatMap((measure) =>
    typeof measure === "string"
      ? [
          {
            id: measure,
            operation: "count",
            entity:
              EVENT_ENTITY[measure as keyof typeof EVENT_ENTITY] ?? "event",
          },
        ]
      : [],
  );
  if (measures.length !== recipe.measures.length) return null;
  const time = recipe.dimensions.includes("visitedAt");
  return {
    kind: "explore",
    definition: {
      source: "event",
      grain: "event",
      measures,
      dimensions: recipe.dimensions.map((field) => ({
        id: field,
        field:
          field === "visitedAt"
            ? { kind: "event", field: "occurredAt" }
            : field === "pathname" || field === "title"
              ? { kind: "event", field: "key" }
              : { kind: "visit", field },
      })),
      ...(time ? { interval: "day" } : {}),
      ...(!time && recipe.dimensions.length && measures[0]
        ? { sort: { id: measures[0].id, direction: "desc" } }
        : {}),
    },
  };
}

const window = (
  operation: "difference" | "rank",
  fieldId: string,
  as: string,
  order: string,
  partitionBy: readonly string[] = [],
) => ({
  kind: "window",
  params: {
    operation,
    fieldId,
    as,
    partitionBy,
    order: [
      {
        fieldId: order,
        direction: operation === "rank" ? "desc" : "asc",
        absent: "last",
      },
    ],
  },
});

const trend = fixed("traffic.views", "time-series");
const trendRecipe: VisitRecipe = {
  dimensions: ["visitedAt"],
  measures: ["views"],
};
const pagesRecipe: VisitRecipe = {
  dimensions: ["pathname"],
  measures: ["views"],
};
const devicesRecipe: VisitRecipe = {
  dimensions: ["deviceType"],
  measures: ["views"],
};
const matrixRecipe: VisitRecipe = {
  dimensions: ["deviceType", "browser"],
  measures: ["views"],
};
const distribution = (
  operation: "histogram" | "density" | "cdf" | "box_summary",
): Record<string, unknown> => ({
  id: "duration",
  field: duration,
  operation,
  ...(operation === "box_summary" ? {} : { bins: 12 }),
});

/**
 * Per chart: the visit-data plan (fixed where possible) and, when the card
 * reads custom events, the event recipe. `null`: the chart needs data only
 * the user can name (two numeric event properties, a defined funnel).
 */
const SCAFFOLDS: Record<
  PresetId,
  {
    readonly visit: Plan | ((context: ScaffoldContext) => Plan | null) | null;
    readonly event?: VisitRecipe;
  }
> = {
  metric: {
    visit: { queries: [fixed("traffic.views", "scalar")] },
    event: { dimensions: [], measures: ["views"] },
  },
  "metric-list": {
    visit: {
      queries: [
        visit({ dimensions: [], measures: ["views", "visitors", "sessions"] }),
      ],
    },
    event: { dimensions: [], measures: ["views", "visitors", "sessions"] },
  },
  gauge: { visit: { queries: [fixed("traffic.views", "scalar")] } },
  bullet: { visit: { queries: [fixed("traffic.views", "scalar")] } },
  progress: { visit: { queries: [fixed("traffic.views", "scalar")] } },
  line: { visit: { queries: [trend] }, event: trendRecipe },
  area: { visit: { queries: [trend] }, event: trendRecipe },
  "time-bar": { visit: { queries: [trend] }, event: trendRecipe },
  step: { visit: { queries: [trend] }, event: trendRecipe },
  // Views split by device: a complete, additive partition to stream.
  streamgraph: {
    visit: {
      queries: [
        visit({ dimensions: ["visitedAt", "deviceType"], measures: ["views"] }),
      ],
    },
    event: { dimensions: ["visitedAt", "deviceType"], measures: ["views"] },
  },
  // Always by the day, whatever interval the dashboard is read at.
  "calendar-heatmap": {
    visit: { queries: [visit(trendRecipe)] },
    event: trendRecipe,
  },
  combo: {
    visit: {
      queries: [
        visit({ dimensions: ["visitedAt"], measures: ["views", "visitors"] }),
      ],
    },
    event: { dimensions: ["visitedAt"], measures: ["views", "visitors"] },
  },
  "range-band": {
    visit: {
      queries: [
        visit({
          dimensions: ["visitedAt"],
          measures: [
            { id: "lower", op: "min" },
            { id: "center", op: "avg" },
            { id: "upper", op: "max" },
          ],
        }),
      ],
    },
  },
  bump: {
    visit: {
      queries: [
        visit({ dimensions: ["visitedAt", "browser"], measures: ["views"] }),
      ],
      transforms: [window("rank", "views", "rank", "views", ["visitedAt"])],
    },
  },
  "category-bar": {
    visit: { queries: [category("page.path")] },
    event: pagesRecipe,
  },
  lollipop: { visit: { queries: [category("page.path")] }, event: pagesRecipe },
  pareto: { visit: { queries: [category("page.path")] }, event: pagesRecipe },
  dumbbell: {
    visit: {
      queries: [
        visit({ dimensions: ["pathname"], measures: ["visitors", "sessions"] }),
      ],
    },
    event: { dimensions: ["pathname"], measures: ["visitors", "sessions"] },
  },
  slope: {
    visit: {
      queries: [
        visit({ dimensions: ["pathname"], measures: ["visitors", "sessions"] }),
      ],
    },
    event: { dimensions: ["pathname"], measures: ["visitors", "sessions"] },
  },
  "diverging-bar": {
    visit: {
      queries: [trend],
      transforms: [window("difference", "value", "signedValue", "time")],
    },
  },
  "range-bar": {
    visit: {
      queries: [
        visit({
          dimensions: ["deviceType"],
          measures: [
            { id: "lower", op: "min" },
            { id: "upper", op: "max" },
          ],
        }),
      ],
    },
  },
  waterfall: {
    visit: {
      queries: [trend],
      transforms: [window("difference", "value", "delta", "time")],
    },
  },
  radar: {
    visit: { queries: [category("client.browser")] },
    event: { dimensions: ["browser"], measures: ["views"] },
  },
  pie: {
    visit: { queries: [category("client.deviceType")] },
    event: devicesRecipe,
  },
  donut: {
    visit: { queries: [category("client.deviceType")] },
    event: devicesRecipe,
  },
  "ratio-bar": {
    visit: { queries: [category("client.deviceType")] },
    event: devicesRecipe,
  },
  waffle: {
    visit: { queries: [category("client.deviceType")] },
    event: devicesRecipe,
  },
  treemap: { visit: { queries: [visit(matrixRecipe)] }, event: matrixRecipe },
  sunburst: { visit: { queries: [visit(matrixRecipe)] }, event: matrixRecipe },
  icicle: { visit: { queries: [visit(matrixRecipe)] }, event: matrixRecipe },
  mosaic: { visit: { queries: [visit(matrixRecipe)] }, event: matrixRecipe },
  "bubble-matrix": {
    visit: { queries: [visit(matrixRecipe)] },
    event: matrixRecipe,
  },
  heatmap: {
    visit: { queries: [fixed("traffic.views", "matrix")] },
    event: matrixRecipe,
  },
  histogram: {
    visit: {
      queries: [
        visit({
          dimensions: [],
          measures: [],
          statistics: [distribution("histogram")],
        }),
      ],
    },
  },
  cdf: {
    visit: {
      queries: [
        visit({
          dimensions: [],
          measures: [],
          statistics: [distribution("cdf")],
        }),
      ],
    },
  },
  density: {
    visit: {
      queries: [
        visit({
          dimensions: [],
          measures: [],
          statistics: [distribution("density")],
        }),
      ],
    },
  },
  violin: {
    visit: {
      queries: [
        visit({
          dimensions: ["deviceType"],
          measures: [],
          statistics: [distribution("density")],
        }),
      ],
    },
  },
  "box-plot": {
    visit: {
      queries: [
        visit({
          dimensions: ["deviceType"],
          measures: [],
          statistics: [distribution("box_summary")],
        }),
      ],
    },
  },
  // Two numeric fields of one fact: visits have one (duration), so this
  // needs event properties the user names.
  "histogram-2d": { visit: null },
  scatter: {
    visit: {
      queries: [
        visit({ dimensions: ["pathname"], measures: ["views", "visitors"] }),
      ],
    },
    event: { dimensions: ["pathname"], measures: ["views", "visitors"] },
  },
  bubble: {
    visit: {
      queries: [
        visit({
          dimensions: ["pathname"],
          measures: ["views", "visitors", "sessions"],
        }),
      ],
    },
    event: {
      dimensions: ["pathname"],
      measures: ["views", "visitors", "sessions"],
    },
  },
  "geo-map": {
    visit: { queries: [fixed("traffic.visitors", "geo-series")] },
    event: { dimensions: ["country"], measures: ["visitors"] },
  },
  funnel: {
    visit: ({ funnelId }) =>
      funnelId
        ? {
            queries: [
              fixed("funnel.steps", "ordered-steps", {
                sourceParams: { funnelId },
              }),
            ],
          }
        : null,
  },
  retention: {
    visit: {
      queries: [
        fixed("retention.cohorts", "cohort-matrix", {
          semanticParams: { granularity: "week" },
        }),
      ],
    },
  },
  table: {
    visit: {
      queries: [
        visit({ dimensions: ["pathname"], measures: ["views", "visitors"] }),
      ],
    },
    event: { dimensions: ["pathname"], measures: ["views", "visitors"] },
  },
  "pivot-table": {
    visit: {
      queries: [
        visit({
          dimensions: ["country", "deviceType"],
          measures: ["visitors"],
        }),
      ],
    },
    event: { dimensions: ["country", "deviceType"], measures: ["visitors"] },
  },
  // Text has no data: its scaffold is no queries at all.
  text: { visit: { queries: [] } },
};

function planFor(presetId: PresetId, context: ScaffoldContext): Plan | null {
  const entry = SCAFFOLDS[presetId];
  if (context.fact === "event" && entry.event) {
    const query = event(entry.event);
    if (query) return { queries: [query] };
  }
  if (context.explore && context.fact === "visit" && entry.event)
    return { queries: [visit(entry.event)] };
  return typeof entry.visit === "function" ? entry.visit(context) : entry.visit;
}

/** Whether the chart has starting data for this context. */
export function hasCanvasScaffold(
  presetId: PresetId,
  context: Pick<ScaffoldContext, "funnelId" | "fact"> = {},
): boolean {
  return planFor(presetId, { siteId: "site", ...context }) !== null;
}

/**
 * Replaces the card's data with the chart's starting data and binds its
 * fields, keeping the title, description and the chart's own options.
 */
export function scaffoldCanvasCard(
  card: DashboardCardV2,
  presetId: PresetId,
  context: ScaffoldContext,
): DashboardCardV2 | null {
  const plan = planFor(presetId, context);
  if (!plan) return null;
  const queries: DashboardQueryV2[] = [];
  for (const query of plan.queries) {
    const parsed = dashboardQueryV2Schema.safeParse({
      id: newEditorId("q"),
      source: context.source ?? { type: "site", siteId: context.siteId },
      context: queryContext,
      ...query,
    });
    if (!parsed.success) return null;
    queries.push(parsed.data);
  }
  const transforms: CanvasTransform[] = [];
  for (const transform of plan.transforms ?? []) {
    const input = transforms.at(-1)?.id ?? queries[0]?.id;
    const parsed = canvasTransformSchema.safeParse({
      id: newEditorId("t"),
      inputs: input ? [input] : [],
      ...transform,
    });
    if (!parsed.success) return null;
    transforms.push(parsed.data);
  }
  const preset = getCanvasPreset(presetId);
  // The overrides name fields of the data being replaced, so they go with it.
  const start =
    card.visualization.mode === "preset" &&
    card.visualization.presetId === presetId
      ? { ...card.visualization, bindings: {}, overrides: [] }
      : newVisual(presetId);
  const next = { ...card, queries, transforms };
  const fields: BindableField[] = [
    ...inferCanvasCardSchema(next).values(),
  ].flatMap((schema) =>
    schema.status === "error"
      ? []
      : schema.columns.map((column) => ({ datasetId: schema.id, column })),
  );
  const terminal = transforms.at(-1)?.id;
  return {
    ...next,
    visualization: preset
      ? autoBindVisual(start, fields, "all", [], terminal)
      : start,
  };
}
