/** How a figure, its cards and what keeps it from being made are written. */
import { parseEventKey } from "@/lib/edge/analytics/contract/event-identity";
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
import { MAX_ROWS } from "./metrics";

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

/** The whole figure in one line: what, by what, and over which records. */
export function metricTitle(metric: Metric, copy: Copy) {
  const { operation, share, groups } = metric;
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
        : partText(
            {
              operation: operation as MetricPart["operation"],
              path: metric.path,
            },
            copy,
          );
  const unit = operation === "ratio" ? "" : unitText(metric.unit);
  const named = unit ? `${base} (${unit})` : base;
  const grouped = groups.length
    ? formatI18nTemplate(titles.by, {
        title: named,
        groups: groups.map((group) => groupText(group, copy)).join(titles.list),
      })
    : named;
  return conditions.length
    ? formatI18nTemplate(titles.where, {
        title: grouped,
        conditions: conditionsText(conditions, copy),
      })
    : grouped;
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
export const cutText = (
  { path, count }: { readonly path: string; readonly count: number },
  copy: Copy,
) =>
  formatI18nTemplate(copy.cut, {
    field: fieldName(path),
    count,
    limit: MAX_ROWS,
  });
