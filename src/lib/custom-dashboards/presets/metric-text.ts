/** How a figure, its cards and what keeps it from being made are written. */
import { parseEventKey } from "@/lib/edge/analytics/contract/event-identity";
import type { EventPerObject } from "@/lib/edge/analytics/contract/operations/events";
import type { AppMessages } from "@/lib/i18n/messages";
import { formatI18nTemplate } from "@/lib/i18n/template";

import type {
  Metric,
  MetricCondition,
  MetricGroup,
  MetricLabels,
  MetricPart,
  MetricProblem,
  MetricUnit,
} from "./metrics";
import { countsEach, isShaped, MAX_ROWS, takesEach } from "./metrics";

type Copy = AppMessages["customAnalyses"]["metric"];

/** A field's path as its keys, one inside the other. */
export const fieldName = (path: string) =>
  path
    .slice(1)
    .split("/")
    .map((part) => part.replaceAll("~1", "/").replaceAll("~0", "~"))
    .join(" / ");

export const eventName = (key: string) => parseEventKey(key)?.name ?? key;

const SIGNS = {
  is: "=",
  isNot: "≠",
  gt: ">",
  gte: "≥",
  lt: "<",
  lte: "≤",
} as const;

function conditionText(
  { path, operator, values }: MetricCondition,
  copy: Copy,
) {
  const field = fieldName(path);
  return operator === "present" || operator === "absent"
    ? formatI18nTemplate(copy.titles[operator], { field })
    : `${field} ${SIGNS[operator]} ${values.join(", ") || "…"}`;
}
const conditionsText = (list: readonly MetricCondition[], copy: Copy) =>
  list.map((condition) => conditionText(condition, copy)).join(copy.titles.and);

function partText(
  { operation, path, event, conditions = [] }: MetricPart,
  copy: Copy,
) {
  const figure = formatI18nTemplate(copy.titles[operation], {
    field: fieldName(path ?? ""),
  });
  const text = event ? `${eventName(event)} · ${figure}` : figure;
  return conditions.length
    ? `${text} (${conditionsText(conditions, copy)})`
    : text;
}

const groupText = (group: MetricGroup, copy: Copy) =>
  group.kind === "field"
    ? fieldName(group.path)
    : group.kind === "time"
      ? copy.groups[group.interval]
      : copy.groups[group.kind];

/** Where one value of each object is taken first: what it is about. */
function eachText(
  {
    operation,
    path,
    each,
    groups,
  }: Pick<Metric, "operation" | "path" | "each" | "groups">,
  copy: Copy,
) {
  const { titles } = copy;
  if (!each) return null;
  const object = each.by.startsWith("/")
    ? fieldName(each.by)
    : copy.objects[each.by as "visitor" | "session"];
  const records = formatI18nTemplate(titles.recordsPer, { object });
  if (operation !== "count")
    return each.keep === "count"
      ? { field: records }
      : {
          field: fieldName(path ?? ""),
          once: { object, keep: copy.keeps[each.keep] },
        };
  const { reach } = each;
  const value =
    each.keep === "count"
      ? records
      : formatI18nTemplate(titles[each.keep], {
          field: fieldName(reach?.path ?? ""),
        });
  const state =
    reach?.operator === "present"
      ? groups.find(
          (group) => group.kind === "field" && group.path === reach.path,
        )
      : undefined;
  return {
    objects: formatI18nTemplate(titles.distinct, { field: object }),
    // Split by the value itself, the objects say which one they have.
    state: state && { path: reach!.path, text: value },
    reach: state
      ? undefined
      : reach?.operator === "present"
        ? formatI18nTemplate(titles.present, { field: value })
        : `${value} ${SIGNS[(reach?.operator ?? "gte") as keyof typeof SIGNS]} ${reach?.value || "…"}`,
  };
}

/** What a saved query takes of each object before it is worked out. */
export function perObjectText(
  { by, operation, field, having }: EventPerObject,
  copy: Copy,
) {
  const sign = having && { eq: "=", ...SIGNS }[having.operator];
  const reached = [
    ...(operation === "count" ? [] : [fieldName(field.path)]),
    ...(having ? [sign, String(having.value)] : []),
  ].join(" ");
  return [
    `${copy.each}: ${by.kind === "property" ? fieldName(by.path) : copy.objects[by.kind]}`,
    copy.keepsLong[operation === "last" ? "latest" : operation],
    ...(reached ? [reached] : []),
  ].join(" · ");
}

