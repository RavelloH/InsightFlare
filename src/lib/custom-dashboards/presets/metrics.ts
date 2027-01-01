/** Cards for one figure that its reader wrote out: what is worked out, from
 * which field, over which records, by what, and in which unit. */
import { UNIT_DIMENSION } from "@/lib/analytics/dataset";
import { DASHBOARD_LIMITS } from "@/lib/custom-dashboards/contract/config";
import type { CardSize } from "@/lib/custom-dashboards/contract/sizes";

import {
  type AnalysisCard,
  eventQuery,
  payload,
  propertyField,
  validPropertyPath,
} from "./analyses";
import {
  choicesOf,
  decimalsOf,
  type GuidedField,
  matching,
  minorUnits,
  namesCurrency,
  rescale,
  unitHints,
} from "./guided";
import {
  align,
  countOf,
  eventTime,
  formula,
  percentile,
  type RecipeStep,
  reduce,
} from "./recipes";
import { compileShaped } from "./shaped-metrics";
import type { CardRecipe } from "./types";

export const METRIC_OPERATIONS = [
  "count",
  "visitors",
  "sessions",
  "distinct",
  "sum",
  "avg",
  "median",
  "p90",
  "p95",
  "p99",
  "max",
  "min",
  "latest",
  "share",
  "ratio",
  "difference",
] as const;
/** Figures that no single number for each group could say. They come from a
 * plan only and are not written out part by part. */
export const SHAPED_OPERATIONS = [
  "histogram",
  "quartiles",
  "reach",
  "pair",
] as const;
export type ShapedOperation = (typeof SHAPED_OPERATIONS)[number];
export type MetricOperation =
  (typeof METRIC_OPERATIONS)[number] | ShapedOperation;
export const isShaped = (
  metric: Metric,
): metric is Metric & { readonly operation: ShapedOperation } =>
  (SHAPED_OPERATIONS as readonly string[]).includes(metric.operation);

const QUANTILES: Partial<Record<MetricOperation, number>> = {
  p90: 0.9,
  p95: 0.95,
  p99: 0.99,
};
/** Worked out from every value, so the values are read one by one. */
const SAMPLED: readonly MetricOperation[] = ["median", "p90", "p95", "p99"];
/** Reads numbers, and only those. */
const NUMERIC: readonly MetricOperation[] = [
  "sum",
  "avg",
  ...SAMPLED,
  "max",
  "min",
  "latest",
];
export const needsNumber = (operation: MetricOperation) =>
  NUMERIC.includes(operation);
export const needsField = (operation: MetricOperation) =>
  operation === "distinct" || needsNumber(operation);

export const CONDITION_OPERATORS = [
  "is",
  "isNot",
  "gt",
  "gte",
  "lt",
  "lte",
  "present",
  "absent",
] as const;
export type ConditionOperator = (typeof CONDITION_OPERATORS)[number];

export interface MetricCondition {
  readonly path: string;
  readonly operator: ConditionOperator;
  /** One for a comparison, any number for "is" and "isNot". */
  readonly values: readonly string[];
}

export type MetricGroup =
  | {
      readonly kind: "field";
      readonly path: string;
      /** Its values follow on each other, and are kept in their order. */
      readonly ordered?: true;
    }
  | { readonly kind: "time"; readonly interval: "day" | "week" | "month" }
  | { readonly kind: "page" }
  | { readonly kind: "source" };

export type MetricUnit =
  | { readonly kind: "none" }
  /** Recorded as 0 to 100, or as 0 to 1. */
  | { readonly kind: "percent"; readonly recorded: "percent" | "ratio" }
  | { readonly kind: "duration"; readonly recorded: "ms" | "s" | "min" }
  | {
      readonly kind: "bytes";
      readonly shown: "B" | "KiB" | "MiB" | "GiB";
    }
  | {
      readonly kind: "currency";
      /** The field that names the currency, or else the one code. */
      readonly path?: string;
      readonly code?: string;
      /** Recorded in cents, fils or the like. Unset until somebody said so,
       * because nothing in the records tells 1999 from 19.99. */
      readonly minor?: boolean;
    }
  | {
      readonly kind: "custom";
      readonly name: string;
      readonly divideBy: number;
    }
  /** Totals in several units, brought to one with the factors given. */
  | {
      readonly kind: "convert";
      readonly name: string;
      /** The field that names the unit of each record. */
      readonly path: string;
      readonly factors: Readonly<Record<string, string>>;
    };

/** One side of a ratio or a difference. */
export interface MetricPart {
  readonly operation: "count" | "distinct" | "sum" | "latest";
  readonly path?: string;
  /** Besides those of the whole figure. */
  readonly conditions?: readonly MetricCondition[];
  /** Another event it is read from. The conditions of the whole figure are
   * about the first event's records, so they do not hold for this one. */
  readonly event?: string;
}

export const EACH_KEEPS = [
  "latest",
  "first",
  "max",
  "min",
  "sum",
  "count",
] as const;
/** One value for each object before the figure is worked out, so that an order
 * that was reported twice counts once. */
export interface MetricEach {
  /** The field that names the object, or whose records they are. */
  readonly by: string;
  readonly keep: (typeof EACH_KEEPS)[number];
  /** Of a count, the value that an object has to reach to be counted, or
   * "present" for any it has. */
  readonly reach?: {
    readonly path: string;
    readonly operator: ConditionOperator;
    readonly value: string;
  };
}
/** Whether the figure is about how many records each object has. */
export const countsEach = ({ operation, each }: Metric) =>
  takesEach(operation) && each?.keep === "count";
/** The figures that can go over objects in place of records. */
export const takesEach = (operation: MetricOperation) =>
  operation === "count" || (needsNumber(operation) && operation !== "latest");

