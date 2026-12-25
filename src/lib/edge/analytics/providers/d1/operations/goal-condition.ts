import {
  type FilterDocument,
  GOAL_FILTER_DSL_VERSION,
  type GoalDefinition,
  parseGoalFilter,
} from "@/lib/edge/analytics/contract";
import { queryGoalDefinition } from "@/lib/edge/analytics/providers/d1/internal/goals";
import type { Env } from "@/lib/edge/types";

/** What converts: a condition as given, or the one of a saved goal. */
export async function readGoalCondition(input: {
  readonly env: Env;
  readonly siteId: string;
  readonly goalId: string;
  readonly condition?: string;
}): Promise<{ goal: GoalDefinition | null; filter: FilterDocument } | null> {
  if (input.condition !== undefined)
    return {
      goal: null,
      filter: parseGoalFilter({
        filterDslVersion: GOAL_FILTER_DSL_VERSION,
        filterDsl: input.condition,
      }),
    };
  const goal = await queryGoalDefinition(input.env, input.siteId, input.goalId);
  return goal && { goal, filter: parseGoalFilter(goal) };
}
