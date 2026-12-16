import { z } from "zod";

import { columnRefSchema } from "@/lib/analytics/dataset";

import type { VisualizationType } from "./config";
import type { CardSize } from "./sizes";

export type PresetCategory =
  | "metric"
  | "trend"
  | "comparison"
  | "composition"
  | "distribution"
  | "multivariate"
  | "business"
  | "content";

export const RENDER_FAMILIES = [
  "metric",
  "cartesian",
  "radial",
  "matrix",
  "calendar",
  "hierarchy",
  "geographic",
  "funnel",
  "cohort",
  "table",
  "content",
] as const;
const familySchema = z.enum(RENDER_FAMILIES);
export type RenderFamily = (typeof RENDER_FAMILIES)[number];
export type RoleKind =
  "numeric" | "instant" | "interval" | "geo" | "dimension" | "any";
export interface PresetRole {
  readonly min: number;
  readonly max: number;
  readonly kind: RoleKind;
}
export interface CanvasPreset {
  readonly id: string;
  readonly version: 1;
  readonly category: PresetCategory;
  readonly family: RenderFamily;
  readonly allowedSizes: readonly CardSize[];
  readonly defaultSize: CardSize;
  readonly roles: Readonly<Record<string, PresetRole>>;
  readonly legacy?: true;
  readonly requiresAdditivePartition?: true;
  readonly statistical?: true;
}

