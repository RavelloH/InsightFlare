import {
  type AnalysisPlan,
  planAnalysis,
  type PlanText,
  type PlanWishes,
} from "@/lib/custom-dashboards/generator/plan";
import type { EventRead } from "@/lib/custom-dashboards/generator/profile";
import type {
  Answers,
  Question,
} from "@/lib/custom-dashboards/generator/semantics";
import {
  type BusinessRow,
  fieldsOf,
} from "@/lib/custom-dashboards/presets/__tests__/business-events";
import type { GuidedContext } from "@/lib/custom-dashboards/presets/guided";
import {
  figureName,
  metricLabels,
  plannedTitle,
} from "@/lib/custom-dashboards/presets/metric-text";
import { getMessages } from "@/lib/i18n/messages";

const copy = getMessages("en").customAnalyses.metric;
export const text: PlanText = {
  labels: (metric) => ({
    ...metricLabels(metric, copy),
    title: plannedTitle(metric, copy),
  }),
  figure: (metric) => figureName(metric, copy),
};

export const readOf = (
  rows: readonly BusinessRow[],
  context: Partial<GuidedContext> = {},
): EventRead => ({
  eventKey: "custom:business",
  fields: fieldsOf(rows),
  open: false,
  context: {
    visitors: "none",
    sessions: "none",
    pages: false,
    twins: [],
    records: rows.length,
    ...context,
  },
});

export const planOf = (
  read: EventRead,
  answers: Answers = {},
  wishes: PlanWishes = {},
) => planAnalysis({ siteId: "site-a", read, answers, wishes, text });

/** Answers questions as they come up, until none is left open. */
export function answerAll(
  read: EventRead,
  say: (question: Question) => readonly string[],
  wishes: PlanWishes = {},
): { readonly plan: AnalysisPlan; readonly answers: Answers } {
  let answers: Answers = {};
  for (let turn = 0; turn < 20; turn++) {
    const plan = planOf(read, answers, wishes);
    if (!plan.questions.length) return { plan, answers };
    answers = {
      ...answers,
      ...Object.fromEntries(
        plan.questions.map((question) => [question.id, say(question)]),
      ),
    };
  }
  throw new Error("The questions never end");
}
