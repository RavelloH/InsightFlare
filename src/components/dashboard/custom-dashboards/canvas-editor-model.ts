import type { ColumnRef, DatasetColumn } from "@/lib/analytics/dataset";
import {
  type DashboardCardV2,
  type DashboardQueryV2,
  dashboardQueryV2Schema,
} from "@/lib/custom-dashboards/contract/config-v2";
import {
  type CanvasPreset,
  getCanvasPreset,
  type PresetId,
  type PresetRole,
} from "@/lib/custom-dashboards/contract/visualization-v2";
import { newEditorId } from "@/lib/custom-dashboards/editor/draft";
import type {
  VISIT_EXPLORE_DIMENSIONS,
  VISIT_EXPLORE_METRICS,
} from "@/lib/edge/analytics/contract/operations/explore";

export type PresetVisual = Extract<
  DashboardCardV2["visualization"],
  { mode: "preset" }
>;
export type VisitMetric = (typeof VISIT_EXPLORE_METRICS)[number];
export type VisitDimension = (typeof VISIT_EXPLORE_DIMENSIONS)[number];
/** A field the editor can bind, from a read dataset or a planned query. */
export type BindableField = {
  readonly datasetId: string;
  readonly column: Pick<
    DatasetColumn,
    "id" | "label" | "type" | "role" | "semanticType"
  > &
    Partial<DatasetColumn>;
};

export const newVisual = (id: PresetId): PresetVisual => ({
  mode: "preset",
  presetId: id,
  presetVersion: 1,
  bindings: {},
  options: {},
  overrides: [],
});
export const queryContext = {
  filterMode: "inherit",
  filterDsl: "",
  scopePreference: "auto",
} as const;
export const NUMERIC_TYPES: ReadonlySet<string> = new Set([
  "number",
  "integer",
  "decimal",
]);

export function blankCanvasCard(): DashboardCardV2 {
  return {
    id: newEditorId("c"),
    title: "",
    description: "",
    queries: [],
    transforms: [],
    visualization: newVisual("metric"),
  };
}

export function makeCanvasQuery(
  siteId: string,
  kind: DashboardQueryV2["kind"],
  id: string,
  fact: "visit" | "event" = "visit",
): DashboardQueryV2 {
  const base = {
    id,
    source: { type: "site", siteId },
    context: queryContext,
  };
  return dashboardQueryV2Schema.parse(
    kind === "fixed"
      ? { ...base, kind, shape: "scalar", definitionId: "traffic.views" }
      : kind === "realtime"
        ? {
            ...base,
            kind,
            shape: "scalar",
            definitionId: "realtime.active-visitors",
          }
        : {
            ...base,
            kind,
            definition:
              fact === "visit"
                ? {
                    source: "visit",
                    grain: "visit",
                    dimensions: [],
                    measures: [
                      { id: "views", operation: "metric", metric: "views" },
                    ],
                  }
                : {
                    source: "event",
                    grain: "event",
                    dimensions: [],
                    measures: [
                      { id: "value", operation: "count", entity: "event" },
                    ],
                  },
          },
  );
}

export function isEligible(
  rule: PresetRole,
  column: BindableField["column"],
): boolean {
  if (rule.kind === "numeric") return NUMERIC_TYPES.has(column.type);
  if (rule.kind === "instant") return column.type === "instant";
  if (rule.kind === "interval") return column.type === "interval";
  if (rule.kind === "geo")
    return ["geo", "country", "region", "city", "location"].includes(
      column.semanticType ?? "",
    );
  if (rule.kind === "dimension") return column.role === "dimension";
  return true;
}

const sameRef = (a: ColumnRef, b: ColumnRef) =>
  a.datasetId === b.datasetId && a.fieldId === b.fieldId;

/**
 * Fills a preset's field roles from the available fields. Refs to fields a
 * fresh read no longer has are dropped first. `required` fills each role up
 * to its minimum only, so a field the user removed from an optional slot
 * stays removed; `all` also fills multi-field roles (values, hierarchy,
 * table columns) up to their maximum, for a chart that was just chosen.
 */
