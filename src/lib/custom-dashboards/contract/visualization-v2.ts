import { z } from "zod";

import { resolveCanvasUnit } from "@/lib/analytics/canvas-units";
import { type ColumnRef, columnRefSchema } from "@/lib/analytics/dataset";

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
export const CANVAS_FIELD_STYLES = [
  "axis",
  "lineStyle",
  "color",
  "subtract",
] as const;
export type CanvasFieldStyle = (typeof CANVAS_FIELD_STYLES)[number];
export interface PresetRole {
  readonly min: number;
  readonly max: number;
  readonly kind: RoleKind;
  /** Fields past the minimum are only added by hand, never filled in. */
  readonly manual?: true;
}
/**
 * Chart families: charts that share one data meaning and the controls built
 * on it, shown together in the editor's chart list. Ordered as listed.
 */
export const CANVAS_GROUPS = [
  { id: "metric", category: "metric" },
  { id: "metric-list", category: "metric" },
  { id: "target-indicator", category: "metric" },
  { id: "time-series", category: "trend" },
  { id: "range-band", category: "trend" },
  { id: "bump", category: "trend" },
  { id: "category-comparison", category: "comparison" },
  { id: "paired-comparison", category: "comparison" },
  { id: "range-bar", category: "comparison" },
  { id: "waterfall", category: "comparison" },
  { id: "pareto", category: "comparison" },
  { id: "radar", category: "comparison" },
  { id: "part-to-whole", category: "composition" },
  { id: "hierarchical-composition", category: "composition" },
  { id: "mosaic", category: "composition" },
  { id: "histogram", category: "distribution" },
  { id: "box-plot", category: "distribution" },
  { id: "density", category: "distribution" },
  { id: "cdf", category: "distribution" },
  { id: "histogram-2d", category: "distribution" },
  { id: "xy", category: "multivariate" },
  { id: "matrix", category: "multivariate" },
  { id: "calendar", category: "multivariate" },
  { id: "geographic", category: "multivariate" },
  { id: "funnel", category: "business" },
  { id: "retention", category: "business" },
  { id: "table", category: "content" },
  { id: "pivot-table", category: "content" },
  { id: "text", category: "content" },
] as const satisfies readonly {
  readonly id: string;
  readonly category: PresetCategory;
}[];
export type CanvasGroupId = (typeof CANVAS_GROUPS)[number]["id"];
export const CANVAS_CATEGORIES: readonly PresetCategory[] = [
  ...new Set(CANVAS_GROUPS.map((group) => group.category)),
];

export interface CanvasPreset {
  readonly id: string;
  readonly version: 1;
  readonly category: PresetCategory;
  /** The chart family it belongs to; its category is the family's. */
  readonly group: CanvasGroupId;
  readonly family: RenderFamily;
  readonly allowedSizes: readonly CardSize[];
  readonly defaultSize: CardSize;
  readonly roles: Readonly<Record<string, PresetRole>>;
  /**
   * The options this preset's renderer reads, and for enum options the
   * values it draws. The compiler rejects anything else and the editor only
   * offers these, so an option is never set without effect.
   */
  readonly options: PresetOptionSupport;
  /**
   * Per-field styles beyond name, unit and number format that the renderer
   * draws: which axis a value uses, its line style, its colour.
   */
  readonly fieldStyles?: readonly CanvasFieldStyle[];
  /**
   * A chart that is a fixed form of another one: drawn by that preset's
   * renderer with these options set. Its own declaration still decides its
   * roles, sizes and the options a user may change.
   */
  readonly drawAs?: {
    readonly preset: string;
    readonly options: Partial<CanvasPresetOptions>;
  };
  readonly requiresAdditivePartition?: true;
  readonly statistical?: true;
}