export interface Metric {
  readonly operation: MetricOperation;
  readonly path?: string;
  /** Of a pair, the number beside the first one. */
  readonly other?: string;
  readonly each?: MetricEach;
  /** The records whose share is taken, and of which others. */
  readonly share?: {
    readonly conditions: readonly MetricCondition[];
    readonly base: "all" | "answered";
  };
  /** Of a ratio or a difference: the first one, and what it is divided by or
   * what is taken off it. */
  readonly parts?: readonly [MetricPart, MetricPart];
  readonly conditions: readonly MetricCondition[];
  /** At most two. */
  readonly groups: readonly MetricGroup[];
  readonly unit: MetricUnit;
  /** Of a pair, the unit of the number beside the first one. */
  readonly otherUnit?: MetricUnit;
}

type FieldProblem =
  "unknownField" | "listField" | "groupField" | "mixedField" | "notNumber";
export type MetricProblem =
  /** Something is not filled in yet. */
  | { readonly code: "incomplete"; readonly part: MetricPartName }
  | {
      readonly code:
        | FieldProblem
        | "mixedUnits"
        | "moreUnits"
        | "tooManySamples"
        | "tooManyGroups";
      readonly path: string;
      readonly count?: number;
      readonly limit?: number;
    }
  /** The other event has no such field, so its figures cannot be told apart by
   * it. */
  | {
      readonly code: "otherGroup";
      readonly path: string;
      readonly event: string;
    }
  /** The filters are longer than a query takes. */
  | { readonly code: "tooLong" };
export type MetricPartName =
  | "each"
  | "field"
  | "share"
  | "parts"
  | "conditions"
  | "groups"
  | "object"
  | "unit";

export interface MetricLabels {
  readonly title: string;
  /** Says that a figure is in no known unit. */
  readonly raw: (title: string) => string;
  readonly share: string;
  readonly matched: string;
  readonly base: string;
  /** What stands at the axes of a figure with a shape of its own. */
  readonly axis?: Partial<
    Record<"value" | "other" | "count" | "group", string>
  >;
}

export type MetricCard =
  | {
      readonly ok: true;
      /** There are more groups than the card reads. */
      readonly cut?: number;
      readonly card: Extract<AnalysisCard, { recipe: unknown }>;
    }
  | { readonly ok: false; readonly problem: MetricProblem };

/** The column with the records behind a figure. */
export const RECORDS = "records";
export type CompiledMetric = Extract<MetricCard, { ok: true }>["card"];

/** The groups that one card reads, and that one query may have. */
export const MAX_ROWS = 400;
/** The same where the groups are read beside each of two figures: a card takes
 * eight reads of a hundred rows. */
const MAX_ROWS_APART = 200;
export const MAX_GROUPS = 1000;
/** As many as one read returns when all of them differ, however long. */
export const MAX_SAMPLES = 30_000;
const FILTER_LENGTH = 65_536;
const isNumber = (text: string) =>
  /^-?\d+(\.\d+)?$/.test(text) && Number.isFinite(Number(text));

/** What a field cannot be used for a figure for, or null when it can. */
export function fieldProblem(
  fields: readonly GuidedField[],
  path: string,
  /** "any" takes numbers among other things, and any other one type. */
  use: "number" | "value" | "any",
): FieldProblem | null {
  const field = fields.find((entry) => entry.path === path);
  // A filter on a list matches nothing, and says nothing about it.
  if (
    path.split("/").includes("*") ||
    field?.valueType === "array" ||
    fields.some((entry) => entry.path.startsWith(path + "/*"))
  )
    return "listField";
  if (
    field?.valueType === "object" ||
    fields.some((entry) => entry.path.startsWith(path + "/"))
  )
    return "groupField";
  if (!field || !validPropertyPath(path, "string")) return "unknownField";
  if (use !== "value" && (field.valueType === "number" || field.numbers))
    return null;
  if (use === "number") return "notNumber";
  return field.mixed ? "mixedField" : null;
}

const literal = (field: GuidedField, value: string) =>
  field.valueType === "string" ? JSON.stringify(value) : value;

/** How an object's value can be compared once it is known. */
export const REACHES: Partial<
  Record<ConditionOperator, "eq" | "gt" | "gte" | "lt" | "lte">
> = { is: "eq", gt: "gt", gte: "gte", lt: "lt", lte: "lte" };
/** How the one value kept of a field of this type can be compared. */
export const reachesOf = (
  keep: MetricEach["keep"],
  field: GuidedField | undefined,
): readonly ConditionOperator[] => {
  const compares: ConditionOperator[] = ["is", "gt", "gte", "lt", "lte"];
  if (keep === "count") return compares;
  if (keep !== "latest" && keep !== "first") return compares;
  return !field || field.valueType === "number" || field.numbers
    ? ["present", ...compares]
    : ["present", "is"];
};
/** Whether what an object had last is a text, or a yes or no. */
export const keepsText = (
  { operation, path }: Pick<Metric, "operation" | "path">,
  fields: readonly GuidedField[],
) => {
  const field = fields.find((entry) => entry.path === path);
  return (
    operation === "latest" &&
    (field?.valueType === "string" || field?.valueType === "boolean") &&
    !field.numbers
  );
};
/** How many periods the 90 days that a query covers can touch. */
const PERIODS = { day: 91, week: 14, month: 5 } as const;
const SYMBOLS = { gt: "gt", gte: "gte", lt: "lt", lte: "lte" } as const;