export function autoBindVisual(
  visual: PresetVisual,
  fields: readonly BindableField[],
  fill: "required" | "all",
  freshDatasets: readonly string[] = [],
): PresetVisual {
  const preset = getCanvasPreset(visual.presetId);
  if (!preset) return visual;
  const has = (ref: ColumnRef) =>
    fields.some(
      (field) =>
        field.datasetId === ref.datasetId && field.column.id === ref.fieldId,
    );
  let changed = false;
  const bindings: Record<string, ColumnRef[]> = {};
  for (const [role, refs] of Object.entries(visual.bindings)) {
    const kept = refs.filter(
      (ref) => !freshDatasets.includes(ref.datasetId) || has(ref),
    );
    if (kept.length !== refs.length) changed = true;
    bindings[role] = kept;
  }
  const used = () => Object.values(bindings).flat();
  const take = (role: string, rule: PresetRole, limit: number) => {
    const current = bindings[role] ?? [];
    for (const field of fields) {
      if (current.length >= limit) break;
      const ref = { datasetId: field.datasetId, fieldId: field.column.id };
      if (!isEligible(rule, field.column)) continue;
      if (used().some((item) => sameRef(item, ref))) continue;
      current.push(ref);
      changed = true;
    }
    bindings[role] = current;
  };
  const roles = Object.entries(preset.roles);
  for (const [role, rule] of roles) take(role, rule, rule.min);
  if (fill === "all")
    for (const [role, rule] of roles)
      if (rule.max > 1 && rule.kind !== "any") take(role, rule, rule.max);
  if (!changed) return visual;
  return {
    ...visual,
    bindings: Object.fromEntries(
      Object.entries(bindings).filter(([, refs]) => refs.length > 0),
    ),
  };
}

/** Required roles the fields cannot fill, for a chart that needs other data. */
export function missingRoles(
  preset: CanvasPreset,
  fields: readonly BindableField[],
): string[] {
  return Object.entries(preset.roles)
    .filter(
      ([, rule]) =>
        rule.min > 0 &&
        fields.filter((field) => isEligible(rule, field.column)).length <
          rule.min,
    )
    .map(([role]) => role);
}

export function changeCanvasPreset(
  visual: DashboardCardV2["visualization"],
  presetId: PresetId,
): PresetVisual {
  const next = newVisual(presetId);
  const preset = getCanvasPreset(presetId);
  if (visual.mode !== "preset" || !preset) return next;
  const old = getCanvasPreset(visual.presetId);
  const bindings = Object.fromEntries(
    Object.entries(visual.bindings)
      .filter(([role]) =>
        Boolean(
          preset.roles[role] &&
          old?.roles[role]?.kind === preset.roles[role]?.kind,
        ),
      )
      .map(([role, refs]) => [
        role,
        refs.slice(0, preset.roles[role]?.max ?? 0),
      ]),
  );
  return { ...next, bindings, overrides: visual.overrides };
}

type Recipe = {
  readonly dimensions: readonly VisitDimension[];
  readonly metrics: readonly VisitMetric[];
};
const trend: Recipe = { dimensions: ["visitedAt"], metrics: ["views"] };
const pages: Recipe = { dimensions: ["pathname"], metrics: ["views"] };
// Share charts are fed counts that add up; a visitor can use several devices,
// so visitors would not sum to the total.
const devices: Recipe = { dimensions: ["deviceType"], metrics: ["views"] };
const matrix: Recipe = {
  dimensions: ["deviceType", "browser"],
  metrics: ["views"],
};
/**
 * Example data for each chart that site visits can describe, so a chart
 * picked before any data still previews. Charts that need funnels, cohorts
 * or distributions have no recipe and keep the data the user sets up.
 */