/** The unit where the figures themselves do not show it. */
function unitText(unit: MetricUnit) {
  switch (unit.kind) {
    case "bytes":
      return unit.shown;
    case "currency":
      return unit.path ? "" : (unit.code ?? "");
    case "custom":
    case "convert":
      return unit.name.trim();
    default:
      return "";
  }
}

const objectName = (by: string, copy: Copy) =>
  by.startsWith("/")
    ? fieldName(by)
    : copy.objects[by as "visitor" | "session"];

/** The whole figure in one line: what, by what, and over which records. */
export function metricTitle(metric: Metric, copy: Copy) {
  const { operation, share } = metric;
  // Steps and who takes them are in the name of the figure itself.
  const groups = operation === "reach" ? [] : metric.groups;
  // Of two events, the conditions are about the first one's records only.
  const apart = metric.parts?.some(({ event }) => event);
  const conditions = apart ? [] : metric.conditions;
  const parts = apart
    ? metric.parts!.map((part) =>
        part.event
          ? part
          : {
              ...part,
              conditions: [...metric.conditions, ...(part.conditions ?? [])],
            },
      )
    : metric.parts;
  const { titles } = copy;
  const once =
    takesEach(operation) || operation === "histogram"
      ? eachText(metric, copy)
      : null;
  const base =
    operation === "share"
      ? formatI18nTemplate(
          share?.base === "answered" ? titles.shareAnswered : titles.shareAll,
          { conditions: conditionsText(share?.conditions ?? [], copy) },
        )
      : operation === "ratio" || operation === "difference"
        ? (parts ?? [])
            .map((part) => partText(part, copy))
            .join(operation === "ratio" ? " ÷ " : " − ")
        : once?.objects
          ? once.reach
            ? formatI18nTemplate(titles.where, {
                title: once.objects,
                conditions: once.reach,
              })
            : once.objects
          : formatI18nTemplate(titles[operation], {
              field: once?.field ?? fieldName(metric.path ?? ""),
              other: fieldName(metric.other ?? ""),
              object: objectName(metric.each?.by ?? "session", copy),
            });
  // A shape is drawn from what was recorded, which its axis says.
  const unit =
    operation === "ratio" || countsEach(metric) || isShaped(metric)
      ? ""
      : unitText(metric.unit);
  const plain = unit ? `${base} (${unit})` : base;
  const named = once?.once
    ? formatI18nTemplate(titles.once, { title: plain, ...once.once })
    : plain;
  const grouped = groups.length
    ? formatI18nTemplate(titles.by, {
        title: named,
        groups: groups
          .map((group) =>
            once?.state &&
            group.kind === "field" &&
            group.path === once.state.path
              ? once.state.text
              : groupText(group, copy),
          )
          .join(titles.list),
      })
    : named;
  return conditions.length
    ? formatI18nTemplate(titles.where, {
        title: grouped,
        conditions: conditionsText(conditions, copy),
      })
    : grouped;
}

/** Whether a condition keeps the amounts of a single currency. */
const keepsUnit = (
  { unit }: Metric,
  { path, operator, values }: MetricCondition,
) =>
  unit.kind === "currency" &&
  path === unit.path &&
  operator === "is" &&
  values.length === 1;
const withCode = (metric: Metric, title: string) => {
  const code = metric.conditions.find((entry) => keepsUnit(metric, entry))
    ?.values[0];
  return code ? `${title} · ${code}` : title;
};

/** The figure alone, as it is written at an axis. */
export const figureName = (metric: Metric, copy: Copy) =>
  withCode(
    metric,
    metricTitle(
      {
        ...metric,
        groups: [],
        conditions: [],
        ...(metric.operation === "count" ? {} : { each: undefined }),
      },
      copy,
    ),
  );

/** The same as the title, with what tells cards apart in front: a card shows
 * the start of it, and two currencies would read alike. */