export const P3_PRESETS = [
  {
    id: "metric",
    version: 1,
    category: "metric",
    group: "metric",
    family: "metric",
    allowedSizes: ["cube", "fat", "bigCube"],
    defaultSize: "cube",
    options: { trend: true, threshold: true },
    roles: {
      value: { min: 1, max: 1, kind: "numeric" },
      trend: { min: 0, max: 1, kind: "any" },
      compare: { min: 0, max: 1, kind: "any" },
    },
  },
  {
    id: "metric-list",
    version: 1,
    category: "metric",
    group: "metric-list",
    family: "metric",
    allowedSizes: ["fat", "tall", "bigCube"],
    defaultSize: "fat",
    options: {},
    roles: { values: { min: 1, max: 6, kind: "numeric" } },
  },
  {
    id: "gauge",
    version: 1,
    category: "metric",
    group: "target-indicator",
    family: "radial",
    allowedSizes: ["cube", "bigCube"],
    defaultSize: "cube",
    options: { range: true, target: true, threshold: true },
    roles: {
      value: { min: 1, max: 1, kind: "numeric" },
      target: { min: 0, max: 1, kind: "numeric" },
    },
  },
  {
    id: "bullet",
    version: 1,
    category: "metric",
    group: "target-indicator",
    family: "metric",
    allowedSizes: ["cube", "fat"],
    defaultSize: "fat",
    options: { range: true, target: true, threshold: true },
    roles: {
      actual: { min: 1, max: 1, kind: "numeric" },
      target: { min: 1, max: 1, kind: "numeric" },
    },
  },
  {
    id: "progress",
    version: 1,
    category: "metric",
    group: "target-indicator",
    family: "metric",
    allowedSizes: ["cube", "fat"],
    defaultSize: "cube",
    options: { range: true, target: true, threshold: true },
    roles: {
      actual: { min: 1, max: 1, kind: "numeric" },
      target: { min: 1, max: 1, kind: "numeric" },
    },
  },
  {
    id: "line",
    version: 1,
    category: "trend",
    group: "time-series",
    family: "cartesian",
    allowedSizes: ["fat", "bigCube"],
    defaultSize: "fat",
    fieldStyles: ["axis", "lineStyle", "color"],
    options: {
      labels: true,
      legend: true,
      zeroBaseline: true,
      interpolation: ["linear", "monotone"],
    },
    roles: {
      time: { min: 1, max: 1, kind: "instant" },
      value: { min: 1, max: 8, kind: "numeric" },
      series: { min: 0, max: 1, kind: "dimension" },
    },
  },
  {
    id: "step",
    version: 1,
    category: "trend",
    group: "time-series",
    family: "cartesian",
    allowedSizes: ["fat", "bigCube"],
    defaultSize: "fat",
    drawAs: { preset: "line", options: { interpolation: "step" } },
    fieldStyles: ["axis", "lineStyle", "color"],
    options: { labels: true, legend: true, zeroBaseline: true },
    roles: {
      time: { min: 1, max: 1, kind: "instant" },
      value: { min: 1, max: 8, kind: "numeric" },
      series: { min: 0, max: 1, kind: "dimension" },
    },
  },
  {
    id: "area",
    version: 1,
    category: "trend",
    group: "time-series",
    family: "cartesian",
    allowedSizes: ["fat", "bigCube"],
    defaultSize: "fat",
    fieldStyles: ["axis", "lineStyle", "color"],
    options: {
      stack: ["none", "stacked", "percent"],
      labels: true,
      legend: true,
      zeroBaseline: true,
      interpolation: true,
    },
    roles: {
      time: { min: 1, max: 1, kind: "instant" },
      value: { min: 1, max: 8, kind: "numeric" },
      series: { min: 0, max: 1, kind: "dimension" },
    },
  },
  {
    id: "streamgraph",
    version: 1,
    category: "trend",
    group: "time-series",
    family: "cartesian",
    allowedSizes: ["fat", "bigCube"],
    defaultSize: "bigCube",
    drawAs: { preset: "area", options: { stack: "stream" } },
    fieldStyles: ["axis", "lineStyle", "color"],
    options: { legend: true, interpolation: true },
    roles: {
      time: { min: 1, max: 1, kind: "instant" },
      value: { min: 1, max: 1, kind: "numeric" },
      series: { min: 1, max: 1, kind: "dimension" },
    },
    requiresAdditivePartition: true,
  },
  {
    id: "time-bar",
    version: 1,
    category: "trend",
    group: "time-series",
    family: "cartesian",
    allowedSizes: ["fat", "bigCube"],
    defaultSize: "fat",
    fieldStyles: ["axis", "lineStyle", "color"],
    options: {
      stack: ["none", "grouped", "stacked", "percent"],
      labels: true,
      legend: true,
      zeroBaseline: true,
    },
    roles: {
      time: { min: 1, max: 1, kind: "instant" },
      value: { min: 1, max: 8, kind: "numeric" },
      series: { min: 0, max: 1, kind: "dimension" },
    },
  },
  {
    id: "combo",
    version: 1,
    category: "trend",
    group: "time-series",
    family: "cartesian",
    allowedSizes: ["fat", "bigCube"],
    defaultSize: "bigCube",
    fieldStyles: ["axis", "lineStyle", "color"],
    options: {
      labels: true,
      legend: true,
      zeroBaseline: true,
      interpolation: true,
    },
    roles: {
      time: { min: 1, max: 1, kind: "instant" },
      value: { min: 1, max: 8, kind: "numeric" },
    },
  },
  {
    id: "range-band",
    version: 1,
    category: "trend",
    group: "range-band",
    family: "cartesian",
    allowedSizes: ["fat", "bigCube"],
    defaultSize: "fat",
    fieldStyles: ["axis", "lineStyle", "color"],
    options: { legend: true, zeroBaseline: true, interpolation: true },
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
    group: "bump",
    family: "cartesian",
    allowedSizes: ["fat", "bigCube"],
    defaultSize: "bigCube",
    fieldStyles: ["axis", "lineStyle", "color"],
    options: { legend: true, interpolation: true },
    roles: {
      time: { min: 1, max: 1, kind: "instant" },
      rank: { min: 1, max: 1, kind: "numeric" },
      series: { min: 1, max: 1, kind: "dimension" },
    },
  },
  {
    id: "category-bar",
    version: 1,
    category: "comparison",
    group: "category-comparison",
    family: "cartesian",
    allowedSizes: ["fat", "tall", "bigCube"],
    defaultSize: "fat",
    fieldStyles: ["color"],
    options: {
      orientation: true,
      stack: ["none", "grouped", "stacked", "percent"],
      labels: true,
      legend: true,
      displayLimit: true,
    },
    roles: {
      category: { min: 1, max: 1, kind: "dimension" },
      value: { min: 1, max: 8, kind: "numeric" },
      series: { min: 0, max: 1, kind: "dimension" },
    },
  },
  {
    id: "dumbbell",
    version: 1,
    category: "comparison",
    group: "paired-comparison",
    family: "cartesian",
    allowedSizes: ["fat", "tall", "bigCube"],
    defaultSize: "tall",
    fieldStyles: ["color"],
    options: { displayLimit: true },
    roles: {
      category: { min: 1, max: 1, kind: "dimension" },
      before: { min: 1, max: 1, kind: "numeric" },
      after: { min: 1, max: 1, kind: "numeric" },
    },
  },
  {
    id: "slope",
    version: 1,
    category: "comparison",
    group: "paired-comparison",
    family: "cartesian",
    allowedSizes: ["fat", "tall", "bigCube"],
    defaultSize: "bigCube",
    drawAs: { preset: "dumbbell", options: { pairLayout: "slope" } },
    options: { displayLimit: true },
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
    group: "category-comparison",
    family: "cartesian",
    allowedSizes: ["cube", "fat", "tall", "bigCube"],
    defaultSize: "tall",
    fieldStyles: ["color"],
    options: { displayLimit: true },
    roles: {
      category: { min: 1, max: 1, kind: "dimension" },
      value: { min: 1, max: 1, kind: "numeric" },
    },
  },
  {
    id: "diverging-bar",
    version: 1,
    category: "comparison",
    group: "category-comparison",
    family: "cartesian",
    allowedSizes: ["fat", "tall", "bigCube"],
    defaultSize: "fat",
    options: { displayLimit: true },
    roles: {
      category: { min: 1, max: 1, kind: "dimension" },
      signedValue: { min: 1, max: 1, kind: "numeric" },
    },
  },
  {
    id: "range-bar",
    version: 1,
    category: "comparison",
    group: "range-bar",
    family: "cartesian",
    allowedSizes: ["fat", "tall", "bigCube"],
    defaultSize: "fat",
    fieldStyles: ["color"],
    options: { displayLimit: true },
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
    group: "waterfall",
    family: "cartesian",
    allowedSizes: ["fat", "bigCube"],
    defaultSize: "bigCube",
    fieldStyles: ["subtract"],
    options: { displayLimit: true },
    roles: {
      order: { min: 1, max: 1, kind: "any" },
      delta: { min: 1, max: 8, kind: "numeric", manual: true },
      base: { min: 0, max: 1, kind: "numeric" },
      total: { min: 0, max: 1, kind: "numeric" },
    },
  },
  {
    id: "pareto",
    version: 1,
    category: "comparison",
    group: "pareto",
    family: "cartesian",
    allowedSizes: ["fat", "bigCube"],
    defaultSize: "bigCube",
    options: { displayLimit: true },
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
    group: "radar",
    family: "radial",
    allowedSizes: ["cube", "bigCube"],
    defaultSize: "cube",
    options: {},
    roles: {
      dimension: { min: 1, max: 1, kind: "dimension" },
      value: { min: 1, max: 1, kind: "numeric" },
      series: { min: 0, max: 1, kind: "dimension" },
    },
  },
  {
    id: "pie",
    version: 1,
    category: "composition",
    group: "part-to-whole",
    family: "radial",
    allowedSizes: ["cube", "fat", "bigCube"],
    defaultSize: "cube",
    options: {},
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
    group: "part-to-whole",
    family: "radial",
    allowedSizes: ["cube", "fat", "tall", "bigCube"],
    defaultSize: "cube",
    options: {},
    roles: {
      category: { min: 1, max: 1, kind: "dimension" },
      weight: { min: 1, max: 1, kind: "numeric" },
    },
    requiresAdditivePartition: true,
  },
  {
    id: "ratio-bar",
    version: 1,
    category: "composition",
    group: "part-to-whole",
    family: "cartesian",
    allowedSizes: ["cube", "fat", "tall", "bigCube"],
    defaultSize: "fat",
    options: {},
    roles: {
      category: { min: 1, max: 1, kind: "dimension" },
      weight: { min: 1, max: 1, kind: "numeric" },
    },
    requiresAdditivePartition: true,
  },
  {
    id: "waffle",
    version: 1,
    category: "composition",
    group: "part-to-whole",
    family: "matrix",
    allowedSizes: ["cube", "bigCube"],
    defaultSize: "cube",
    options: { waffleCells: true },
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
    group: "hierarchical-composition",
    family: "hierarchy",
    allowedSizes: ["cube", "fat", "tall", "bigCube"],
    defaultSize: "bigCube",
    options: {},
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
    group: "hierarchical-composition",
    family: "hierarchy",
    allowedSizes: ["cube", "bigCube"],
    defaultSize: "bigCube",
    options: {},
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
    group: "hierarchical-composition",
    family: "hierarchy",
    allowedSizes: ["fat", "bigCube"],
    defaultSize: "bigCube",
    options: {},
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
    group: "mosaic",
    family: "hierarchy",
    allowedSizes: ["fat", "bigCube"],
    defaultSize: "bigCube",
    options: {},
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
    group: "histogram",
    family: "cartesian",
    allowedSizes: ["fat", "bigCube"],
    defaultSize: "bigCube",
    options: {},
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
    group: "box-plot",
    family: "cartesian",
    allowedSizes: ["fat", "bigCube"],
    defaultSize: "bigCube",
    options: { displayLimit: true },
    roles: {
      group: { min: 0, max: 1, kind: "dimension" },
      q1: { min: 1, max: 1, kind: "numeric" },
      median: { min: 1, max: 1, kind: "numeric" },
      q3: { min: 1, max: 1, kind: "numeric" },
      lower: { min: 1, max: 1, kind: "numeric" },
      upper: { min: 1, max: 1, kind: "numeric" },
    },
    statistical: true,
  },
  {
    id: "cdf",
    version: 1,
    category: "distribution",
    group: "cdf",
    family: "cartesian",
    allowedSizes: ["fat", "bigCube"],
    defaultSize: "fat",
    options: {},
    roles: {
      value: { min: 1, max: 1, kind: "numeric" },
      cumulativeRatio: { min: 1, max: 1, kind: "numeric" },
      series: { min: 0, max: 1, kind: "dimension" },
    },
    statistical: true,
  },
  {
    id: "density",
    version: 1,
    category: "distribution",
    group: "density",
    family: "cartesian",
    allowedSizes: ["fat", "bigCube"],
    defaultSize: "fat",
    options: {},
    roles: {
      value: { min: 1, max: 1, kind: "numeric" },
      density: { min: 1, max: 1, kind: "numeric" },
      group: { min: 0, max: 1, kind: "dimension" },
    },
    statistical: true,
  },
  {
    id: "violin",
    version: 1,
    category: "distribution",
    group: "density",
    family: "cartesian",
    allowedSizes: ["fat", "bigCube"],
    defaultSize: "bigCube",
    drawAs: { preset: "density", options: { densityLayout: "violin" } },
    options: {},
    roles: {
      group: { min: 0, max: 1, kind: "dimension" },
      value: { min: 1, max: 1, kind: "numeric" },
      density: { min: 1, max: 1, kind: "numeric" },
    },
    statistical: true,
  },
  {
    id: "histogram-2d",
    version: 1,
    category: "distribution",
    group: "histogram-2d",
    family: "matrix",
    allowedSizes: ["fat", "bigCube"],
    defaultSize: "bigCube",
    options: {},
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
    group: "xy",
    family: "cartesian",
    allowedSizes: ["fat", "bigCube"],
    defaultSize: "bigCube",
    options: { displayLimit: true },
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
    group: "xy",
    family: "cartesian",
    allowedSizes: ["fat", "bigCube"],
    defaultSize: "bigCube",
    options: { displayLimit: true },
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
    group: "matrix",
    family: "matrix",
    allowedSizes: ["fat", "bigCube"],
    defaultSize: "bigCube",
    options: {},
    roles: {
      x: { min: 1, max: 1, kind: "dimension" },
      y: { min: 1, max: 1, kind: "dimension" },
      value: { min: 1, max: 1, kind: "numeric" },
    },
  },
  {
    id: "bubble-matrix",
    version: 1,
    category: "multivariate",
    group: "matrix",
    family: "matrix",
    allowedSizes: ["fat", "bigCube"],
    defaultSize: "bigCube",
    options: {},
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
    group: "calendar",
    family: "calendar",
    allowedSizes: ["fat", "bigCube"],
    defaultSize: "bigCube",
    options: {},
    roles: {
      date: { min: 1, max: 1, kind: "instant" },
      value: { min: 1, max: 1, kind: "numeric" },
    },
  },
  {
    id: "geo-map",
    version: 1,
    category: "multivariate",
    group: "geographic",
    family: "geographic",
    allowedSizes: ["fat", "bigCube"],
    defaultSize: "bigCube",
    options: {},
    roles: {
      location: { min: 1, max: 1, kind: "geo" },
      value: { min: 1, max: 1, kind: "numeric" },
    },
  },
  {
    id: "funnel",
    version: 1,
    category: "business",
    group: "funnel",
    family: "funnel",
    allowedSizes: ["fat", "tall", "bigCube"],
    defaultSize: "bigCube",
    options: {},
    roles: {
      step: { min: 1, max: 1, kind: "any" },
      count: { min: 1, max: 1, kind: "numeric" },
      conversion: { min: 1, max: 1, kind: "numeric" },
    },
  },
  {
    id: "retention",
    version: 1,
    category: "business",
    group: "retention",
    family: "cohort",
    allowedSizes: ["bigCube"],
    defaultSize: "bigCube",
    options: {},
    roles: {
      cohort: { min: 1, max: 1, kind: "any" },
      age: { min: 1, max: 1, kind: "any" },
      retention: { min: 1, max: 1, kind: "numeric" },
    },
  },
  {
    id: "table",
    version: 1,
    category: "content",
    group: "table",
    family: "table",
    allowedSizes: ["cube", "fat", "tall", "bigCube"],
    defaultSize: "bigCube",
    options: { displayLimit: true, shading: true },
    roles: {
      dimensions: { min: 0, max: 12, kind: "dimension" },
      measures: { min: 0, max: 12, kind: "numeric" },
    },
  },
  {
    id: "pivot-table",
    version: 1,
    category: "content",
    group: "pivot-table",
    family: "table",
    allowedSizes: ["bigCube"],
    defaultSize: "bigCube",
    options: {},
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
    group: "text",
    family: "content",
    allowedSizes: ["cube", "fat", "tall", "bigCube"],
    defaultSize: "fat",
    options: { text: true },
    roles: {},
  },
] as const satisfies readonly CanvasPreset[];