export const P3_PRESETS = [
  {
    id: "metric",
    version: 1,
    category: "metric",
    family: "metric",
    allowedSizes: ["cube", "fat", "bigCube"],
    defaultSize: "cube",
    roles: {
      value: { min: 1, max: 1, kind: "numeric" },
      trend: { min: 0, max: 1, kind: "any" },
      compare: { min: 0, max: 1, kind: "any" },
    },
    legacy: true,
  },
  {
    id: "metric-list",
    version: 1,
    category: "metric",
    family: "metric",
    allowedSizes: ["fat", "tall", "bigCube"],
    defaultSize: "fat",
    roles: { values: { min: 1, max: 6, kind: "numeric" } },
    legacy: true,
  },
  {
    id: "gauge",
    version: 1,
    category: "metric",
    family: "radial",
    allowedSizes: ["cube", "fat", "tall", "bigCube"],
    defaultSize: "cube",
    roles: {
      value: { min: 1, max: 1, kind: "numeric" },
      target: { min: 0, max: 1, kind: "numeric" },
    },
  },
  {
    id: "bullet",
    version: 1,
    category: "metric",
    family: "metric",
    allowedSizes: ["cube", "fat", "tall", "bigCube"],
    defaultSize: "fat",
    roles: {
      actual: { min: 1, max: 1, kind: "numeric" },
      target: { min: 1, max: 1, kind: "numeric" },
    },
  },
  {
    id: "progress",
    version: 1,
    category: "metric",
    family: "metric",
    allowedSizes: ["cube", "fat", "tall", "bigCube"],
    defaultSize: "cube",
    roles: {
      actual: { min: 1, max: 1, kind: "numeric" },
      target: { min: 1, max: 1, kind: "numeric" },
    },
  },
  {
    id: "line",
    version: 1,
    category: "trend",
    family: "cartesian",
    allowedSizes: ["fat", "bigCube"],
    defaultSize: "fat",
    roles: {
      time: { min: 1, max: 1, kind: "instant" },
      value: { min: 1, max: 8, kind: "numeric" },
      series: { min: 0, max: 1, kind: "dimension" },
    },
    legacy: true,
  },
  {
    id: "area",
    version: 1,
    category: "trend",
    family: "cartesian",
    allowedSizes: ["fat", "bigCube"],
    defaultSize: "fat",
    roles: {
      time: { min: 1, max: 1, kind: "instant" },
      value: { min: 1, max: 8, kind: "numeric" },
      series: { min: 0, max: 1, kind: "dimension" },
    },
    legacy: true,
  },
  {
    id: "time-bar",
    version: 1,
    category: "trend",
    family: "cartesian",
    allowedSizes: ["fat", "bigCube"],
    defaultSize: "fat",
    roles: {
      time: { min: 1, max: 1, kind: "instant" },
      value: { min: 1, max: 8, kind: "numeric" },
      series: { min: 0, max: 1, kind: "dimension" },
    },
    legacy: true,
  },
  {
    id: "step",
    version: 1,
    category: "trend",
    family: "cartesian",
    allowedSizes: ["fat", "bigCube"],
    defaultSize: "fat",
    roles: {
      time: { min: 1, max: 1, kind: "instant" },
      value: { min: 1, max: 1, kind: "numeric" },
      series: { min: 0, max: 1, kind: "dimension" },
    },
  },
  {
    id: "combo",
    version: 1,
    category: "trend",
    family: "cartesian",
    allowedSizes: ["fat", "bigCube"],
    defaultSize: "bigCube",
    roles: {
      time: { min: 1, max: 1, kind: "instant" },
      value: { min: 1, max: 8, kind: "numeric" },
    },
  },
  {
    id: "range-band",
    version: 1,
    category: "trend",
    family: "cartesian",
    allowedSizes: ["fat", "bigCube"],
    defaultSize: "fat",
    roles: {
      time: { min: 1, max: 1, kind: "instant" },
      lower: { min: 1, max: 1, kind: "numeric" },
      upper: { min: 1, max: 1, kind: "numeric" },
      center: { min: 0, max: 1, kind: "numeric" },
    },
  },
  {
    id: "bump",
    version: 1,
    category: "trend",
    family: "cartesian",
    allowedSizes: ["fat", "bigCube"],
    defaultSize: "bigCube",
    roles: {
      time: { min: 1, max: 1, kind: "instant" },
      rank: { min: 1, max: 1, kind: "numeric" },
      series: { min: 1, max: 1, kind: "dimension" },
    },
  },
  {
    id: "streamgraph",
    version: 1,
    category: "trend",
    family: "cartesian",
    allowedSizes: ["fat", "bigCube"],
    defaultSize: "bigCube",
    roles: {
      time: { min: 1, max: 1, kind: "instant" },
      value: { min: 1, max: 1, kind: "numeric" },
      series: { min: 1, max: 1, kind: "dimension" },
    },
    requiresAdditivePartition: true,
  },
  {
    id: "category-bar",
    version: 1,
    category: "comparison",
    family: "cartesian",
    allowedSizes: ["fat", "tall", "bigCube"],
    defaultSize: "fat",
    roles: {
      category: { min: 1, max: 1, kind: "dimension" },
      value: { min: 1, max: 8, kind: "numeric" },
      series: { min: 0, max: 1, kind: "dimension" },
    },
    legacy: true,
  },
  {
    id: "ranking",
    version: 1,
    category: "comparison",
    family: "table",
    allowedSizes: ["cube", "fat", "tall", "bigCube"],
    defaultSize: "tall",
    roles: {
      category: { min: 1, max: 1, kind: "dimension" },
      value: { min: 1, max: 1, kind: "numeric" },
    },
    legacy: true,
  },
  {
    id: "slope",
    version: 1,
    category: "comparison",
    family: "cartesian",
    allowedSizes: ["fat", "tall", "bigCube"],
    defaultSize: "bigCube",
    roles: {
      category: { min: 1, max: 1, kind: "dimension" },
      before: { min: 1, max: 1, kind: "numeric" },
      after: { min: 1, max: 1, kind: "numeric" },
    },
  },
  {
    id: "dumbbell",
    version: 1,
    category: "comparison",
    family: "cartesian",
    allowedSizes: ["fat", "tall", "bigCube"],
    defaultSize: "tall",
    roles: {
      category: { min: 1, max: 1, kind: "dimension" },
      before: { min: 1, max: 1, kind: "numeric" },
      after: { min: 1, max: 1, kind: "numeric" },
    },
  },
  {
    id: "lollipop",
    version: 1,
    category: "comparison",
    family: "cartesian",
    allowedSizes: ["cube", "fat", "tall", "bigCube"],
    defaultSize: "tall",
    roles: {
      category: { min: 1, max: 1, kind: "dimension" },
      value: { min: 1, max: 1, kind: "numeric" },
    },
  },
  {
    id: "diverging-bar",
    version: 1,
    category: "comparison",
    family: "cartesian",
    allowedSizes: ["fat", "tall", "bigCube"],
    defaultSize: "fat",
    roles: {
      category: { min: 1, max: 1, kind: "dimension" },
      signedValue: { min: 1, max: 1, kind: "numeric" },
    },
  },
  {
    id: "range-bar",
    version: 1,
    category: "comparison",
    family: "cartesian",
    allowedSizes: ["fat", "tall", "bigCube"],
    defaultSize: "fat",
    roles: {
      category: { min: 1, max: 1, kind: "dimension" },
      lower: { min: 1, max: 1, kind: "numeric" },
      upper: { min: 1, max: 1, kind: "numeric" },
    },
  },
  {
    id: "waterfall",
    version: 1,
    category: "comparison",
    family: "cartesian",
    allowedSizes: ["fat", "bigCube"],
    defaultSize: "bigCube",
    roles: {
      order: { min: 1, max: 1, kind: "any" },
      delta: { min: 1, max: 1, kind: "numeric" },
      base: { min: 0, max: 1, kind: "numeric" },
      total: { min: 0, max: 1, kind: "numeric" },
    },
  },
  {
    id: "pareto",
    version: 1,
    category: "comparison",
    family: "cartesian",
    allowedSizes: ["fat", "bigCube"],
    defaultSize: "bigCube",
    roles: {
      category: { min: 1, max: 1, kind: "dimension" },
      weight: { min: 1, max: 1, kind: "numeric" },
    },
    requiresAdditivePartition: true,
  },
  {
    id: "radar",
    version: 1,
    category: "comparison",
    family: "radial",
    allowedSizes: ["cube", "bigCube"],
    defaultSize: "cube",
    roles: {
      dimension: { min: 1, max: 1, kind: "dimension" },
      value: { min: 1, max: 1, kind: "numeric" },
      series: { min: 0, max: 1, kind: "dimension" },
    },
    legacy: true,
  },
  {
    id: "pie",
    version: 1,
    category: "composition",
    family: "radial",
    allowedSizes: ["cube", "fat", "bigCube"],
    defaultSize: "cube",
    roles: {
      category: { min: 1, max: 1, kind: "dimension" },
      weight: { min: 1, max: 1, kind: "numeric" },
    },
    requiresAdditivePartition: true,
  },
  {
    id: "donut",
    version: 1,
    category: "composition",
    family: "radial",
    allowedSizes: ["cube", "fat", "tall", "bigCube"],
    defaultSize: "cube",
    roles: {
      category: { min: 1, max: 1, kind: "dimension" },
      weight: { min: 1, max: 1, kind: "numeric" },
    },
    legacy: true,
    requiresAdditivePartition: true,
  },
  {
    id: "ratio-bar",
    version: 1,
    category: "composition",
    family: "cartesian",
    allowedSizes: ["cube", "fat", "tall", "bigCube"],
    defaultSize: "fat",
    roles: {
      category: { min: 1, max: 1, kind: "dimension" },
      weight: { min: 1, max: 1, kind: "numeric" },
    },
    legacy: true,
    requiresAdditivePartition: true,
  },
  {
    id: "waffle",
    version: 1,
    category: "composition",
    family: "matrix",
    allowedSizes: ["cube", "bigCube"],
    defaultSize: "cube",
    roles: {
      category: { min: 1, max: 1, kind: "dimension" },
      weight: { min: 1, max: 1, kind: "numeric" },
    },
    requiresAdditivePartition: true,
  },
  {
    id: "treemap",
    version: 1,
    category: "composition",
    family: "hierarchy",
    allowedSizes: ["cube", "fat", "tall", "bigCube"],
    defaultSize: "bigCube",
    roles: {
      hierarchy: { min: 1, max: 3, kind: "dimension" },
      weight: { min: 1, max: 1, kind: "numeric" },
      color: { min: 0, max: 1, kind: "any" },
    },
    requiresAdditivePartition: true,
  },
  {
    id: "sunburst",
    version: 1,
    category: "composition",
    family: "hierarchy",
    allowedSizes: ["cube", "bigCube"],
    defaultSize: "bigCube",
    roles: {
      hierarchy: { min: 1, max: 3, kind: "dimension" },
      weight: { min: 1, max: 1, kind: "numeric" },
    },
    requiresAdditivePartition: true,
  },
  {
    id: "icicle",
    version: 1,
    category: "composition",
    family: "hierarchy",
    allowedSizes: ["fat", "bigCube"],
    defaultSize: "bigCube",
    roles: {
      hierarchy: { min: 1, max: 3, kind: "dimension" },
      weight: { min: 1, max: 1, kind: "numeric" },
    },
    requiresAdditivePartition: true,
  },
  {
    id: "mosaic",
    version: 1,
    category: "composition",
    family: "hierarchy",
    allowedSizes: ["fat", "bigCube"],
    defaultSize: "bigCube",
    roles: {
      categoryX: { min: 1, max: 1, kind: "dimension" },
      categoryY: { min: 1, max: 1, kind: "dimension" },
      weight: { min: 1, max: 1, kind: "numeric" },
    },
    requiresAdditivePartition: true,
  },
  {
    id: "histogram",
    version: 1,
    category: "distribution",
    family: "cartesian",
    allowedSizes: ["fat", "bigCube"],
    defaultSize: "bigCube",
    roles: {
      bin: { min: 1, max: 1, kind: "interval" },
      frequency: { min: 1, max: 1, kind: "numeric" },
      series: { min: 0, max: 1, kind: "dimension" },
    },
    statistical: true,
  },
  {
    id: "box-plot",
    version: 1,
    category: "distribution",
    family: "cartesian",
    allowedSizes: ["fat", "bigCube"],
    defaultSize: "bigCube",
    roles: {
      group: { min: 0, max: 1, kind: "dimension" },
      q1: { min: 1, max: 1, kind: "numeric" },
      median: { min: 1, max: 1, kind: "numeric" },
      q3: { min: 1, max: 1, kind: "numeric" },
      lower: { min: 1, max: 1, kind: "numeric" },
      upper: { min: 1, max: 1, kind: "numeric" },
      outliers: { min: 0, max: 1, kind: "numeric" },
    },
    statistical: true,
  },
  {
    id: "violin",
    version: 1,
    category: "distribution",
    family: "cartesian",
    allowedSizes: ["fat", "bigCube"],
    defaultSize: "bigCube",
    roles: {
      group: { min: 0, max: 1, kind: "dimension" },
      value: { min: 1, max: 1, kind: "numeric" },
      density: { min: 1, max: 1, kind: "numeric" },
    },
    statistical: true,
  },
  {
    id: "cdf",
    version: 1,
    category: "distribution",
    family: "cartesian",
    allowedSizes: ["fat", "bigCube"],
    defaultSize: "fat",
    roles: {
      value: { min: 1, max: 1, kind: "numeric" },
      cumulativeRatio: { min: 1, max: 1, kind: "numeric" },
    },
    statistical: true,
  },
  {
    id: "density",
    version: 1,
    category: "distribution",
    family: "cartesian",
    allowedSizes: ["fat", "bigCube"],
    defaultSize: "fat",
    roles: {
      value: { min: 1, max: 1, kind: "numeric" },
      density: { min: 1, max: 1, kind: "numeric" },
      group: { min: 0, max: 1, kind: "dimension" },
    },
    statistical: true,
  },
  {
    id: "histogram-2d",
    version: 1,
    category: "distribution",
    family: "matrix",
    allowedSizes: ["fat", "bigCube"],
    defaultSize: "bigCube",
    roles: {
      binX: { min: 1, max: 1, kind: "interval" },
      binY: { min: 1, max: 1, kind: "interval" },
      frequency: { min: 1, max: 1, kind: "numeric" },
    },
    statistical: true,
  },
  {
    id: "scatter",
    version: 1,
    category: "multivariate",
    family: "cartesian",
    allowedSizes: ["fat", "bigCube"],
    defaultSize: "bigCube",
    roles: {
      x: { min: 1, max: 1, kind: "numeric" },
      y: { min: 1, max: 1, kind: "numeric" },
      color: { min: 0, max: 1, kind: "any" },
      label: { min: 0, max: 1, kind: "dimension" },
    },
  },
  {
    id: "bubble",
    version: 1,
    category: "multivariate",
    family: "cartesian",
    allowedSizes: ["fat", "bigCube"],
    defaultSize: "bigCube",
    roles: {
      x: { min: 1, max: 1, kind: "numeric" },
      y: { min: 1, max: 1, kind: "numeric" },
      size: { min: 1, max: 1, kind: "numeric" },
      color: { min: 0, max: 1, kind: "any" },
      label: { min: 0, max: 1, kind: "dimension" },
    },
  },
  {
    id: "heatmap",
    version: 1,
    category: "multivariate",
    family: "matrix",
    allowedSizes: ["fat", "bigCube"],
    defaultSize: "bigCube",
    roles: {
      x: { min: 1, max: 1, kind: "dimension" },
      y: { min: 1, max: 1, kind: "dimension" },
      value: { min: 1, max: 1, kind: "numeric" },
    },
    legacy: true,
  },
  {
    id: "bubble-matrix",
    version: 1,
    category: "multivariate",
    family: "matrix",
    allowedSizes: ["fat", "bigCube"],
    defaultSize: "bigCube",
    roles: {
      x: { min: 1, max: 1, kind: "dimension" },
      y: { min: 1, max: 1, kind: "dimension" },
      size: { min: 1, max: 1, kind: "numeric" },
      color: { min: 0, max: 1, kind: "any" },
    },
  },
  {
    id: "calendar-heatmap",
    version: 1,
    category: "multivariate",
    family: "calendar",
    allowedSizes: ["fat", "bigCube"],
    defaultSize: "bigCube",
    roles: {
      date: { min: 1, max: 1, kind: "instant" },
      value: { min: 1, max: 1, kind: "numeric" },
    },
  },
  {
    id: "geo-map",
    version: 1,
    category: "multivariate",
    family: "geographic",
    allowedSizes: ["fat", "bigCube"],
    defaultSize: "bigCube",
    roles: {
      location: { min: 1, max: 1, kind: "geo" },
      value: { min: 1, max: 1, kind: "numeric" },
    },
    legacy: true,
  },
  {
    id: "funnel",
    version: 1,
    category: "business",
    family: "funnel",
    allowedSizes: ["fat", "tall", "bigCube"],
    defaultSize: "bigCube",
    roles: {
      step: { min: 1, max: 1, kind: "any" },
      count: { min: 1, max: 1, kind: "numeric" },
      conversion: { min: 1, max: 1, kind: "numeric" },
    },
    legacy: true,
  },
  {
    id: "retention",
    version: 1,
    category: "business",
    family: "cohort",
    allowedSizes: ["bigCube"],
    defaultSize: "bigCube",
    roles: {
      cohort: { min: 1, max: 1, kind: "any" },
      age: { min: 1, max: 1, kind: "any" },
      retention: { min: 1, max: 1, kind: "numeric" },
    },
    legacy: true,
  },
  {
    id: "table",
    version: 1,
    category: "content",
    family: "table",
    allowedSizes: ["fat", "tall", "bigCube"],
    defaultSize: "bigCube",
    roles: {
      dimensions: { min: 0, max: 12, kind: "dimension" },
      measures: { min: 0, max: 12, kind: "numeric" },
    },
    legacy: true,
  },
  {
    id: "pivot-table",
    version: 1,
    category: "content",
    family: "table",
    allowedSizes: ["bigCube"],
    defaultSize: "bigCube",
    roles: {
      rows: { min: 1, max: 3, kind: "dimension" },
      columns: { min: 1, max: 3, kind: "dimension" },
      values: { min: 1, max: 6, kind: "numeric" },
    },
  },
  {
    id: "text",
    version: 1,
    category: "content",
    family: "content",
    allowedSizes: ["cube", "fat", "tall", "bigCube"],
    defaultSize: "fat",
    roles: {},
    legacy: true,
  },
] as const satisfies readonly CanvasPreset[];