export function plannedTitle(metric: Metric, copy: Copy) {
  const { operation, each } = metric;
  const conditions = metric.conditions.filter(
    (entry) =>
      !keepsUnit(metric, entry) &&
      // A split by the field says that it is there.
      !(
        entry.operator === "present" &&
        [
          ...metric.groups.map((group) =>
            group.kind === "field" ? group.path : undefined,
          ),
          // So does a ratio of the same records.
          ...(metric.parts ?? []).map((part) => part.path),
        ].includes(entry.path)
      ),
  );
  const once =
    operation !== "count" &&
    operation !== "reach" &&
    each &&
    each.keep !== "count"
      ? each
      : undefined;
  const short = metricTitle(
    { ...metric, conditions: [], ...(once ? { each: undefined } : {}) },
    copy,
  );
  const named = withCode(metric, short);
  const title = once
    ? formatI18nTemplate(copy.titles.once, {
        title: named,
        object: objectName(once.by, copy),
        keep: copy.keeps[once.keep as keyof typeof copy.keeps],
      })
    : named;
  return conditions.length
    ? formatI18nTemplate(copy.titles.where, {
        title,
        conditions: conditionsText(conditions, copy),
      })
    : title;
}

/** The unit that was recorded, for what is drawn without working it out. */
function recordedUnit({ unit, conditions }: Metric) {
  switch (unit.kind) {
    case "duration":
      return unit.recorded;
    case "bytes":
      return "B";
    case "percent":
      return unit.recorded === "percent" ? "%" : "";
    case "custom":
      return Number(unit.divideBy) === 1 ? unit.name.trim() : "";
    case "currency": {
      const only = conditions.find(
        ({ path, operator, values }) =>
          path === unit.path && operator === "is" && values.length === 1,
      );
      return unit.minor ? "" : (only?.values[0] ?? unit.code ?? "");
    }
    default:
      return "";
  }
}

/** What stands at the axes of a figure that is no single number. */
function axisText(metric: Metric, copy: Copy): MetricLabels["axis"] {
  const { operation, path = "", other, each, groups } = metric;
  const named = (of: string, unit: string) =>
    unit ? `${fieldName(of)} (${unit})` : fieldName(of);
  const field = named(path, recordedUnit(metric));
  const [group] = groups;
  const objects =
    each &&
    (each.by === "session" || each.by === "visitor"
      ? copy.titles[`${each.by}s`]
      : formatI18nTemplate(copy.titles.distinct, {
          field: objectName(each.by, copy),
        }));
  return {
    value: operation === "reach" ? copy.titles.share : field,
    ...(other
      ? {
          other: named(
            other,
            recordedUnit({
              ...metric,
              unit: metric.otherUnit ?? { kind: "none" },
            }),
          ),
        }
      : {}),
    count: objects ?? copy.titles.count,
    ...(group ? { group: groupText(group, copy) } : {}),
  };
}

export const metricLabels = (metric: Metric, copy: Copy): MetricLabels => ({
  title: metricTitle(metric, copy),
  raw: (title) => formatI18nTemplate(copy.titles.raw, { title }),
  share: copy.titles.share,
  matched: copy.titles.matched,
  base:
    metric.share?.base === "answered"
      ? copy.titles.answered
      : copy.titles.allRecords,
  ...(isShaped(metric) ? { axis: axisText(metric, copy) } : {}),
});

/** Why a figure cannot be made, and what can be done about it. */
export function metricProblemText(problem: MetricProblem, copy: Copy) {
  if (problem.code === "incomplete") return copy.incomplete[problem.part];
  if (problem.code === "tooLong") return copy.problems.tooLong;
  return formatI18nTemplate(copy.problems[problem.code], {
    field: fieldName(problem.path),
    event: problem.code === "otherGroup" ? eventName(problem.event) : "",
    count: ("count" in problem && problem.count) || 0,
    limit: ("limit" in problem && problem.limit) || 0,
  });
}

/** Says that a card holds only part of its groups. */
export const cutText = (count: number, copy: Copy) =>
  formatI18nTemplate(copy.cut, { count, limit: MAX_ROWS });