export type PresetId = (typeof P3_PRESETS)[number]["id"];
/** Charts whose fields may come from different queries; the rest draw one. */
export const CANVAS_MIXED_DATASET_PRESETS: ReadonlySet<string> = new Set([
  "metric",
  "metric-list",
  "gauge",
  "bullet",
  "progress",
  "line",
  "step",
  "area",
  "streamgraph",
  "time-bar",
  "combo",
  "bump",
  "table",
  "text",
] satisfies PresetId[]);
export const P3_PRESET_IDS = P3_PRESETS.map(({ id }) => id);
const presetsById: ReadonlyMap<string, CanvasPreset> = new Map(
  P3_PRESETS.map((preset) => [preset.id, preset]),
);
export function getCanvasPreset(id: string): CanvasPreset | undefined {
  return presetsById.get(id);
}

/**
 * The chart list as the editor shows it: categories, their families, and
 * each family's charts, all derived from the presets and CANVAS_GROUPS.
 */
export function canvasChartTree() {
  return CANVAS_CATEGORIES.map((category) => ({
    category,
    groups: CANVAS_GROUPS.filter((group) => group.category === category).map(
      (group) => ({
        id: group.id,
        presets: P3_PRESETS.filter((preset) => preset.group === group.id).map(
          (preset) => preset.id,
        ),
      }),
    ),
  }));
}

