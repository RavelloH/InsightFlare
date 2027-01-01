/** Figures with a shape of their own, where one number for each group would not
 * say it: how values spread, how far something got, how two values go together.
 * Each reads what its chart draws; nothing is guessed from a mean. */
import { DASHBOARD_LIMITS } from "@/lib/custom-dashboards/contract/config";

import { eventQuery, payload, propertyField } from "./analyses";
import { choicesOf, type GuidedField } from "./guided";
import {
  conditionFilter,
  conditionProblem,
  fieldProblem,
  type Metric,
  type MetricCard,
  type MetricLabels,
  type MetricProblem,
  type ShapedOperation,
} from "./metrics";
import { align, countOf, formula, reduce } from "./recipes";
import type { CardRecipe } from "./types";

/** As many values as the Worker takes in one by one. */
export const MAX_SPREAD = 20_000;
/** Groups that fit side by side, and points that can be told apart. */
const MAX_BOXES = 12;
const MAX_POINTS = 100;
const MAX_STAGES = 12;
const BINS = 12;

export function compileShaped({
  siteId,
  eventKey,
  fields,
  metric,
  labels,
}: {
  readonly siteId: string;
  readonly eventKey: string;
  readonly fields: readonly GuidedField[];
  readonly metric: Metric & { readonly operation: ShapedOperation };
  readonly labels: MetricLabels;
}): MetricCard {
  const { operation, path = "", other = "", each, conditions } = metric;
  const refuse = (problem: MetricProblem): MetricCard => ({
    ok: false,
    problem,
  });
  const at = (wanted: string) => fields.find((field) => field.path === wanted)!;
  const [group, ...more] = metric.groups;
  const split = group?.kind === "field" ? group.path : undefined;
  for (const [wanted, use] of [
    [path, operation === "reach" ? "value" : "number"],
    ...(operation === "pair" ? [[other, "number"] as const] : []),
    ...(split ? [[split, "value"] as const] : []),
    ...(each?.by.startsWith("/") ? [[each.by, "value"] as const] : []),
  ] as const) {
    const code = fieldProblem(fields, wanted, use);
    if (code) return refuse({ code, path: wanted });
  }
  for (const condition of conditions) {
    const problem = conditionProblem(fields, condition, "conditions");
    if (problem) return refuse(problem);
  }
  if (
    more.length ||
    (group && !split) ||
    (operation === "histogram" && group) ||
    ((operation === "reach" || operation === "pair") && !split)
  )
    return refuse({ code: "incomplete", part: "groups" });
  if (operation === "reach" && !each)
    return refuse({ code: "incomplete", part: "each" });
  // One axis holds one unit.
  for (const unit of [metric.unit, metric.otherUnit])
    if (
      unit?.kind === "currency" &&
      unit.path &&
      !conditions.some(
        (entry) =>
          entry.path === unit.path &&
          entry.operator === "is" &&
          entry.values.length === 1,
      ) &&
      (at(unit.path)?.moreValues || choicesOf(at(unit.path)).length !== 1)
    )
      return refuse({ code: "mixedUnits", path: unit.path });
  const kinds = split
    ? (conditions.find(
        (entry) => entry.path === split && entry.operator === "is",
      )?.values.length ??
      at(split).distinct ??
      choicesOf(at(split)).length)
    : 1;
  const limit =
    operation === "quartiles"
      ? MAX_BOXES
      : operation === "pair"
        ? MAX_POINTS
        : MAX_STAGES;
  if (split && kinds > limit)
    return refuse({ code: "tooManyGroups", path: split, count: kinds, limit });
  // A histogram takes each value once with how often it occurs.
  const values =
    operation === "histogram" && !each
      ? (at(path).distinct ?? at(path).events)
      : at(path).events;
  if (
    (operation === "histogram" || operation === "quartiles") &&
    values > MAX_SPREAD
  )
    return refuse({
      code: "tooManySamples",
      path,
      count: values,
      limit: MAX_SPREAD,
    });

  const typed = (wanted: string) =>
    propertyField(wanted, at(wanted).valueType as "string");
  const number = (wanted: string) => propertyField(wanted, "number");
  const object =
    each && (each.by.startsWith("/") ? typed(each.by) : { kind: each.by });
  const read = (
    id: string,
    shape: Parameters<typeof eventQuery>[3],
    present: readonly string[] = [],
  ) => {
    const filterDsl = [
      ...conditions.map((condition) => conditionFilter(fields, condition)),
      ...present.map((wanted) =>
        // One text among the numbers would fail the whole read.
        operation !== "reach" && at(wanted).mixed
          ? `${payload(wanted)} gte -1e15`
          : `${payload(wanted)} notNull`,
      ),
    ].join(" AND ");
    return eventQuery(id, { type: "site", siteId }, [eventKey], {
      ...shape,
      ...(filterDsl ? { context: { filterDsl } } : {}),
    });
  };
  const named = (names: Readonly<Record<string, string | undefined>>) =>
    Object.entries(names).flatMap(([field, label]) =>
      label
        ? {
            field,
            style: { label: label.slice(0, DASHBOARD_LIMITS.titleLength) },
          }
        : [],
    );
  const { axis = {} } = labels;
  const card = (recipe: CardRecipe): MetricCard => ({
    ok: true,
    card: {
      id: "metric",
      title: labels.title.slice(0, DASHBOARD_LIMITS.titleLength),
      size: "bigCube",
      recipe,
    },
  });
  const perObject = object &&
    operation === "histogram" && {
      perObject: {
        by: object,
        operation: each.keep === "latest" ? "last" : each.keep,
        field: number(path),
      },
    };
  switch (operation) {
    case "histogram":
      return card({
        chart: "histogram",
        queries: [
          read(
            "figures",
            {
              statistics: {
                spread: {
                  operation: "histogram",
                  field: number(path),
                  bins: BINS,
                },
              },
              ...perObject,
            },
            at(path).mixed ? [path] : [],
          ),
        ],
        bind: { bin: ["spread_bin"], frequency: ["spread_frequency"] },
        styles: named({
          spread_bin: axis.value,
          spread_frequency: axis.count,
        }),
      });
    case "quartiles":
      return card({
        chart: "box-plot",
        queries: [
          read(
            "figures",
            {
              ...(split ? { dimensions: { group: typed(split) } } : {}),
              statistics: {
                spread: { operation: "box_summary", field: number(path) },
              },
            },
            // A group without a number has nothing to draw.
            [path],
          ),
        ],
        bind: {
          ...(split ? { group: ["group"] } : {}),
          lower: ["spread_lower"],
          q1: ["spread_q1"],
          median: ["spread_median"],
          q3: ["spread_q3"],
          upper: ["spread_upper"],
        },
        // Its lowest value is what names the axis of all five.
        styles: named({ spread_lower: axis.value, group: axis.group }),
      });
    case "pair":
      return card({
        chart: "scatter",
        queries: [
          read(
            "figures",
            {
              dimensions: { category: typed(split!) },
              measures: {
                value: reduce("avg", number(path)),
                other: reduce("avg", number(other)),
                records: countOf("event"),
              },
              top: "records",
            },
            // Both are taken from the same records.
            [path, other],
          ),
        ],
        bind: { x: ["value"], y: ["other"], label: ["category"] },
        options: { displayLimit: MAX_POINTS },
        styles: named({
          value: axis.value,
          other: axis.other,
          records: axis.count,
          category: axis.group,
        }),
      });
    case "reach": {
      const objects = each!.by.startsWith("/")
        ? reduce("count_distinct", object!)
        : countOf(each!.by as "session");
      return card({
        chart: "category-bar",
        queries: [
          read(
            "figures",
            {
              dimensions: { category: typed(split!) },
              measures: { reached: objects },
              order: "category",
            },
            [split!],
          ),
          read("all", { measures: { all: objects } }, [split!]),
        ],
        transforms: [
          align("beside", ["figures", "all"], [], { all: "all" }),
          formula(
            "share",
            "beside",
            "value",
            "if(all != 0, reached / all, null)",
            ["reached", "all"],
          ),
        ],
        bind: { category: ["category"], value: ["value"] },
        options: { orientation: "horizontal", displayLimit: limit },
        styles: [
          {
            field: "value",
            style: { format: "percent", decimals: 1, label: axis.value },
          },
          ...named({ reached: axis.count, category: axis.group }),
        ],
      });
    }
  }
}