export type PresetId = (typeof P3_PRESETS)[number]["id"];
export const P3_PRESET_IDS = P3_PRESETS.map(({ id }) => id);
const presetsById: ReadonlyMap<string, CanvasPreset> = new Map(
  P3_PRESETS.map((preset) => [preset.id, preset]),
);
export function getCanvasPreset(id: string): CanvasPreset | undefined {
  return presetsById.get(id);
}

export const CANVAS_RENDER_LIMITS = {
  layers: 8,
  axes: 2,
  visibleFacets: 4,
} as const;
const explicitId = z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,63}$/);
const numeric = z.number().finite();
const nativeColorTokens = z.enum([
  "chart-1",
  "chart-2",
  "chart-3",
  "chart-4",
  "chart-5",
  "chart-secondary",
  "chart-secondary-1",
  "chart-secondary-2",
  "chart-secondary-3",
  "chart-secondary-4",
  "chart-secondary-5",
  "metric-positive",
  "metric-negative",
  "success-indicator",
  "warning-indicator",
  "danger-indicator",
  "muted-foreground",
  "border",
]);
export const colorReferenceSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("auto") }),
  z.strictObject({
    kind: z.literal("seriesSlot"),
    slot: z.number().int().min(0).max(9),
  }),
  z.strictObject({
    kind: z.literal("semanticRole"),
    role: z.enum([
      "positive",
      "negative",
      "neutral",
      "comparison",
      "missing",
      "other",
      "threshold-good",
      "threshold-warn",
      "threshold-bad",
    ]),
  }),
  z.strictObject({
    kind: z.literal("approvedThemeToken"),
    token: nativeColorTokens,
  }),
]);
export type ColorReference = z.infer<typeof colorReferenceSchema>;

