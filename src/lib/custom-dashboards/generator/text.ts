/** How the figures of a plan are written in one language. */
import { DASHBOARD_LIMITS } from "@/lib/custom-dashboards/contract/config";
import {
  fieldName,
  figureName,
  metricLabels,
  plannedTitle,
} from "@/lib/custom-dashboards/presets/metric-text";
import type { AppMessages } from "@/lib/i18n/messages";
import { formatI18nTemplate } from "@/lib/i18n/template";

import type { Candidate } from "./candidates";
import type { PlanText } from "./plan";
import type { Question } from "./semantics";

type Copy = AppMessages["customAnalyses"]["metric"];

/** One answer as a fact about the event, or nothing where it says none. */
function factText(
  { kind, path, seen }: Question,
  [value = "", ...more]: readonly string[],
  copy: Copy,
) {
  const { basis, answers, recordedAs } = copy;
  const fill = (template: string, field = path ?? "", unit = "") =>
    formatI18nTemplate(template, {
      field: fieldName(field),
      unit,
      other: unit,
      values: [value, ...more].join(", "),
      value: seen.examples?.[0] ?? "",
    });
  switch (kind) {
    case "unit":
      if (value === "one") return fill(basis.one);
      if (value.startsWith("by:"))
        return fill(basis.unitBy, path, fieldName(value.slice(3)));
      return fill(
        basis.unit,
        path,
        value === "ms" || value === "s" || value === "min"
          ? recordedAs[value]
          : answers[value as "percent" | "bytes"],
      );
    case "object":
      return fill(basis.object, value);
    case "carrier":
      return formatI18nTemplate(basis.carrier, {
        field: value.startsWith("/")
          ? fieldName(value)
          : copy.objects[value as "session" | "visitor"],
      });
    case "goalOf":
      return fill(basis.goalOf, path, fieldName(value));
    // That somebody wanted to see it says nothing about the event.
    case "related":
      return "";
    case "addable":
      return value === "yes" ? fill(basis.addable) : "";
    case "reached":
      return fill(basis.reached);
    default:
      return fill(basis[value as keyof typeof basis]);
  }
}

/** What was confirmed for a figure, to be kept with its card. Empty where it
 * holds whatever the fields mean. */
function basisText({ questions, basis }: Candidate, copy: Copy) {
  const facts = questions.flatMap((question) => {
    const said = basis[question.id];
    return (said && factText(question, said, copy)) || [];
  });
  const text = (count: number) =>
    formatI18nTemplate(copy.basis.intro, {
      facts: facts.slice(0, count).join(copy.basis.list),
    });
  // Half a fact could say the opposite, so it is left out as a whole.
  for (let count = facts.length; count > 0; count--)
    if (text(count).length <= DASHBOARD_LIMITS.descriptionLength)
      return text(count);
  return "";
}

export const planText = (copy: Copy): PlanText => ({
  labels: (metric) => ({
    ...metricLabels(metric, copy),
    title: plannedTitle(metric, copy),
  }),
  figure: (metric) => figureName(metric, copy),
  basis: (candidate) => basisText(candidate, copy),
});