/**
 * The visualization a renderer draws: a chart that is a fixed form of
 * another (step, streamgraph, violin, slope) becomes that preset with its
 * options. For rendering only; saved cards keep their own chart.
 */
export function canvasRenderVisual(visual: VisualizationV2): VisualizationV2 {
  if (visual.mode !== "preset") return visual;
  const drawAs = presetsById.get(visual.presetId)?.drawAs;
  if (!drawAs) return visual;
  return {
    ...visual,
    presetId: drawAs.preset as PresetId,
    options: { ...visual.options, ...drawAs.options },
  };
}

/**
 * What a renderer draws. Violin and slope are layouts of density and
 * dumbbell (see canvasRenderVisual), drawn by those renderers.
 */
export type CanvasDrawMode = PresetId | "violin" | "slope";
export function canvasDrawMode(
  presetId: PresetId | null,
  visual: VisualizationV2,
): CanvasDrawMode | null {
  const options = visual.mode === "preset" ? visual.options : undefined;
  if (presetId === "density" && options?.densityLayout === "violin")
    return "violin";
  if (presetId === "dumbbell" && options?.pairLayout === "slope")
    return "slope";
  return presetId;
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
/**
 * How a text field's values read: as on the analysis pages for the kind of
 * value it holds (decoded paths, favicons, flags, translated names), or as
 * they are. Unset, the field's source decides.
 */
export const CANVAS_VALUE_DISPLAYS = [
  "plain",
  "mono",
  "path",
  "domain",
  "link",
  "channel",
  "browser",
  "os",
  "device",
  "language",
  "country",
  "continent",
  "region",
  "city",
  "timezone",
] as const;
export type CanvasValueDisplay = (typeof CANVAS_VALUE_DISPLAYS)[number];

const overrideSchema = z.strictObject({
  label: z.string().max(120).optional(),
  valueDisplay: z.enum(CANVAS_VALUE_DISPLAYS).optional(),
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
  /** A waterfall takes this measure away from its running total. */
  subtract: z.boolean().optional(),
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
  orientation: z.enum(["horizontal", "vertical"]).optional(),
  stack: z.enum(["none", "grouped", "stacked", "percent", "stream"]).optional(),
  labels: z.enum(["auto", "always", "never"]).optional(),
  legend: z.enum(["auto", "show", "hide"]).optional(),
  range: rangeSchema.optional(),
  target: numeric.optional(),
  zeroBaseline: z.boolean().optional(),
  interpolation: z.enum(["linear", "step", "monotone"]).optional(),
  densityLayout: z.enum(["curve", "violin"]).optional(),
  pairLayout: z.enum(["dumbbell", "slope"]).optional(),
  displayLimit: z.number().int().min(1).max(1000).optional(),
  /** A table's share shading behind each row; shown unless hidden. */
  shading: z.enum(["show", "hide"]).optional(),
  waffleCells: z.number().int().min(10).max(100).optional(),
  /**
   * Coloured bands, by ascending start. A meter draws them; a metric tile
   * takes the colour of the band its value falls in: the last band whose
   * start is below the value, or the first band at or below its start.
   */
  threshold: z
    .array(z.strictObject({ value: numeric, color: colorReferenceSchema }))
    .max(8)
    .optional(),
});

export type CanvasPresetOptions = z.infer<typeof optionsSchema>;
export type CanvasOptionKey = keyof CanvasPresetOptions;
type EnumOptionValue<K extends CanvasOptionKey> = Extract<
  NonNullable<CanvasPresetOptions[K]>,
  string
>;
export type PresetOptionSupport = {
  readonly [K in CanvasOptionKey]?: true | readonly EnumOptionValue<K>[];
};
export const CANVAS_OPTION_KEYS = Object.keys(
  optionsSchema.shape,
) as CanvasOptionKey[];

/** Options declared by the preset, in declaration order. */
export function presetOptionKeys(preset: CanvasPreset): CanvasOptionKey[] {
  return CANVAS_OPTION_KEYS.filter((key) => preset.options[key] !== undefined);
}

/** Enum values the preset draws for `key`, or null when every value is. */
export function presetOptionValues<K extends CanvasOptionKey>(
  preset: CanvasPreset,
  key: K,
): readonly EnumOptionValue<K>[] | null {
  const support = preset.options[key];
  return Array.isArray(support)
    ? (support as readonly EnumOptionValue<K>[])
    : null;
}

export function presetSupportsOption(
  preset: CanvasPreset,
  key: CanvasOptionKey,
  value: unknown,
): boolean {
  const support = preset.options[key];
  if (support === undefined) return false;
  if (support === true) return true;
  return (support as readonly unknown[]).includes(value);
}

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
  // A ranking is a table sorted by its value, with share shading.
  if (type === "ranking") return "table";
  return type;
}