const rangeSchema = z
  .strictObject({ min: numeric, max: numeric })
  .refine((range) => range.min < range.max, { message: "expected min < max" });
const overrideSchema = z.strictObject({
  label: z.string().max(120).optional(),
  format: z
    .enum([
      "auto",
      "compact",
      "full",
      "percent",
      "duration",
      "decimal",
      "integer",
    ])
    .optional(),
  decimals: z.number().int().min(0).max(12).optional(),
  displayUnit: z.string().min(1).max(32).optional(),
  axis: z.enum(["left", "right"]).optional(),
  lineStyle: z.enum(["solid", "dash", "dot"]).optional(),
  polarity: z.enum(["positive-up", "negative-up", "neutral"]).optional(),
  color: colorReferenceSchema.optional(),
});

const overridesSchema = z
  .array(
    z.strictObject({
      ref: columnRefSchema,
      style: overrideSchema,
    }),
  )
  .max(32);

const optionsSchema = z.strictObject({
  trend: z.enum(["area", "sparkline", "off"]).optional(),
  text: z
    .string()
    .max(256 * 1024)
    .optional(),
  legacyPalette: z.boolean().optional(),
  orientation: z.enum(["horizontal", "vertical"]).optional(),
  stack: z.enum(["none", "grouped", "stacked", "percent", "stream"]).optional(),
  labels: z.enum(["auto", "always", "never"]).optional(),
  legend: z.enum(["auto", "show", "hide"]).optional(),
  range: rangeSchema.optional(),
  target: numeric.optional(),
  zeroBaseline: z.boolean().optional(),
  interpolation: z.enum(["linear", "step", "monotone"]).optional(),
  displayLimit: z.number().int().min(1).max(1000).optional(),
  waffleCells: z.number().int().min(10).max(100).optional(),
  threshold: z
    .array(z.strictObject({ value: numeric, color: colorReferenceSchema }))
    .max(8)
    .optional(),
});

