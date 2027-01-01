/** How a figure can be drawn. What it is worked out from never changes here:
 * a display only names a chart, its sizes and the fields that are bound. */
import type { CardSize } from "@/lib/custom-dashboards/contract/sizes";
import { getCanvasPreset } from "@/lib/custom-dashboards/contract/visualization-v2";
import type {
  CompiledMetric,
  Metric,
} from "@/lib/custom-dashboards/presets/metrics";
import type { CardRecipe } from "@/lib/custom-dashboards/presets/types";

import type { EventProfile } from "./profile";

export interface Display {
  /** Names it among the displays of one figure. */
  readonly id: string;
  readonly size: CardSize;
  /** Every size that it can be read at, the best one first. */
  readonly sizes: readonly CardSize[];
  readonly recipe: CardRecipe;
}

/** The bars that fit a card of one row, and of two. */
const LOW = 3;
const HIGH = 10;
/** Longer names than this leave no room for bars in one column. */
const SHORT_LABEL = 10;
const LABEL_LENGTH = 80;

/** What the groups of a figure look like, as far as it is known. */
function shapeOf(metric: Metric, profile: EventProfile) {
  const fields = metric.groups.flatMap((group) => {
    const entry = group.kind === "field" ? profile.at(group.path) : undefined;
    const kept = metric.conditions.find(
      ({ path, operator }) => path === entry?.path && operator === "is",
    );
    return entry
      ? {
          // Records without the field are a group of their own.
          rows:
            kept?.values.length ?? entry.kinds + (entry.coverage < 1 ? 1 : 0),
          longest: entry.longest,
        }
      : [];
  });
  return {
    timed: metric.groups.some(({ kind }) => kind === "time"),
    splits: metric.groups.filter(({ kind }) => kind !== "time").length,
    rows: fields.reduce((rows, field) => rows * field.rows, 1),
    longest: Math.max(0, ...fields.map(({ longest }) => longest)),
  };
}

/**
 * The displays of a compiled figure, the best one first. `split` tells that
 * its groups are units, which share no axis; `name` is written at the axis
 * in place of the name of a column.
 */
export function displaysOf(
  card: CompiledMetric,
  metric: Metric,
  profile: EventProfile,
  { split, name }: { readonly split?: string; readonly name: string },
): Display[] {
  const { recipe } = card;
  const { timed, splits, rows, longest } = shapeOf(metric, profile);
  const value = (recipe.bind.value ?? recipe.bind.values ?? [])[0];
  const styles = recipe.styles ?? [];
  const style = styles.find(({ field }) => field === value)?.style;
  const written: CardRecipe =
    value === undefined || style?.label
      ? recipe
      : {
          ...recipe,
          styles: [
            ...styles.filter(({ field }) => field !== value),
            {
              field: value,
              style: { ...style, label: name.slice(0, LABEL_LENGTH) },
            },
          ],
        };
  const display = (
    chart: CardRecipe["chart"],
    sizes: readonly CardSize[],
    change: Partial<CardRecipe> = {},
    id: string = chart,
  ): Display[] => {
    const allowed = getCanvasPreset(chart)?.allowedSizes ?? [];
    const fitting = sizes.filter((size) => allowed.includes(size));
    return fitting.length
      ? [
          {
            id,
            size: fitting[0]!,
            sizes: fitting,
            recipe: { ...written, chart, ...change },
          },
        ]
      : [];
  };
  if (recipe.chart === "metric")
    // A number alone needs no more room, whatever is beside it.
    return display("metric", ["cube", "fat"]);
  if (recipe.chart === "metric-list")
    return display("metric-list", ["fat", "bigCube"]);
  if (recipe.chart === "table")
    return display("table", rows > LOW ? ["tall", "bigCube"] : ["fat", "tall"]);

  if (timed) {
    const sizes: CardSize[] = splits ? ["bigCube", "fat"] : ["fat", "bigCube"];
    const adds =
      metric.operation === "count" ||
      (metric.operation === "sum" &&
        metric.each === undefined &&
        // What came in on top of what went out is the height of nothing.
        !metric.groups.some(
          (group) =>
            group.kind === "field" && group.path === profile.ways?.path,
        ));
    return [
      // Bars beside each other for every group and day are too thin to read.
      ...(adds && splits
        ? display(
            "time-bar",
            sizes,
            { options: { ...recipe.options, stack: "stacked" } },
            "time-bar-stacked",
          )
        : []),
      ...(splits ? [] : display(recipe.chart, sizes)),
      ...(recipe.chart === "line" && !splits ? [] : display("line", sizes)),
      ...(splits || !adds ? [] : display("area", sizes)),
    ];
  }

  const bound = [
    ...(recipe.bind.category ?? []),
    ...(recipe.bind.series ?? []),
  ];
  const table = display(
    "table",
    bound.length > 1 || longest > SHORT_LABEL * 2
      ? ["bigCube", "tall", "fat"]
      : rows > LOW
        ? ["tall", "bigCube", "fat"]
        : ["fat", "tall", "bigCube"],
    {
      bind: { dimensions: bound, measures: recipe.bind.value ?? [] },
      options: split ? { shading: "hide" } : {},
    },
  );
  const bars = display(
    "category-bar",
    splits > 1
      ? ["bigCube"]
      : rows <= LOW
        ? ["fat", "tall", "bigCube"]
        : longest <= SHORT_LABEL
          ? ["tall", "bigCube"]
          : ["bigCube"],
    {
      options: { ...recipe.options, displayLimit: HIGH },
    },
  );
  // Amounts in two currencies are no longer or shorter than each other.
  return split ? table : [...bars, ...table];
}