type Ref = z.infer<typeof columnRefSchema>;
export interface ResolvedVisualField {
  readonly type: string;
  readonly semanticType?: string | null;
  readonly role?: string;
  readonly dimensionIdentity?: string | null;
  readonly timeZone?: string | null;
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
    | "MIXED_DATASETS"
    | "UNGROUPED_DIMENSION"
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

/**
 * Whether a field can fill a role of `kind`. The compiler and the editor's
 * field pickers share this rule, so the editor never hides a field the
 * compiler accepts nor offers one it rejects.
 */
export function canvasRoleAccepts(
  kind: RoleKind,
  field: ResolvedVisualField,
): boolean {
  if (field.type === "unknown") return true;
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
        ["country", "location"].includes(field.semanticType ?? "")
      );
    case "dimension":
      return field.type !== "interval";
  }
}
type CanvasSpec = Extract<VisualizationV2, { mode: "spec" }>;
type SpecLayer = CanvasSpec["layers"][number];
type Channel = keyof SpecLayer["channels"];
type Scale = CanvasSpec["scales"][number];
type ResolveVisualField = (ref: Ref) => ResolvedVisualField | undefined;
type ReportVisualIssue = (
  path: VisualIssue["path"],
  code: VisualIssue["code"],
  suggestion: string,
) => void;

const paints = ["color", "fill", "stroke"] as const;
export const CANVAS_CARTESIAN_CHANNELS = {
  line: ["x", "y"],
  area: ["x", "y"],
  bar: ["x", "y", ...paints, "opacity"],
  point: ["x", "y", ...paints, "opacity", "size", "shape"],
  rect: ["x", "y", "y2", ...paints, "opacity"],
  rule: ["x", "y"],
  band: ["x", "y", "y2"],
  tick: ["x", "y"],
  text: ["x", "y"],
  symbol: ["x", "y", ...paints, "opacity", "size", "shape"],
} as const satisfies Partial<Record<SpecLayer["mark"], readonly Channel[]>>;
export function isCanvasCartesianMark(
  mark: SpecLayer["mark"],
): mark is keyof typeof CANVAS_CARTESIAN_CHANNELS {
  return Object.hasOwn(CANVAS_CARTESIAN_CHANNELS, mark);
}

const categoricalScales: readonly Scale["type"][] = [
  "band",
  "point",
  "ordinal",
];
const numericScales: readonly Scale["type"][] = [
  "linear",
  "log",
  "symlog",
  "sqrt",
];
const encodingScales: readonly Scale["type"][] = [
  ...numericScales,
  "threshold",
  "quantize",
  "quantile",
];

export interface CanvasNativeSpecProjection {
  readonly presetId: PresetId;
  readonly bindings: Readonly<Record<string, readonly Ref[]>>;
  readonly text?: string;
}

function specRefs(...refs: readonly (Ref | undefined)[]): Ref[] {
  return refs.flatMap((ref) => (ref ? [ref] : []));
}

/** One native projection map used both when saving and when rendering. */
export function projectNativeCanvasSpec(
  input: CanvasSpec,
  resolve?: ResolveVisualField,
): CanvasNativeSpecProjection | null {
  if (input.composition.kind !== "single" || input.scales.length) return null;
  const { layers } = input;
  if (input.coordinate === "table") {
    const refs = input.overrides.map(({ ref }) => ref);
    if (
      layers.length ||
      !refs.length ||
      refs.some((ref) => ref.datasetId !== refs[0]?.datasetId) ||
      (resolve && refs.some((ref) => !resolve(ref)))
    )
      return null;
    return {
      presetId: "table",
      bindings: {
        dimensions: refs.filter((ref) => resolve?.(ref)?.role !== "measure"),
        measures: refs.filter((ref) => resolve?.(ref)?.role === "measure"),
      },
    };
  }
  if (input.coordinate === "metric") {
    if (!layers.length || layers.length > 6) return null;
    const refs = layers.flatMap(
      ({ mark, reference, channels, axis, color }) => {
        const fields = specRefs(channels.y, channels.label);
        return mark === "text" &&
          !reference &&
          axis === "left" &&
          !color &&
          fields.length === 1 &&
          Object.keys(channels).length === 1
          ? fields
          : [];
      },
    );
    if (refs.length !== layers.length) return null;
    return refs.length === 1
      ? { presetId: "metric", bindings: { value: refs } }
      : { presetId: "metric-list", bindings: { values: refs } };
  }
  if (layers.length !== 1) return null;
  const { channels: c, mark, reference, axis, color } = layers[0]!;
  if (axis !== "left" || color) return null;
  const only = (...keys: readonly Channel[]) =>
    Object.keys(c).every((key) => keys.some((allowed) => allowed === key));
  const paint = c.color ?? c.fill ?? c.stroke;
  if (input.coordinate === "content")
    return mark === "text" && reference?.label !== undefined && only()
      ? { presetId: "text", bindings: {}, text: reference.label }
      : null;
  if (reference || specRefs(c.color, c.fill, c.stroke).length > 1) return null;
  if (input.coordinate === "radial") {
    if (mark === "arc" && paint && c.angle && only("angle", ...paints)) {
      const angle = resolve?.(c.angle);
      if (angle && angle.role !== undefined && angle.role !== "measure")
        return null;
      return {
        presetId: "pie",
        bindings: { category: [paint], weight: [c.angle] },
      };
    }
    if (
      mark === "line" &&
      c.angle &&
      c.radius &&
      only("angle", "radius", "series")
    )
      return {
        presetId: "radar",
        bindings: {
          dimension: [c.angle],
          value: [c.radius],
          series: specRefs(c.series),
        },
      };
  }
  if (input.coordinate === "matrix") {
    const x = c.x ?? c.column,
      y = c.y ?? c.row;
    if (!x || !y || (c.x && c.column) || (c.y && c.row)) return null;
    if (
      mark === "point" &&
      c.size &&
      only("x", "y", "row", "column", "color", "fill", "size")
    )
      return {
        presetId: "bubble-matrix",
        bindings: {
          x: [x],
          y: [y],
          size: [c.size],
          color: specRefs(paint),
        },
      };
    if (
      mark === "rect" &&
      paint &&
      only("x", "y", "row", "column", "color", "fill")
    )
      return resolve?.(x)?.type === "interval" &&
        resolve(y)?.type === "interval"
        ? {
            presetId: "histogram-2d",
            bindings: { binX: [x], binY: [y], frequency: [paint] },
          }
        : { presetId: "heatmap", bindings: { x: [x], y: [y], value: [paint] } };
  }
  if (
    input.coordinate === "calendar" &&
    mark === "rect" &&
    c.x &&
    paint &&
    only("x", "color", "fill")
  )
    return {
      presetId: "calendar-heatmap",
      bindings: { date: [c.x], value: [paint] },
    };
  if (input.coordinate === "hierarchy" && c.hierarchy && c.size) {
    if (mark === "rect" && only("hierarchy", "size", "color", "fill"))
      return {
        presetId: "treemap",
        bindings: {
          hierarchy: [c.hierarchy],
          weight: [c.size],
          ...(paint ? { color: [paint] } : {}),
        },
      };
    if (mark === "arc" && only("hierarchy", "size"))
      return {
        presetId: "sunburst",
        bindings: {
          hierarchy: [c.hierarchy],
          weight: [c.size],
        },
      };
  }
  if (
    input.coordinate === "geographic" &&
    mark === "point" &&
    c.location &&
    c.size &&
    only("location", "size")
  )
    return {
      presetId: "geo-map",
      bindings: { location: [c.location], value: [c.size] },
    };
  return null;
}