export const presetVisualizationSchema = z.strictObject({
  mode: z.literal("preset"),
  presetId: z.enum(P3_PRESET_IDS),
  presetVersion: z.literal(1),
  bindings: z.record(explicitId, z.array(columnRefSchema).max(32)).default({}),
  options: optionsSchema.default({}),
  overrides: overridesSchema.default([]),
});

export const VISUAL_MARKS = [
  "line",
  "area",
  "bar",
  "point",
  "rect",
  "arc",
  "rule",
  "band",
  "tick",
  "text",
  "symbol",
  "path",
] as const;
const scaleSchema = z.strictObject({
  type: z.enum([
    "linear",
    "log",
    "symlog",
    "sqrt",
    "time",
    "band",
    "point",
    "ordinal",
    "threshold",
    "quantize",
    "quantile",
  ]),
  axis: z.enum(["x", "left", "right", "color", "size"]),
  domain: rangeSchema.optional(),
});
const channelsSchema = z.partialRecord(
  z.enum([
    "x",
    "y",
    "x2",
    "y2",
    "angle",
    "radius",
    "color",
    "fill",
    "stroke",
    "size",
    "shape",
    "opacity",
    "strokeWidth",
    "series",
    "detail",
    "order",
    "hierarchy",
    "label",
    "tooltip",
    "facet",
    "row",
    "column",
    "location",
    "lat",
    "lon",
  ]),
  columnRefSchema,
);
const layerSchema = z.strictObject({
  id: explicitId,
  mark: z.enum(VISUAL_MARKS),
  channels: channelsSchema,
  axis: z.enum(["left", "right"]).default("left"),
  color: colorReferenceSchema.optional(),
  reference: z
    .strictObject({ value: numeric, label: z.string().max(120).optional() })
    .optional(),
});
const compositionSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("single") }),
  z.strictObject({
    kind: z.literal("facet"),
    by: columnRefSchema,
    visible: z.number().int().min(1).max(CANVAS_RENDER_LIMITS.visibleFacets),
  }),
]);
const interactionSchema = z.strictObject({
  hover: z.boolean().default(true),
  selection: z.enum(["none", "category", "range"]).default("none"),
  crossFilter: z.boolean().default(false),
});