export function conditionProblem(
  fields: readonly GuidedField[],
  { path, operator, values }: MetricCondition,
  part: MetricPartName,
): MetricProblem | null {
  if (!path) return { code: "incomplete", part };
  const compares = operator in SYMBOLS;
  const code = fieldProblem(fields, path, compares ? "number" : "value");
  if (code) return { code, path };
  if (operator === "present" || operator === "absent") return null;
  const field = fields.find((entry) => entry.path === path)!;
  const complete =
    values.length > 0 &&
    (compares
      ? values.length === 1 && isNumber(values[0]!)
      : field.valueType === "string" ||
        values.every((value) =>
          field.valueType === "boolean"
            ? value === "true" || value === "false"
            : isNumber(value),
        ));
  return complete ? null : { code: "incomplete", part };
}

export function conditionFilter(
  fields: readonly GuidedField[],
  { path, operator, values }: MetricCondition,
) {
  const field = fields.find((entry) => entry.path === path)!;
  switch (operator) {
    case "present":
      return `${payload(path)} notNull`;
    // Left out and null read alike: nothing was filled in.
    case "absent":
      return `NOT ${payload(path)} notNull`;
    case "is":
      return matching(field, values);
    // A record without the field is not one of these values either.
    case "isNot":
      return `NOT ${matching(field, values)}`;
    default:
      return `${payload(path)} ${SYMBOLS[operator]} ${literal(
        { ...field, valueType: "number" },
        values[0]!,
      )}`;
  }
}

/** How many different values are left of a field, as far as that is known. */
function kindsOf(field: GuidedField, conditions: readonly MetricCondition[]) {
  const chosen = conditions
    .filter(({ path, operator }) => path === field.path && operator === "is")
    .map(({ values }) => values.length);
  return Math.min(field.distinct ?? 1, ...chosen);
}

/** The units that a conversion has to know: those that a condition keeps, or
 * else all of them, as far as they are listed. */
export function unitsConverted(
  field: GuidedField,
  conditions: readonly MetricCondition[],
) {
  const kept = conditions.find(
    ({ path, operator, values }) =>
      path === field.path && operator === "is" && values.length,
  )?.values;
  return {
    units: kept ? [...new Set(kept)] : choicesOf(field),
    complete: kept !== undefined || !field.moreValues,
  };
}

/** Whether a second split would say nothing beside the first one. */
export const splitsAlike = (first: MetricGroup, second: MetricGroup) =>
  first.kind === "field" && second.kind === "field"
    ? first.path === second.path
    : first.kind === second.kind;

/** The unit a number's name and its neighbours speak of. */
export function suggestedUnit(
  path: string,
  fields: readonly GuidedField[],
): MetricUnit {
  const { unitField, unit, cents } = unitHints(path, fields);
  const named = fields.find((entry) => entry.path === unitField);
  if (named && namesCurrency(named))
    return {
      kind: "currency",
      path: named.path,
      ...(cents ? { minor: true } : {}),
    };
  switch (unit) {
    case "ms":
    case "s":
      return { kind: "duration", recorded: unit };
    case "B":
      return { kind: "bytes", shown: "MiB" };
    case "%":
      return { kind: "percent", recorded: "percent" };
    default:
      return { kind: "none" };
  }
}

const LEVEL_WORDS =
  /(^|[^a-z])(balance|remaining|stock|inventory|temperature|temp|humidity|score|rating|percent|pct|rate|ratio|level|limit|age|speed)([^a-z]|$)/;
const LEVEL_TEXT =
  /余额|餘額|剩余|剩餘|库存|庫存|温度|溫度|得分|评分|評分|分数|分數/;

/** Whether a number says how much there was, so that a total means little. */
export function readsLevel(path: string) {
  return (
    LEVEL_WORDS.test(path.replace(/([a-z])([A-Z])/g, "$1/$2").toLowerCase()) ||
    LEVEL_TEXT.test(path)
  );
}

/** A path as it is typed, "items[0].sku" too, or null when it is none. */
export function typedPath(text: string) {
  const typed = text.trim();
  const path = typed.startsWith("/")
    ? typed
    : "/" +
      typed
        .replace(/\[(\d+)\]/g, ".$1")
        .split(".")
        .map((part) => part.replaceAll("~", "~0").replaceAll("/", "~1"))
        .join("/");
  return !path.includes("*") && validPropertyPath(path, "string") ? path : null;
}