function checkCartesianSpec(
  input: CanvasSpec,
  resolve: ResolveVisualField | undefined,
  issue: ReportVisualIssue,
): void {
  if (!input.layers.length)
    issue(["layers"], "ROLE_REQUIRED", "Add a layer with both X and Y fields.");
  const dataLayers = input.layers.filter((layer) => !layer.reference);
  if (input.layers.length && !dataLayers.length)
    issue(
      ["layers"],
      "ROLE_REQUIRED",
      "Add a data layer to anchor these references.",
    );
  const facet =
    input.composition.kind === "facet" ? input.composition.by : undefined;
  if (facet && resolve) {
    const field = resolve(facet);
    if (!field)
      issue(
        ["composition", "by"],
        "FIELD_UNKNOWN",
        "Select an available field.",
      );
    else if (!canvasRoleAccepts("dimension", field))
      issue(
        ["composition", "by"],
        "FIELD_TYPE",
        "Choose a grouping dimension.",
      );
  }

  const axes = new Map<string, string | null>();
  let horizontal: string | undefined;
  const xScale = input.scales.find((scale) => scale.axis === "x");
  const numeric = (field: ResolvedVisualField) =>
    canvasRoleAccepts("numeric", field);
  for (const [index, layer] of input.layers.entries()) {
    const path = ["layers", index] as const;
    const c = layer.channels;
    if (layer.reference) {
      if (layer.mark !== "rule" && layer.mark !== "text")
        issue(
          [...path, "reference"],
          "MARK_NOT_SUPPORTED",
          "Only rule and text can use a scalar reference; bands require Y and Y2.",
        );
      else {
        for (const channel of Object.keys(c))
          issue(
            [...path, "channels", channel],
            "ROLE_FORBIDDEN",
            "Use a scalar reference or map data fields, not both.",
          );
        if (!dataLayers.some(({ axis }) => axis === layer.axis))
          issue(
            [...path, "axis"],
            "INVALID_LAYOUT",
            "Anchor this reference to an active data axis.",
          );
      }
      continue;
    }

    const allowed: readonly Channel[] | undefined = Object.hasOwn(
      CANVAS_CARTESIAN_CHANNELS,
      layer.mark,
    )
      ? CANVAS_CARTESIAN_CHANNELS[
          layer.mark as keyof typeof CANVAS_CARTESIAN_CHANNELS
        ]
      : undefined;
    if (!allowed) {
      issue(
        [...path, "mark"],
        "MARK_NOT_SUPPORTED",
        "Choose a supported Cartesian mark.",
      );
      continue;
    }
    for (const channel of [
      "x",
      "y",
      ...(layer.mark === "band" || layer.mark === "rect"
        ? (["y2"] as const)
        : []),
    ] as const)
      if (!c[channel])
        issue(
          [...path, "channels", channel],
          "ROLE_REQUIRED",
          "Map a field for this mark.",
        );
    for (const channel of Object.keys(c))
      if (
        !(allowed as readonly string[]).includes(channel) &&
        channel !== "label" &&
        channel !== "tooltip"
      )
        issue(
          [...path, "channels", channel],
          "ROLE_FORBIDDEN",
          "Remove this channel or select a mark that displays it.",
        );
    if (specRefs(c.color, c.fill, c.stroke).length > 1)
      issue(
        [...path, "channels"],
        "ROLE_CARDINALITY",
        "Use a single color, fill, or stroke channel.",
      );

    const dataSet = c.x?.datasetId ?? c.y?.datasetId;
    if (dataSet && facet && facet.datasetId !== dataSet)
      issue(
        ["composition", "by"],
        "INVALID_LAYOUT",
        "Facet on a field from every layer’s dataset.",
      );
    for (const [channel, ref] of Object.entries(c)) {
      const field = resolve?.(ref);
      if (dataSet && ref.datasetId !== dataSet)
        issue(
          [...path, "channels", channel],
          "INVALID_LAYOUT",
          "Use fields from the same dataset within each layer.",
        );
      if (resolve && !field)
        issue(
          [...path, "channels", channel],
          "FIELD_UNKNOWN",
          "Select an available field.",
        );
      else if (
        field &&
        ["y", "y2", "size", "opacity"].includes(channel) &&
        !numeric(field)
      )
        issue(
          [...path, "channels", channel],
          "FIELD_TYPE",
          "Select a numeric field.",
        );
      else if (
        field &&
        channel === "shape" &&
        field.type !== "string" &&
        field.type !== "unknown"
      )
        issue(
          [...path, "channels", channel],
          "FIELD_TYPE",
          "Select a textual symbol field.",
        );
      if (channel === "size" && (field?.extent?.[0] ?? 0) < 0)
        issue(
          [...path, "channels", "size"],
          "FIELD_TYPE",
          "Use non-negative sizes.",
        );
    }
    const x = c.x && resolve?.(c.x);
    const y = c.y && resolve?.(c.y);
    const y2 = c.y2 && resolve?.(c.y2);
    if (x && x.type !== "unknown" && c.x) {
      if (xScale?.type === "time" && x.type !== "instant")
        issue(
          [...path, "channels", "x"],
          "FIELD_TYPE",
          "A time scale requires an instant field.",
        );
      else if (
        x.type === "interval" ||
        (xScale &&
          !categoricalScales.includes(xScale.type) &&
          xScale.type !== "time" &&
          !numeric(x)) ||
        (x.type === "instant" &&
          xScale &&
          categoricalScales.includes(xScale.type))
      )
        issue(
          [...path, "channels", "x"],
          "FIELD_TYPE",
          "Choose a compatible X field and scale.",
        );
      const identity = JSON.stringify([
        x.type,
        x.dimensionIdentity ?? c.x.fieldId,
        x.unit ?? null,
        x.grain ?? null,
        x.timeZone ?? null,
      ]);
      if (horizontal !== undefined && horizontal !== identity)
        issue(
          [...path, "channels", "x"],
          "INVALID_LAYOUT",
          "Align X fields to the same dimension, unit, grain and time zone.",
        );
      horizontal = identity;
    }
    if (
      y2 &&
      y &&
      y2.unit !== undefined &&
      y.unit !== undefined &&
      y2.unit !== y.unit
    )
      issue(
        [...path, "channels", "y2"],
        "INCOMPATIBLE_UNIT",
        "Use the same unit for both ends of an interval.",
      );
    if (y && y.unit !== undefined) {
      if (axes.has(layer.axis) && axes.get(layer.axis) !== (y.unit ?? null))
        issue(
          [...path, "axis"],
          "INCOMPATIBLE_UNIT",
          "Use compatible units or a separate axis.",
        );
      axes.set(layer.axis, y.unit ?? null);
    }
  }

  const scaleAxes = new Set<string>();
  for (const [index, scale] of input.scales.entries()) {
    const path = ["scales", index] as const;
    if (scaleAxes.has(scale.axis))
      issue(path, "INVALID_LAYOUT", "Use at most one scale per axis.");
    scaleAxes.add(scale.axis);
    const allowed =
      scale.axis === "x"
        ? [...numericScales, "time", ...categoricalScales]
        : scale.axis === "color"
          ? [...encodingScales, ...categoricalScales]
          : scale.axis === "size"
            ? encodingScales
            : numericScales;
    if (!(allowed as readonly string[]).includes(scale.type))
      issue(
        [...path, "type"],
        "MARK_NOT_SUPPORTED",
        "Use a supported scale on this axis.",
      );
    const refs = dataLayers.flatMap(({ channels: c, axis }) =>
      scale.axis === "x"
        ? specRefs(c.x)
        : scale.axis === "color"
          ? specRefs(c.color, c.fill, c.stroke)
          : scale.axis === "size"
            ? specRefs(c.size)
            : scale.axis === axis
              ? specRefs(c.y, c.y2)
              : [],
    );
    if (!refs.length)
      issue(
        [...path, "axis"],
        "INVALID_LAYOUT",
        "Map at least one field to this axis.",
      );
    if (
      (scale.domain &&
        (categoricalScales.includes(scale.type) ||
          scale.type === "quantile")) ||
      (!scale.domain && scale.type === "threshold")
    )
      issue(
        [...path, "domain"],
        "SCALE_DOMAIN",
        "Choose a domain compatible with this scale.",
      );
    const excludesZero =
      !!scale.domain && (scale.domain.min > 0 || scale.domain.max < 0);
    if (
      dataLayers.some(
        ({ mark, axis }) =>
          mark === "bar" &&
          (axis === scale.axis || (scale.axis === "x" && scale.type === "log")),
      ) &&
      (scale.type === "log" || excludesZero)
    )
      issue(
        [...path, "domain"],
        "SCALE_DOMAIN",
        "Bar scales must allow their zero baseline.",
      );
    if (
      scale.type === "log" &&
      ((scale.domain && scale.domain.min <= 0) ||
        refs.some((ref) => {
          const extent = resolve?.(ref)?.extent;
          return extent !== undefined && extent[0] <= 0;
        }))
    )
      issue(
        [...path, "domain"],
        "SCALE_DOMAIN",
        "Log scales require positive values when observed.",
      );
    if (
      scale.axis === "color" &&
      !categoricalScales.includes(scale.type) &&
      refs.some((ref) => {
        const field = resolve?.(ref);
        return field !== undefined && !numeric(field);
      })
    )
      issue(
        [...path, "type"],
        "FIELD_TYPE",
        "Use a categorical scale for non-numeric fields.",
      );
  }
}

