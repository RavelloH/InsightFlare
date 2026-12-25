import { z } from "zod";

import { AgentValidationError } from "@/lib/agent/validation/issues";
import {
  attributionReportShape,
  attributionShape,
  hasCurrencyWithoutOrders,
} from "@/lib/api-v1/contract/dto/attribution";
import { attributionQuery } from "@/lib/attribution/results";
import {
  GOAL_FILTER_DSL_VERSION,
  GoalConfigValidationError,
  parseGoalFilter,
} from "@/lib/edge/analytics/contract";
import { assertAnalyticsFilterAccess } from "@/lib/edge/analytics/contract/filter-access";

import { assertOneRevenueCurrency } from "./revenue";

const shared = {
  ...attributionShape,
  limit: z.number().int().min(1).max(100).default(20),
};
export const attributionOptions = {
  "attribution.report": z.strictObject({
    ...shared,
    ...attributionReportShape,
  }),
  "attribution.paths": z.strictObject(shared),
};
type AttributionParams = z.output<
  (typeof attributionOptions)["attribution.paths"]
>;

interface AttributionPrincipal {
  readonly kind: "oauth" | "apiKey";
  readonly scopes: readonly string[];
}

/** A saved goal, which is a definition that not every connection may read. */
function assertSavedGoal(principal: AttributionPrincipal) {
  if (!principal.scopes.includes("analysis:read")) throw Error("denied");
}

/** What a goal can use, with the fields that this connection may read. */
function assertCondition(
  expression: string,
  principal: AttributionPrincipal,
  path: string[],
  item: string,
) {
  try {
    assertAnalyticsFilterAccess(
      parseGoalFilter({
        filterDslVersion: GOAL_FILTER_DSL_VERSION,
        filterDsl: expression,
      }),
      principal,
    );
  } catch (error) {
    throw new AgentValidationError(
      [
        {
          path,
          reason: "invalid_filter",
          suggestion:
            error instanceof GoalConfigValidationError
              ? "Use a condition about single visits or events, as for a goal, and check it with process_filter."
              : "Discover filter_field for the fields that this connection may use.",
        },
      ],
      { topic: "query", item },
    );
  }
}

/** The saved goal or the condition whose conversions are counted. */
export function goalTarget(
  { goalId, expression }: { goalId?: string; expression?: string },
  principal: AttributionPrincipal,
) {
  if ((goalId === undefined) === (expression === undefined))
    throw new AgentValidationError(
      [
        {
          path: ["params"],
          reason: "invalid_goal",
          suggestion:
            "Use either goalId from discover(resourceType=goal) or expression with a condition that is not saved.",
        },
      ],
      { topic: "query", item: "goal.summary" },
    );
  if (expression === undefined) {
    assertSavedGoal(principal);
    return { goalId };
  }
  assertCondition(
    expression,
    principal,
    ["params", "expression"],
    "goal.summary",
  );
  return { condition: expression };
}

/** The part of the query that comes from the parameters. */
export function checkedAttributionQuery(
  params: AttributionParams,
  principal: AttributionPrincipal,
) {
  const { conversion } = params;
  const help = { topic: "query", item: "attribution.report" };
  if (conversion.kind === "goal") assertSavedGoal(principal);
  if (conversion.kind === "filter")
    assertCondition(
      conversion.expression,
      principal,
      ["params", "conversion", "expression"],
      help.item,
    );
  assertOneRevenueCurrency(params, ["params"], help);
  if (hasCurrencyWithoutOrders(params))
    throw new AgentValidationError(
      [
        {
          path: ["params", params.currency ? "currency" : "convertTo"],
          reason: "currency_without_orders",
          suggestion:
            "Only the conversion purchase has amounts. Omit currency and convertTo.",
        },
      ],
      help,
    );
  return attributionQuery(params);
}