const RECIPES: Partial<Record<PresetId, Recipe>> = {
  metric: { dimensions: [], metrics: ["views"] },
  "metric-list": { dimensions: [], metrics: ["views", "visitors", "sessions"] },
  line: trend,
  area: trend,
  "time-bar": trend,
  combo: { dimensions: ["visitedAt"], metrics: ["views", "visitors"] },
  "calendar-heatmap": trend,
  "category-bar": pages,
  ranking: pages,
  lollipop: pages,
  pareto: pages,
  dumbbell: { dimensions: ["pathname"], metrics: ["visitors", "sessions"] },
  pie: devices,
  donut: devices,
  "ratio-bar": devices,
  waffle: devices,
  radar: { dimensions: ["browser"], metrics: ["views"] },
  treemap: matrix,
  sunburst: matrix,
  icicle: matrix,
  mosaic: matrix,
  heatmap: matrix,
  "bubble-matrix": matrix,
  scatter: { dimensions: ["pathname"], metrics: ["views", "visitors"] },
  bubble: {
    dimensions: ["pathname"],
    metrics: ["views", "visitors", "sessions"],
  },
  "geo-map": { dimensions: ["country"], metrics: ["visitors"] },
  table: { dimensions: ["pathname"], metrics: ["views", "visitors"] },
  "pivot-table": {
    dimensions: ["country", "deviceType"],
    metrics: ["visitors"],
  },
};

export function hasCanvasRecipe(preset: PresetId) {
  return Boolean(RECIPES[preset]);
}

/**
 * Replaces the card's data with the chart's example query on one site and
 * binds its fields, keeping the title, description and chart options.
 */
export type RecipeFact = "visit" | "event";

/** Which kind of data an explore query reads, for picking its example. */
export function queryFact(query: DashboardQueryV2): RecipeFact | undefined {
  return query.kind === "explore" ? query.definition.source : undefined;
}

const EVENT_ENTITY = {
  views: "event",
  visitors: "visitor",
  sessions: "session",
} as const;

/** The same example, read from custom events instead of page visits. */
function eventDefinition(recipe: Recipe) {
  return {
    source: "event",
    grain: "event",
    measures: recipe.metrics.map((metric) => ({
      id: metric,
      operation: "count",
      entity: EVENT_ENTITY[metric as keyof typeof EVENT_ENTITY] ?? "event",
    })),
    dimensions: recipe.dimensions.map((field) => ({
      id: field,
      field:
        field === "visitedAt"
          ? { kind: "event", field: "occurredAt" }
          : field === "pathname" || field === "title"
            ? { kind: "event", field: "key" }
            : { kind: "visit", field },
    })),
  };
}

export function applyCanvasRecipe(
  card: DashboardCardV2,
  siteId: string,
  presetId: PresetId,
  fact: RecipeFact = "visit",
): DashboardCardV2 | null {
  const recipe = RECIPES[presetId];
  if (!recipe) return null;
  const id = newEditorId("q");
  const time = recipe.dimensions.includes("visitedAt");
  const base =
    fact === "event"
      ? eventDefinition(recipe)
      : {
          source: "visit",
          grain: "visit",
          measures: recipe.metrics.map((metric) => ({
            id: metric,
            operation: "metric",
            metric,
          })),
          dimensions: recipe.dimensions.map((field) => ({
            id: field,
            field: { kind: "visit", field },
          })),
        };
  const parsed = dashboardQueryV2Schema.safeParse({
    id,
    kind: "explore",
    source: { type: "site", siteId },
    context: queryContext,
    definition: {
      ...base,
      ...(time ? { interval: "day" } : {}),
      ...(!time && recipe.dimensions.length
        ? { sort: { id: recipe.metrics[0], direction: "desc" } }
        : {}),
    },
  });
  if (!parsed.success) return null;
  const planned: BindableField[] = [
    ...recipe.dimensions.map((field) => ({
      datasetId: id,
      column: {
        id: field,
        label: field,
        role: "dimension" as const,
        type:
          field === "visitedAt" ? ("instant" as const) : ("string" as const),
        semanticType: field === "country" ? "country" : null,
      },
    })),
    ...recipe.metrics.map((metric) => ({
      datasetId: id,
      column: {
        id: metric,
        label: metric,
        role: "measure" as const,
        type: "integer" as const,
        semanticType: null,
      },
    })),
  ];
  // The overrides name fields of the data being replaced, so they go with it.
  const start =
    card.visualization.mode === "preset" &&
    card.visualization.presetId === presetId
      ? { ...card.visualization, bindings: {}, overrides: [] }
      : newVisual(presetId);
  return {
    ...card,
    queries: [parsed.data],
    transforms: [],
    visualization: autoBindVisual(start, planned, "all"),
  };
}