export const specVisualizationSchema = z.strictObject({
  mode: z.literal("spec"),
  specVersion: z.literal(1),
  coordinate: familySchema,
  layers: z.array(layerSchema).max(CANVAS_RENDER_LIMITS.layers).default([]),
  scales: z.array(scaleSchema).max(5).default([]),
  composition: compositionSchema.default({ kind: "single" }),
  interaction: interactionSchema.default({
    hover: true,
    selection: "none",
    crossFilter: false,
  }),
  overrides: overridesSchema.default([]),
  presetHint: presetVisualizationSchema.shape.presetId.optional(),
  specialized: z
    .discriminatedUnion("kind", [
      z.strictObject({
        kind: z.literal("funnel"),
        datasetId: columnRefSchema.shape.datasetId,
      }),
      z.strictObject({
        kind: z.literal("cohort"),
        datasetId: columnRefSchema.shape.datasetId,
      }),
    ])
    .optional(),
});
export const visualizationV2Schema = z.discriminatedUnion("mode", [
  presetVisualizationSchema,
  specVisualizationSchema,
]);
export type VisualizationV2 = z.infer<typeof visualizationV2Schema>;

export function mapLegacyPreset(
  type: VisualizationType,
  options: Readonly<Record<string, unknown>>,
): PresetId {
  if (type === "time-series") {
    if (options.style === "bar") return "time-bar";
    if (options.style === "area") return "area";
    return "line";
  }
  return type;
}

type Ref = z.infer<typeof columnRefSchema>;
export interface ResolvedVisualField {
  readonly type: string;
  readonly semanticType?: string | null;
  readonly unit?: string | null;
  readonly grain?: string;
  readonly additivity?: string;
  readonly completePartition?: boolean;
  readonly extent?: readonly [number, number];
}
export interface VisualIssue {
  readonly path: readonly (string | number)[];
  readonly code:
    | "ROLE_REQUIRED"
    | "ROLE_FORBIDDEN"
    | "ROLE_CARDINALITY"
    | "FIELD_UNKNOWN"
    | "FIELD_TYPE"
    | "SIZE_NOT_SUPPORTED"
    | "SCALE_DOMAIN"
    | "INCOMPATIBLE_UNIT"
    | "MARK_NOT_SUPPORTED"
    | "INVALID_LAYOUT";
  readonly suggestion: string;
}
export type CompiledVisualization =
  | {
      readonly ok: true;
      readonly runtime: {
        readonly family: RenderFamily;
        readonly visual: VisualizationV2;
        readonly preset?: CanvasPreset;
      };
    }
  | { readonly ok: false; readonly issues: readonly VisualIssue[] };

