/** When a number also shows how it came about, day by day. */
import { daily } from "@/lib/custom-dashboards/presets/metric-groups";
import type {
  Metric,
  MetricOperation,
} from "@/lib/custom-dashboards/presets/metrics";
import type {
  CardRecipe,
  RecipeField,
} from "@/lib/custom-dashboards/presets/types";

import { sameFigure } from "./select";

/** Fewer days than these are no course of anything. */
const LEAST_DAYS = 3;
/** What is counted may be little on a day, which says something by itself. */
const COUNTED: readonly MetricOperation[] = [
  "count",
  "sum",
  "distinct",
  "visitors",
  "sessions",
];
/** The middle of a few records is chance, so a day needs enough of them. */
const MIDDLES: readonly MetricOperation[] = ["avg", "median"];
const ENOUGH = 20;

const overall = (metric: Metric) => sameFigure({ ...metric, groups: [] });

/** The same figure for every day, where that is worth to be drawn behind it:
 * not if another card shows it, nor if there is too little to go by. */
export function historyOf(
  metric: Metric,
  others: readonly Metric[],
  { records, days = 0 }: { readonly records: number; readonly days?: number },
): Metric | null {
  const least = COUNTED.includes(metric.operation)
    ? 1
    : MIDDLES.includes(metric.operation)
      ? ENOUGH
      : Infinity;
  return days >= LEAST_DAYS &&
    records >= days * least &&
    !metric.groups.length &&
    // What a thing came to in the end is no matter of single days.
    !metric.each &&
    !others.some(
      (other) =>
        other.groups.some(({ kind }) => kind === "time") &&
        overall(other) === overall(metric),
    )
    ? daily(metric)
    : null;
}

/** A number with its days behind it, both of them named apart. */
export function withHistory(
  recipe: CardRecipe,
  history: CardRecipe,
): CardRecipe {
  const named = (id: unknown) => `daily-${String(id)}`;
  const last = ({ queries, transforms = [] }: CardRecipe) =>
    String((transforms.at(-1) ?? queries.at(-1))!.id);
  const at = (field: RecipeField, dataset: string): RecipeField =>
    typeof field === "string" ? [dataset, field] : field;
  const own = last(recipe);
  const steps = [
    ...(recipe.transforms ?? []),
    ...(history.transforms ?? []).map((step) => ({
      ...step,
      id: named(step.id),
      inputs: (step.inputs as readonly string[]).map(named),
    })),
  ];
  return {
    ...recipe,
    queries: [
      ...recipe.queries,
      ...history.queries.map((query) => ({ ...query, id: named(query.id) })),
    ],
    ...(steps.length ? { transforms: steps } : {}),
    bind: {
      value: recipe.bind.value!.map((field) => at(field, own)),
      trend: history.bind.value!.map((field) =>
        at(field, named(last(history))),
      ),
    },
    options: { ...recipe.options, trend: "area" },
    styles: recipe.styles?.map((entry) => ({
      ...entry,
      field: at(entry.field, own),
    })),
  };
}