/** One card with one figure per group. */
export function compileMetric({
  siteId,
  eventKey,
  fields,
  metric,
  labels,
  others = {},
  counted: countsRecords = false,
}: {
  readonly siteId: string;
  readonly eventKey: string;
  readonly fields: readonly GuidedField[];
  readonly metric: Metric;
  readonly labels: MetricLabels;
  /** The fields of other events that are read, by event. */
  readonly others?: Readonly<Record<string, readonly GuidedField[]>>;
  /** Whether each group also says how many records it was read from. */
  readonly counted?: boolean;
}): MetricCard {
  if (isShaped(metric))
    return compileShaped({ siteId, eventKey, fields, metric, labels });
  const { operation, groups } = metric;
  // A number of objects or records is in no unit.
  const unit: MetricUnit =
    operation === "count" || countsEach(metric)
      ? { kind: "none" }
      : metric.unit;
  const source = { type: "site" as const, siteId };
  const refuse = (problem: MetricProblem): MetricCard => ({
    ok: false,
    problem,
  });
  const paired = operation === "ratio" || operation === "difference";
  const written: readonly MetricPart[] = paired ? (metric.parts ?? []) : [];
  const apart = written.some((part) => part.event);
  // Where the event itself is not read, its fields say nothing about the rest.
  const home = written.every((part) => part.event)
    ? written[0]?.event
    : undefined;
  const fieldsOf = ({ event = home }: Partial<MetricPart> = {}) =>
    event ? (others[event] ?? []) : fields;
  const fieldAt = (path: string, among = fieldsOf()) =>
    among.find((field) => field.path === path)!;
  const unusable = (path: string): MetricProblem | null => {
    const code = fieldProblem(fieldsOf(), path, "value");
    if (!code) return lacking(path);
    return home ? { code: "otherGroup", path, event: home } : { code, path };
  };
  // Of two events, each side keeps to its own conditions.
  const conditions = apart ? [] : metric.conditions;
  const parts = apart
    ? written.map((part) =>
        part.event
          ? part
          : {
              ...part,
              conditions: [...metric.conditions, ...(part.conditions ?? [])],
            },
      )
    : written;
  /** Whether every event that is read has the field, and as the same thing. */
  const lacking = (path: string): MetricProblem | null => {
    for (const { event } of parts) {
      const among = event ? (others[event] ?? []) : fields;
      if (
        event &&
        (fieldProblem(among, path, "value") ||
          fieldAt(path, among).valueType !== fieldAt(path).valueType)
      )
        return { code: "otherGroup", path, event };
    }
    return null;
  };
  if (paired && !parts.length)
    return refuse({ code: "incomplete", part: "parts" });
  if (operation === "share" && !metric.share?.conditions.length)
    return refuse({ code: "incomplete", part: "share" });
  if (needsField(operation) && !metric.path && !countsEach(metric))
    return refuse({ code: "incomplete", part: "field" });
  if (parts.some((part) => part.operation !== "count" && !part.path))
    return refuse({ code: "incomplete", part: "parts" });
  const each = takesEach(operation) ? metric.each : undefined;
  const reach = operation === "count" ? each?.reach : undefined;
  /** The field that is reduced; records are counted by the object itself. */
  const reduced =
    each &&
    (each.keep === "count"
      ? each.by
      : operation === "count"
        ? reach?.path
        : metric.path);
  const kept = reduced ? fieldAt(reduced) : undefined;
  const reaches = reach && reachesOf(each!.keep, kept);
  /** What is only looked up or compared as it is may be anything. */
  const plain =
    reach !== undefined &&
    (reach.operator === "present" || !reaches!.includes("gt"));
  if (
    each &&
    (!each.by ||
      // A yes or no names nothing.
      fieldAt(each.by)?.valueType === "boolean" ||
      !reduced?.startsWith("/") ||
      (operation === "count" &&
        !(
          reach &&
          reaches!.includes(reach.operator) &&
          (reach.operator === "present" ||
            (plain
              ? kept!.valueType === "string"
                ? reach.value !== "" && reach.value.length <= 512
                : ["true", "false"].includes(reach.value)
              : isNumber(reach.value)))
        )))
  )
    return refuse({ code: "incomplete", part: "each" });
  /** What an object had last, told by its row. */
  const text = keepsText(metric, fields);
  const [object] = groups;
  if (
    text &&
    (groups.length !== 1 ||
      object!.kind !== "field" ||
      // A yes or no names nothing.
      fieldAt(object!.path)?.valueType === "boolean")
  )
    return refuse({ code: "incomplete", part: "object" });

  /** Every number that is worked out, with the records it is taken from. */
  const measured = [
    ...(each?.keep !== "count" &&
    !text &&
    !plain &&
    (needsNumber(operation) || reduced)
      ? [{ path: reduced ?? metric.path!, part: undefined }]
      : []),
    ...parts.flatMap((part) =>
      part.operation === "sum" || part.operation === "latest"
        ? { path: part.path!, part }
        : [],
    ),
  ];
  const numbers = measured.map(({ path }) => path);
  const counted = [
    ...(operation === "distinct" || text
      ? [{ path: metric.path!, part: undefined }]
      : []),
    ...(plain ? [{ path: reduced!, part: undefined }] : []),
    ...(each?.by.startsWith("/") ? [{ path: each.by, part: undefined }] : []),
    ...parts.flatMap((part) =>
      part.operation === "distinct" ? { path: part.path!, part } : [],
    ),
  ];
  for (const [list, use] of [
    [measured, "number"],
    [counted, "value"],
  ] as const)
    for (const { path, part } of list) {
      const code = fieldProblem(fieldsOf(part), path, use);
      if (code) return refuse({ code, path });
    }
  for (const [list, at, part] of [
    [conditions, "conditions", undefined],
    [operation === "share" ? metric.share!.conditions : [], "share", undefined],
    ...parts.map((part) => [part.conditions ?? [], "parts", part] as const),
  ] as const)
    for (const condition of list) {
      const problem = conditionProblem(fieldsOf(part), condition, at);
      if (problem) return refuse(problem);
    }
  // A figure has one stretch of time, and is split by anything else once.
  if (groups.length === 2 && splitsAlike(groups[0]!, groups[1]!))
    return refuse({ code: "incomplete", part: "groups" });
  for (const group of groups)
    if (group.kind === "field") {
      if (!group.path) return refuse({ code: "incomplete", part: "groups" });
      const problem = unusable(group.path);
      if (problem) return refuse(problem);
    }

  // Amounts in different units are never combined into one figure.
  const unitPaths = measured.flatMap(({ path, part }) => {
    const { unitField } = unitHints(path, fieldsOf(part));
    return unitField ? { path: unitField, part } : [];
  });
  const convert = unit.kind === "convert" && numbers.length ? unit : undefined;
  /** Each unit with the factor it is multiplied by. */
  let factors: (readonly [string, string])[] = [];
  if (convert) {
    const from = fieldAt(convert.path);
    const { units, complete } = from
      ? unitsConverted(from, conditions)
      : { units: [], complete: true };
    // Records in a unit that is not listed would be missing without a word.
    if (!complete) return refuse({ code: "moreUnits", path: convert.path });
    factors = units.map((code) => [code, convert.factors[code] ?? ""]);
    if (
      operation !== "sum" ||
      // The highest of amounts in different units is not known here.
      each?.keep === "max" ||
      each?.keep === "min" ||
      !factors.length ||
      !factors.every(([, factor]) => isNumber(factor))
    )
      return refuse({ code: "incomplete", part: "unit" });
  }
  if (
    unit.kind === "currency" &&
    numbers.length &&
    operation !== "ratio" &&
    (unit.minor === undefined || (!unit.path && !unit.code?.trim()))
  )
    return refuse({ code: "incomplete", part: "unit" });
  /** The units of every event that is read. */
  const unitsBy = (path: string) =>
    (apart ? parts : [undefined]).map((part) =>
      unitsConverted(fieldAt(path, fieldsOf(part)), [
        ...conditions,
        ...(part?.conditions ?? []),
      ]),
    );
  const unitBy =
    (unit.kind === "currency" || convert) && "path" in unit && numbers.length
      ? unit.path
      : undefined;
  if (unitBy) {
    const problem = unusable(unitBy);
    if (problem) return refuse(problem);
    // Yen among cents would be divided by a hundred as well.
    if (
      unit.kind === "currency" &&
      unit.minor &&
      operation !== "ratio" &&
      !unitsBy(unitBy).every(({ complete }) => complete)
    )
      return refuse({ code: "moreUnits", path: unitBy });
    unitPaths.push({ path: unitBy, part: undefined });
  }
  const only = (path: string, part?: MetricPart) => {
    const field = fieldAt(path, fieldsOf(part));
    const chosen = [...conditions, ...(part?.conditions ?? [])].find(
      (condition) =>
        condition.path === path &&
        condition.operator === "is" &&
        condition.values.length === 1,
    )?.values[0];
    const choices = choicesOf(field);
    return (
      chosen ??
      (!field.moreValues && choices.length === 1 ? choices[0] : undefined)
    );
  };
  /** The one unit that every side is in. */
  const chosen = unitBy
    ? (apart ? parts : [undefined]).map((part) => only(unitBy, part))
    : [];
  const single =
    unitBy && !convert && chosen.every((code) => code === chosen[0])
      ? chosen[0]
      : undefined;
  const shown: MetricGroup[] = text
    ? [...groups, { kind: "field", path: metric.path! }]
    : [...groups];
  if (
    unitBy &&
    !convert &&
    single === undefined &&
    !shown.some((group) => group.kind === "field" && group.path === unitBy) &&
    shown.length < 2
  )
    shown.push({ kind: "field", path: unitBy });
  // Converted totals are read by unit, and added up after.
  const by: readonly MetricGroup[] =
    convert &&
    !shown.some(
      (group) => group.kind === "field" && group.path === convert.path,
    )
      ? [...shown, { kind: "field", path: convert.path }]
      : shown;
  // What each side is in. Dollars per kilogram are a figure, dollars less
  // euros are none, unless one group keeps the units of both sides apart.
  const sides = unitPaths.map(({ path, part }) => ({
    path,
    code: path === unitBy && single !== undefined ? single : only(path, part),
    split: by.some((group) => group.kind === "field" && group.path === path),
  }));
  const [first] = sides;
  const mixed =
    operation === "difference"
      ? sides.every(({ path, split }) => split && path === first!.path)
        ? undefined
        : sides.find(({ code }) => code === undefined || code !== first!.code)
      : sides.find(
          ({ path, code, split }) =>
            !split &&
            (code === undefined ||
              sides.some((side) => side.path === path && side.code !== code)),
        );
  if (mixed) return refuse({ code: "mixedUnits", path: mixed.path });
  if (
    (operation === "latest" ||
      parts.some((part) => part.operation === "latest")) &&
    !by.some(({ kind }) => kind === "field")
  )
    return refuse({ code: "incomplete", part: "object" });

  // One query holds a thousand groups, and what is worked out from its rows
  // needs all of them.
  const worked =
    operation === "share" ||
    paired ||
    Boolean(convert) ||
    (unit.kind === "currency" && Boolean(unit.minor && unitBy));
  // An object has one text, so that a text adds no rows.
  const sizes = (text ? groups : by).flatMap((group) => {
    if (group.kind !== "field") return [];
    const { path } = group;
    // The groups of two events are read before either one's conditions hold.
    const read = (apart ? parts : [undefined]).map((part) =>
      fieldAt(path, fieldsOf(part)),
    );
    const count = Math.max(
      ...read.map((field) => kindsOf(field, conditions)),
      apart ? new Set(read.flatMap(choicesOf)).size : 0,
    );
    return [{ path, count }];
  });
  const rows = sizes.reduce((total, { count }) => total * count, 1);
  const widest = sizes.sort((a, b) => b.count - a.count)[0];
  /** Whether a figure of two leaves out records that the other one reads. */
  const narrows = (part: MetricPart) =>
    Boolean(part.conditions?.length) ||
    measured.some(
      (entry) =>
        entry.part === part && fieldAt(entry.path, fieldsOf(part)).mixed,
    );
  /** The queries of one card, which read beside each other group by group. */
  const reads = !by.length
    ? 1
    : operation === "share"
      ? 2
      : apart
        ? 3
        : 1 + parts.filter(narrows).length;
  const limit = reads > 2 ? MAX_ROWS_APART : worked ? MAX_ROWS : MAX_GROUPS;
  // The period before takes as many reads again, and a card has eight.
  const timed = by.some(({ kind }) => kind === "time");
  const uncompared =
    reads > 1 &&
    (Math.ceil(rows / 100) * reads * 2 > 8 ||
      (timed && (reads > 2 || by.length > 1)));
  if (widest && rows > limit)
    return refuse({
      code: "tooManyGroups",
      path: widest.path,
      count: rows,
      limit,
    });
  // One value of each record that has one, or of each object: kept whole, it
  // stands in one group of every period, and reduced in all that it is in.
  const counts = each?.by ?? metric.path;
  const whole = each?.keep === "latest" || each?.keep === "first";
  const places = by.reduce(
    (total, group) =>
      group.kind === "time"
        ? total * PERIODS[group.interval]
        : // How many pages and sources an object has is not known.
          whole || group.kind === "field"
          ? total
          : Infinity,
    whole ? 1 : rows,
  );
  const held = counts?.startsWith("/") ? fieldAt(counts) : undefined;
  const samples = held && {
    path: held.path,
    count: each
      ? Math.min(held.events, (held.distinct || 1) * places)
      : held.events,
  };
  if (
    SAMPLED.includes(operation) &&
    !conditions.length &&
    samples &&
    samples.count > MAX_SAMPLES
  )
    return refuse({ code: "tooManySamples", ...samples, limit: MAX_SAMPLES });

  const names = by.map((group, index) =>
    group.kind === "time"
      ? "time"
      : group.kind === "field" && group.path === unitBy
        ? UNIT_DIMENSION
        : index
          ? "series"
          : "category",
  );
  const interval = by.find((group) => group.kind === "time");
  const ordered = by.findIndex(
    (group) => group.kind === "field" && group.ordered,
  );
  const typed = (path: string, part?: MetricPart) =>
    propertyField(path, fieldAt(path, fieldsOf(part)).valueType as "string");
  const shape = {
    ...(by.length
      ? {
          dimensions: Object.fromEntries(
            by.map((group, index) => [
              names[index]!,
              group.kind === "time"
                ? eventTime
                : group.kind === "page"
                  ? { kind: "visit", field: "pathname" }
                  : group.kind === "source"
                    ? { kind: "event", field: "source" }
                    : typed(group.path),
            ]),
          ),
        }
      : {}),
    ...(interval?.kind === "time" ? { interval: interval.interval } : {}),
  };

  const filters = (list: readonly MetricCondition[], part?: MetricPart) =>
    list.map((condition) => conditionFilter(fieldsOf(part), condition));
  // One text among the numbers would fail the whole read.
  const numeric = (part?: MetricPart) =>
    measured.flatMap((entry) =>
      entry.part === part && fieldAt(entry.path, fieldsOf(entry.part)).mixed
        ? `${payload(entry.path)} gte -1e15`
        : [],
    );
  const scope = [
    ...filters(conditions),
    // Of two figures, each leaves out its own.
    ...numeric(),
    // One unit is filtered to, so a later one cannot slip into the figures.
    ...(single === undefined ? [] : [matching(fieldAt(unitBy!), [single])]),
    ...(convert
      ? [
          matching(
            fieldAt(convert.path),
            factors.map(([code]) => code),
          ),
        ]
      : []),
  ];
  // Records without a number have no part in a figure of numbers. Those that
  // hold another value cannot be counted beside how many there are of it.
  const countedBy =
    !paired && numbers[0]
      ? reduce("count_present", propertyField(numbers[0], "number"))
      : operation === "distinct"
        ? null
        : countOf("event");
  const queries: ReturnType<typeof eventQuery>[] = [];
  const perObject = text
    ? {
        by: typed((groups[0] as { path: string }).path),
        operation: "last",
        field: typed(metric.path!),
      }
    : each && {
        by: each.by.startsWith("/")
          ? typed(each.by)
          : { kind: each.by as "visitor" | "session" },
        operation: each.keep === "latest" ? "last" : each.keep,
        field:
          each.keep === "count" || plain
            ? typed(reduced!)
            : propertyField(reduced!, "number"),
        ...(reach && reach.operator !== "present"
          ? {
              having: {
                operator: REACHES[reach.operator]!,
                value: !plain
                  ? Number(reach.value)
                  : kept!.valueType === "string"
                    ? reach.value
                    : reach.value === "true",
              },
            }
          : {}),
      };
  const read = (
    id: string,
    figures: Readonly<Record<string, MetricPart["operation"] | object>>,
    extra: readonly string[] = [],
    top?: string,
    keys: readonly string[] = [eventKey],
  ) => {
    const filterDsl = [...new Set([...scope, ...extra])].join(" AND ");
    const entries = Object.entries(figures) as [
      string,
      { operation: string },
    ][];
    const samples = ["last", "median", "percentile"];
    const pick = (statistic: boolean) =>
      Object.fromEntries(
        entries.filter(
          ([, { operation }]) => samples.includes(operation) === statistic,
        ),
      );
    const statistics = pick(true);
    queries.push(
      eventQuery(id, source, keys, {
        ...shape,
        ...(filterDsl || uncompared
          ? {
              context: {
                ...(filterDsl ? { filterDsl } : {}),
                ...(uncompared ? { comparison: "never" as const } : {}),
              },
            }
          : {}),
        measures: {
          ...pick(false),
          ...(countsRecords && countedBy && !each
            ? { [RECORDS]: countedBy }
            : {}),
        },
        ...(Object.keys(statistics).length ? { statistics } : {}),
        ...(perObject ? { perObject } : {}),
        ...(ordered >= 0 && !interval
          ? { order: names[ordered]! }
          : top && by.length && !interval
            ? { top }
            : {}),
      }),
    );
  };
  const figure = (part: MetricPart) =>
    part.operation === "count"
      ? countOf("event")
      : part.operation === "distinct"
        ? reduce("count_distinct", typed(part.path!, part))
        : reduce(
            part.operation === "latest" ? "last" : "sum",
            propertyField(part.path!, "number"),
          );

  const transforms: RecipeStep[] = [];
  let dataset = "figures";
  let value = "value";
  const calculate = (
    id: string,
    as: string,
    expression: string,
    ...variables: string[]
  ) => {
    transforms.push(formula(id, dataset, as, expression, variables));
    dataset = id;
  };
  const summarize = (
    id: string,
    by: readonly string[],
    measures: readonly object[],
  ) => {
    transforms.push({
      id,
      kind: "group",
      inputs: [dataset],
      params: { keys: by, measures },
    });
    dataset = id;
  };

  /** Puts a read's figure, named like it, beside the groups so far. */
  const join = (id: string, operator: "sum" | "max") => {
    // Refuses groups that were cut off, which would read as zero.
    if (names.length)
      transforms.push({
        id: `all-${id}`,
        kind: "group",
        inputs: [id],
        params: {
          keys: names,
          measures: [{ fieldId: id, as: id, operator }],
        },
      });
    transforms.push(
      align(
        `with-${id}`,
        [dataset, names.length ? `all-${id}` : id],
        names,
        { [id]: id },
        "left",
      ),
    );
    dataset = `with-${id}`;
  };

  if (operation === "share") {
    const { conditions: wanted, base } = metric.share!;
    const known =
      base === "answered"
        ? wanted.map(({ path }) => `${payload(path)} notNull`)
        : [];
    read("figures", { base: countOf("event") }, known);
    read("found", { found: countOf("event") }, [...known, ...filters(wanted)]);
    join("found", "sum");
    // A group without a match is at zero, not unknown.
    calculate("counted", "matched", "coalesce(found, 0)", "found");
    calculate(
      "share",
      "value",
      "if(base != 0, matched / base, null)",
      "matched",
      "base",
    );
  } else if (paired) {
    const [top, bottom] = parts as [MetricPart, MetricPart];
    const adds = (part: MetricPart) =>
      part.operation === "count" || part.operation === "sum";
    const extra = (part: MetricPart) => [
      ...filters(part.conditions ?? [], part),
      ...numeric(part),
    ];
    const narrowed = [top, bottom].map(narrows);
    if (narrowed[0] || narrowed[1] || apart) {
      // Each stands beside every group there is, so that one that only the
      // other has is not lost. A figure of all records has them all itself.
      const sides = [
        ["first", top],
        ["second", bottom],
      ] as const;
      const own = apart ? (by.length ? -1 : 1) : narrowed.indexOf(false);
      const keyOf = ({ event }: MetricPart) => event ?? eventKey;
      if (own < 0)
        read("figures", { records: countOf("event") }, [], undefined, [
          ...new Set(parts.map(keyOf)),
        ]);
      else {
        const [as, part] = sides[own]!;
        read("figures", { [as]: figure(part) }, extra(part), undefined, [
          keyOf(part),
        ]);
      }
      for (const [index, [as, part]] of sides.entries()) {
        if (index === own) continue;
        read(as, { [as]: figure(part) }, extra(part), undefined, [keyOf(part)]);
        join(as, adds(part) ? "sum" : "max");
      }
    } else read("figures", { first: figure(top), second: figure(bottom) });
    // What no record matched adds up to nothing; a latest value is unknown.
    const orZero = (part: MetricPart, name: string) =>
      part.operation === "latest" ? name : `coalesce(${name}, 0)`;
    if (operation === "difference")
      calculate(
        "difference",
        "value",
        `${orZero(top, "first")} - ${orZero(bottom, "second")}`,
        "first",
        "second",
      );
    else if (
      adds(top) &&
      adds(bottom) &&
      // A single figure set beside another one no longer counts as a total.
      (names.length || !(narrowed[0] || narrowed[1] || apart))
    ) {
      // Added up first and divided after, never a mean of ratios.
      summarize("divided", names, [
        {
          fieldId: "first",
          as: "ratio",
          operator: "ratioOfSums",
          denominatorFieldId: "second",
        },
        { fieldId: "second", as: "whole", operator: "sum" },
      ]);
      calculate(
        "ratio",
        "value",
        "if(whole != 0, coalesce(ratio, 0), ratio)",
        "ratio",
        "whole",
      );
    } else {
      // Decimals only divide where they come out even, so what is left over
      // after eight digits is taken off first.
      calculate(
        "above",
        "above",
        `${orZero(top, "first")} * 100000000`,
        "first",
      );
      calculate(
        "ratio",
        "value",
        "if(second != 0, (above - above % second) / second * 0.00000001, null)",
        "above",
        "second",
      );
    }
  } else {
    const measured = each ? reduced : metric.path;
    const field = measured ? propertyField(measured, "number") : null;
    const quantile = QUANTILES[operation];
    read(
      "figures",
      {
        value:
          operation === "visitors" || operation === "sessions"
            ? countOf(operation === "visitors" ? "visitor" : "session")
            : operation === "count" || text
              ? countOf("event")
              : operation === "distinct" || operation === "latest"
                ? figure({ operation, path: metric.path })
                : quantile
                  ? percentile(field!, quantile)
                  : reduce(operation, field!),
      },
      [],
      convert ? undefined : "value",
    );
  }

  const codes =
    unit.kind !== "currency" || !numbers.length
      ? []
      : unit.path
        ? single === undefined
          ? [...new Set(unitsBy(unit.path).flatMap(({ units }) => units))]
          : [single]
        : [unit.code ?? ""].filter(Boolean);
  // A ratio of two amounts in one currency has no unit left.
  const amount =
    unit.kind === "currency" && numbers.length > 0 && operation !== "ratio";
  // A yen is its own minor unit and a dinar has a thousand.
  const divided = amount && unit.minor ? minorUnits(codes) : [];
  const scale = (expression: ((value: string) => string) | null) => {
    if (!expression) return;
    calculate("scaled", "shown", expression("value"), "value");
    value = "shown";
  };
  if (convert) {
    summarize(
      "by-unit",
      names.slice(0, shown.length),
      factors.map(([code], index) => ({
        fieldId: "value",
        as: `unit${index}`,
        operator: "sum",
        where: {
          mode: "all",
          predicates: [
            { fieldId: UNIT_DIMENSION, operator: "eq", value: code },
          ],
        },
      })),
    );
    calculate(
      "converted",
      "shown",
      factors
        .map(([, factor], index) => `coalesce(unit${index}, 0) * ${factor}`)
        .join(" + "),
      ...factors.map((_, index) => `unit${index}`),
    );
    value = "shown";
  } else if (divided.length > 1) {
    // Each row is one currency, so only one of the parts holds a figure.
    const unitName = names.includes(UNIT_DIMENSION)
      ? UNIT_DIMENSION
      : names[
          by.findIndex(
            (group) => group.kind === "field" && group.path === unitBy,
          )
        ]!;
    const parts = [...divided].sort((a, b) => a.codes.length - b.codes.length);
    const usual = parts.pop()!;
    const codeIs = (operator: "eq" | "ne", list: readonly string[]) =>
      list.map((code) => ({ fieldId: unitName, operator, value: code }));
    summarize("by-digits", names, [
      ...parts.map((part, index) => ({
        fieldId: "value",
        as: `part${index}`,
        operator: "max",
        where: { mode: "any", predicates: codeIs("eq", part.codes) },
      })),
      {
        fieldId: "value",
        as: "usual",
        operator: "max",
        where: {
          mode: "all",
          predicates: codeIs(
            "ne",
            parts.flatMap((part) => part.codes),
          ),
        },
      },
    ]);
    const major = (name: string, factor: number) =>
      rescale(factor)?.(name) ?? name;
    calculate(
      "scaled",
      "shown",
      `coalesce(${[
        ...parts.map(({ factor }, index) => major(`part${index}`, factor)),
        major("usual", usual.factor),
      ].join(", ")})`,
      ...parts.map((_, index) => `part${index}`),
      "usual",
    );
    value = "shown";
  } else if (amount) scale(rescale(divided[0]?.factor ?? 1));
  else if (numbers.length && operation !== "ratio") scale(scaling(unit));

  if (
    queries.some(
      ({ context }) =>
        String((context as { filterDsl?: string }).filterDsl ?? "").length >
        FILTER_LENGTH,
    )
  )
    return refuse({ code: "tooLong" });

  const percent = { format: "percent", decimals: 1 } as const;
  const style =
    operation === "share" ||
    (unit.kind === "percent" &&
      (operation === "ratio" || unit.recorded === "ratio"))
      ? percent
      : unit.kind === "duration" && numbers.length && operation !== "ratio"
        ? ({ format: "duration" } as const)
        : amount
          ? ({ format: "decimal", decimals: decimalsOf(codes) } as const)
          : operation === "ratio" || value === "shown"
            ? ({ format: "decimal", decimals: 2 } as const)
            : null;
  const styles = style ? [{ field: value, style }] : [];
  const title =
    divided.length === 1 && divided[0]!.raw
      ? labels.raw(labels.title)
      : labels.title;
  const card = (
    size: CardSize,
    recipe: Omit<CardRecipe, "queries" | "transforms">,
  ): MetricCard => ({
    ok: true,
    ...(rows > MAX_ROWS ? { cut: rows } : {}),
    card: {
      id: "metric",
      title: title.slice(0, DASHBOARD_LIMITS.titleLength),
      size,
      recipe: {
        ...recipe,
        queries,
        ...(transforms.length ? { transforms } : {}),
      },
    },
  });
  const named = names.slice(0, shown.length).filter((name) => name !== "time");
  if (text)
    return card(rows > 5 ? "tall" : "fat", {
      chart: "table",
      bind: { dimensions: named, measures: [] },
    });
  if (interval)
    return card(named.length ? "bigCube" : "fat", {
      // Only what adds up is drawn as bars.
      chart: operation === "count" || operation === "sum" ? "time-bar" : "line",
      bind: {
        time: ["time"],
        value: [value],
        ...(named.length ? { series: named } : {}),
      },
      styles,
    });
  if (named.length)
    return card(named.length > 1 || rows > 5 ? "bigCube" : "fat", {
      chart: "category-bar",
      bind: {
        category: [named[0]!],
        value: [value],
        ...(named[1] ? { series: [named[1]] } : {}),
      },
      options: { orientation: "horizontal", displayLimit: 10 },
      styles,
    });
  // The records a share is taken from stand beside it.
  if (operation === "share")
    return card("fat", {
      chart: "metric-list",
      bind: { values: [value, "matched", "base"] },
      styles: [
        { field: value, style: { ...percent, label: labels.share } },
        { field: "matched", style: { label: labels.matched } },
        { field: "base", style: { label: labels.base } },
      ],
    });
  return card("cube", {
    chart: "metric",
    bind: { value: [value] },
    options: { trend: "off" },
    styles,
  });
}

/** What a recorded number is multiplied by to be shown, if by anything. */
function scaling(unit: MetricUnit) {
  switch (unit.kind) {
    // Durations are written out from milliseconds.
    case "duration": {
      const factor = { ms: 1, s: 1000, min: 60_000 }[unit.recorded];
      return factor === 1 ? null : (value: string) => `${value} * ${factor}`;
    }
    case "bytes":
      return rescale(
        { B: 1, KiB: 1024, MiB: 1_048_576, GiB: 1_073_741_824 }[unit.shown],
      );
    case "custom":
      return rescale(unit.divideBy);
    default:
      return null;
  }
}