function roleAccepts(kind: RoleKind, field: ResolvedVisualField): boolean {
  switch (kind) {
    case "any":
      return true;
    case "numeric":
      return ["number", "integer", "decimal"].includes(field.type);
    case "instant":
      return field.type === "instant";
    case "interval":
      return field.type === "interval";
    case "geo":
      return (
        field.semanticType === "geo" ||
        ["country", "region", "city", "location"].includes(
          field.semanticType ?? "",
        )
      );
    case "dimension":
      return field.type !== "interval";
  }
}
const familyMarks: Readonly<
  Record<RenderFamily, readonly (typeof VISUAL_MARKS)[number][]>
> = {
  metric: ["rule", "text", "symbol", "bar"],
  cartesian: [
    "line",
    "area",
    "bar",
    "point",
    "rect",
    "rule",
    "band",
    "tick",
    "text",
    "symbol",
  ],
  radial: ["arc", "rule", "line", "point", "text", "symbol"],
  matrix: ["rect", "point", "text", "symbol"],
  calendar: ["rect", "text"],
  hierarchy: ["rect", "arc", "text"],
  geographic: ["point", "symbol", "text"],
  funnel: [],
  cohort: [],
  table: [],
  content: ["text"],
};

export function compileCanvasVisualization(
  input: VisualizationV2,
  size: CardSize,
  resolve?: (ref: Ref) => ResolvedVisualField | undefined,
): CompiledVisualization {
  const issues: VisualIssue[] = [];
  const issue = (
    path: VisualIssue["path"],
    code: VisualIssue["code"],
    suggestion: string,
  ) => issues.push({ path, code, suggestion });
  if (input.mode === "preset") {
    const preset = presetsById.get(input.presetId)!;
    if (!preset.allowedSizes.includes(size))
      issue(["size"], "SIZE_NOT_SUPPORTED", "Choose an allowed card size.");
    const stacked = ["stacked", "percent", "stream"].includes(
      input.options.stack ?? "none",
    );
    if (
      stacked &&
      ![
        "line",
        "area",
        "time-bar",
        "combo",
        "category-bar",
        "streamgraph",
      ].includes(input.presetId)
    )
      issue(
        ["options", "stack"],
        "INVALID_LAYOUT",
        "This chart does not support stacking.",
      );
    for (const [role, rule] of Object.entries(preset.roles)) {
      const refs = input.bindings[role] ?? [];
      const explicitTarget =
        role === "target" && input.options.target !== undefined;
      if (!explicitTarget && refs.length < rule.min)
        issue(["bindings", role], "ROLE_REQUIRED", "Map a compatible field.");
      if (refs.length > rule.max)
        issue(
          ["bindings", role],
          "ROLE_CARDINALITY",
          "Remove excess field mappings.",
        );
      for (const [index, ref] of refs.entries()) {
        if (!resolve) continue;
        const field = resolve(ref);
        if (!field)
          issue(
            ["bindings", role, index],
            "FIELD_UNKNOWN",
            "Select an available field.",
          );
        else if (!roleAccepts(rule.kind, field))
          issue(
            ["bindings", role, index],
            "FIELD_TYPE",
            "Select a field of the required type.",
          );
        else if (
          (preset.requiresAdditivePartition || stacked) &&
          ["value", "weight"].includes(role) &&
          (field.additivity !== "additive" ||
            field.completePartition !== true ||
            (field.extent?.[0] ?? 0) < 0)
        ) {
          issue(
            ["bindings", role, index],
            "FIELD_TYPE",
            "Use a complete partition of additive, non-negative values.",
          );
        }
      }
    }
    for (const role of Object.keys(input.bindings)) {
      if (!Object.hasOwn(preset.roles, role))
        issue(
          ["bindings", role],
          "ROLE_FORBIDDEN",
          "Remove this unsupported role.",
        );
    }
    if (
      input.presetId === "table" &&
      !input.bindings.dimensions?.length &&
      !input.bindings.measures?.length
    )
      issue(["bindings"], "ROLE_REQUIRED", "Map at least one table field.");
    if (resolve) {
      const pairedRoles = [
        ["lower", "upper"],
        ["before", "after"],
        ["actual", "target"],
        ["q1", "median", "q3", "lower", "upper"],
      ] as const;
      for (const roles of pairedRoles) {
        const filled = roles.flatMap((role) =>
          (input.bindings[role] ?? []).flatMap((ref) => {
            const field = resolve(ref);
            return field ? [{ role, unit: field.unit ?? null }] : [];
          }),
        );
        const first = filled[0];
        if (first && filled.some((entry) => entry.unit !== first.unit))
          issue(
            ["bindings", first.role],
            "INCOMPATIBLE_UNIT",
            "Align paired values to a common compatible unit.",
          );
      }
      const sizeRef = input.bindings.size?.[0];
      if (sizeRef && (resolve(sizeRef)?.extent?.[0] ?? 0) < 0)
        issue(
          ["bindings", "size"],
          "FIELD_TYPE",
          "Bubble size must be non-negative.",
        );
    }
    if (["gauge"].includes(input.presetId) && !input.options.range)
      issue(
        ["options", "range"],
        "ROLE_REQUIRED",
        "Choose an explicit numeric range.",
      );
    return issues.length
      ? { ok: false, issues }
      : { ok: true, runtime: { family: preset.family, preset, visual: input } };
  }

  const specialized =
    input.coordinate === "funnel" || input.coordinate === "cohort";
  if (specialized && input.specialized?.kind !== input.coordinate)
    issue(
      ["specialized"],
      "INVALID_LAYOUT",
      "Bind the matching dedicated result.",
    );
  if (!specialized && input.specialized)
    issue(
      ["specialized"],
      "INVALID_LAYOUT",
      "Do not use a business result in this coordinate.",
    );
  if (
    specialized &&
    (input.layers.length || input.composition.kind !== "single")
  )
    issue(
      ["layers"],
      "INVALID_LAYOUT",
      "Business charts use their dedicated renderer.",
    );
  if (input.composition.kind === "facet" && input.coordinate !== "cartesian")
    issue(
      ["composition"],
      "INVALID_LAYOUT",
      "Facet compatible Cartesian charts only.",
    );

  const activeAxes = new Map<string, string | null>();
  const layerIds = new Set<string>();
  for (const [index, layer] of input.layers.entries()) {
    if (layerIds.has(layer.id))
      issue(
        ["layers", index, "id"],
        "INVALID_LAYOUT",
        "Use a distinct layer identifier.",
      );
    layerIds.add(layer.id);
    if (!familyMarks[input.coordinate].includes(layer.mark))
      issue(
        ["layers", index, "mark"],
        "MARK_NOT_SUPPORTED",
        "Choose a mark compatible with this coordinate.",
      );
    if (layer.reference && !["rule", "band", "text"].includes(layer.mark))
      issue(
        ["layers", index, "reference"],
        "MARK_NOT_SUPPORTED",
        "Use a rule, band, or text mark for references.",
      );
    if (!resolve) continue;
    for (const [channel, ref] of Object.entries(layer.channels)) {
      const field = resolve(ref);
      if (!field)
        issue(
          ["layers", index, "channels", channel],
          "FIELD_UNKNOWN",
          "Select an available field.",
        );
    }
    if (layer.channels.y) {
      const y = resolve(layer.channels.y);
      if (y) {
        const last = activeAxes.get(layer.axis);
        if (last !== undefined && last !== (y.unit ?? null))
          issue(
            ["layers", index, "axis"],
            "INCOMPATIBLE_UNIT",
            "Use compatible units or a separate axis.",
          );
        activeAxes.set(layer.axis, y.unit ?? null);
      }
    }
  }
  const scaleAxes = new Set<string>();
  for (const [index, scale] of input.scales.entries()) {
    if (scaleAxes.has(scale.axis))
      issue(
        ["scales", index],
        "INVALID_LAYOUT",
        "Use at most one scale per axis.",
      );
    scaleAxes.add(scale.axis);
    if (scale.type === "log") {
      const refs = input.layers.map((layer) =>
        scale.axis === "x"
          ? layer.channels.x
          : layer.axis === scale.axis
            ? layer.channels.y
            : scale.axis === "color"
              ? layer.channels.color
              : scale.axis === "size"
                ? layer.channels.size
                : undefined,
      );
      if (
        (scale.domain && scale.domain.min <= 0) ||
        (resolve &&
          refs.some((ref) => !!ref && (resolve(ref)?.extent?.[0] ?? 0) <= 0))
      )
        issue(
          ["scales", index],
          "SCALE_DOMAIN",
          "Log scales require known positive values.",
        );
      if (
        input.layers.some(
          (layer) =>
            layer.mark === "bar" &&
            (scale.axis === layer.axis || scale.axis === "x"),
        )
      )
        issue(
          ["scales", index],
          "SCALE_DOMAIN",
          "Bar scales must allow their zero baseline.",
        );
    }
  }
  return issues.length
    ? { ok: false, issues }
    : { ok: true, runtime: { family: input.coordinate, visual: input } };
}