export function compileCanvasVisualization(
  input: VisualizationV2,
  size: CardSize,
  resolve?: ResolveVisualField,
  resolveDatasetKind?: (datasetId: string) => string | undefined,
): CompiledVisualization {
  const issues: VisualIssue[] = [];
  const issue = (
    path: VisualIssue["path"],
    code: VisualIssue["code"],
    suggestion: string,
  ) => issues.push({ path, code, suggestion });
  const drawnStyles: readonly CanvasFieldStyle[] =
    input.mode === "preset"
      ? (presetsById.get(input.presetId)?.fieldStyles ?? [])
      : ["axis", "lineStyle", "color"];
  for (const [index, { style }] of input.overrides.entries())
    for (const key of CANVAS_FIELD_STYLES)
      if (style[key] !== undefined && !drawnStyles.includes(key))
        issue(
          ["overrides", index, "style", key],
          "INVALID_LAYOUT",
          "This chart does not draw this field style.",
        );
  for (const [index, { ref, style }] of input.overrides.entries()) {
    const field = style.valueDisplay ? resolve?.(ref) : undefined;
    if (field && field.type !== "string" && field.type !== "unknown")
      issue(
        ["overrides", index, "style", "valueDisplay"],
        "FIELD_TYPE",
        "Value display applies to text fields.",
      );
  }
  for (const [index, { ref, style }] of input.overrides.entries()) {
    if (!style.displayUnit) continue;
    const field = resolve?.(ref);
    const to = resolveCanvasUnit(style.displayUnit);
    if (
      !to ||
      (resolve &&
        field?.type !== "unknown" &&
        (!field ||
          resolveCanvasUnit(field.unit ?? null)?.dimension !== to.dimension))
    )
      issue(
        ["overrides", index, "style", "displayUnit"],
        "INCOMPATIBLE_UNIT",
        "Use a display unit of the same dimension.",
      );
  }
  if (input.mode === "preset") {
    const preset = presetsById.get(input.presetId)!;
    if (!preset.allowedSizes.includes(size))
      issue(["size"], "SIZE_NOT_SUPPORTED", "Choose an allowed card size.");
    const stacked = ["stacked", "percent", "stream"].includes(
      input.options.stack ?? preset.drawAs?.options.stack ?? "none",
    );
    for (const key of CANVAS_OPTION_KEYS) {
      const value = input.options[key];
      if (value === undefined || presetSupportsOption(preset, key, value))
        continue;
      issue(
        ["options", key],
        "INVALID_LAYOUT",
        preset.options[key] === undefined
          ? "This chart does not use this option."
          : "This chart does not draw this value.",
      );
    }
    // Renderers stack one value split by a series; anything else draws as
    // unsupported, so it must not compile.
    if (
      stacked &&
      (!input.bindings.series?.length ||
        (input.bindings.value?.length ?? 0) > 1)
    )
      issue(
        ["options", "stack"],
        "INVALID_LAYOUT",
        "Stack one value split by a series field.",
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
        else if (!canvasRoleAccepts(rule.kind, field))
          issue(
            ["bindings", role, index],
            "FIELD_TYPE",
            "Select a field of the required type.",
          );
        else if (
          (preset.requiresAdditivePartition || stacked) &&
          ["value", "weight"].includes(role) &&
          field.completePartition !== undefined &&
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
    if (!CANVAS_MIXED_DATASET_PRESETS.has(input.presetId)) {
      const bound = Object.entries(input.bindings).flatMap(([role, refs]) =>
        refs.map((ref) => ({ role, ref })),
      );
      const { category, series } = input.bindings;
      const anchor = (category?.[0] ?? bound[0]?.ref)?.datasetId;
      // Category bars also set measures of other queries side by side, by
      // the category field each query has.
      const sharesCategory = (role: string, ref: ColumnRef) =>
        input.presetId === "category-bar" &&
        role === "value" &&
        [category?.[0], series?.[0]].every(
          (named) =>
            !named ||
            !resolve ||
            resolve({ datasetId: ref.datasetId, fieldId: named.fieldId }),
        );
      const other = bound.find(
        ({ role, ref }) =>
          ref.datasetId !== anchor && !sharesCategory(role, ref),
      );
      if (other)
        issue(
          ["bindings", other.role],
          "MIXED_DATASETS",
          "Align the datasets into one before drawing them.",
        );
    }
    // A given start or end belongs to one change, not to a group of them.
    if (
      input.presetId === "waterfall" &&
      (input.bindings.delta?.length ?? 0) > 1
    )
      for (const role of ["base", "total"])
        if (input.bindings[role]?.length)
          issue(
            ["bindings", role],
            "ROLE_FORBIDDEN",
            "Use a start or total field with a single change only.",
          );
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
        ["value", "target"],
        ["delta", "base", "total"],
        ["q1", "median", "q3", "lower", "upper"],
      ] as const;
      for (const roles of pairedRoles) {
        // A value is only paired with a target; alone it may carry any units.
        if (roles[0] === "value" && !input.bindings.target?.length) continue;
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
      // Trend values share at most two axes, one unit each; the renderer
      // cannot place a third.
      if (
        ["line", "step", "area", "time-bar", "combo"].includes(input.presetId)
      ) {
        const axisUnits = new Map<string, string | null>();
        for (const ref of input.bindings.value ?? []) {
          const field = resolve(ref);
          if (!field) continue;
          const unit = field.unit ?? null;
          const axis =
            input.overrides.find(
              (item) =>
                item.ref.datasetId === ref.datasetId &&
                item.ref.fieldId === ref.fieldId,
            )?.style.axis ??
            (axisUnits.has("left") && axisUnits.get("left") !== unit
              ? "right"
              : "left");
          if (axisUnits.has(axis) && axisUnits.get(axis) !== unit) {
            issue(
              ["bindings", "value"],
              "INCOMPATIBLE_UNIT",
              "Use at most two units, one for each axis.",
            );
            break;
          }
          axisUnits.set(axis, unit);
        }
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
  if (specialized && input.specialized) {
    const kind = resolveDatasetKind?.(input.specialized.datasetId);
    if (kind !== undefined && kind !== input.coordinate)
      issue(
        ["specialized", "datasetId"],
        "FIELD_TYPE",
        "Bind the matching dedicated result dataset.",
      );
  }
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

  const ids = new Set<string>();
  for (const [index, layer] of input.layers.entries()) {
    if (ids.has(layer.id))
      issue(
        ["layers", index, "id"],
        "INVALID_LAYOUT",
        "Use a distinct layer identifier.",
      );
    ids.add(layer.id);
  }
  if (input.coordinate === "cartesian") {
    checkCartesianSpec(input, resolve, issue);
  } else if (specialized) {
    if (input.scales.length)
      issue(
        ["scales"],
        "MARK_NOT_SUPPORTED",
        "Use the dedicated business-chart scales.",
      );
    if (
      !presetsById
        .get(input.coordinate === "cohort" ? "retention" : "funnel")!
        .allowedSizes.includes(size)
    )
      issue(["size"], "SIZE_NOT_SUPPORTED", "Choose an allowed card size.");
  } else {
    const native = projectNativeCanvasSpec(input, resolve);
    if (!native) {
      issue(
        ["layers"],
        "MARK_NOT_SUPPORTED",
        "Map channels for a supported built-in mark or use a preset.",
      );
    } else {
      const rendered = compileCanvasVisualization(
        {
          mode: "preset",
          presetVersion: 1,
          presetId: native.presetId,
          options: {},
          overrides: [],
          bindings: Object.fromEntries(
            Object.entries(native.bindings).map(([id, refs]) => [
              id,
              [...refs],
            ]),
          ),
        },
        size,
        resolve,
      );
      if (!rendered.ok) issues.push(...rendered.issues);
    }
  }
  return issues.length
    ? { ok: false, issues }
    : { ok: true, runtime: { family: input.coordinate, visual: input } };
}
