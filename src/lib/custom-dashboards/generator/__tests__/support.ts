import type { DashboardLayout } from "@/lib/custom-dashboards/contract/config";
import {
  type AnalysisPlan,
  planAnalysis,
  type PlanWishes,
} from "@/lib/custom-dashboards/generator/plan";
import type { EventRead } from "@/lib/custom-dashboards/generator/profile";
import type {
  Answers,
  Question,
} from "@/lib/custom-dashboards/generator/semantics";
import { planText } from "@/lib/custom-dashboards/generator/text";
import {
  effectiveLayoutItems,
  solveLayout,
} from "@/lib/custom-dashboards/layout/solver";
import {
  type BusinessRow,
  fieldsOf,
} from "@/lib/custom-dashboards/presets/__tests__/business-events";
import type { GuidedContext } from "@/lib/custom-dashboards/presets/guided";
import { getMessages } from "@/lib/i18n/messages";

/** The empty cells at six, four and two columns. */
export const emptyCellsOf = (layout: DashboardLayout) =>
  ([6, 4, 2] as const).map((columns) => {
    const { placements, rows } = solveLayout(
      effectiveLayoutItems(layout, columns),
      columns,
    );
    return placements.reduce(
      (empty, card) => empty - card.columns * card.rows,
      rows * columns,
    );
  });

const text = planText(getMessages("en").customAnalyses.metric);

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
  days?: number,
) => planAnalysis({ siteId: "site-a", read, answers, wishes, text, days });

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
