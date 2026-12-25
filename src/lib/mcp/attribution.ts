import { z } from "zod";

import { AgentValidationError } from "@/lib/agent/validation/issues";
import type {
  AttributionPathReport,
  PathBucket,
} from "@/lib/attribution/paths";
import {
  ATTRIBUTION_COUNTINGS,
  ATTRIBUTION_DIMENSIONS,
  ATTRIBUTION_LOOKBACKS,
  ATTRIBUTION_MODELS,
  type AttributionConversion,
  type AttributionCredit,
  type AttributionModel,
  type AttributionReport,
  type AttributionRow,
  DEFAULT_ATTRIBUTION_COUNTING,
  DEFAULT_ATTRIBUTION_LOOKBACK,
} from "@/lib/attribution/report";
import {
  GOAL_FILTER_DSL_VERSION,
  GoalConfigValidationError,
  parseGoalFilter,
} from "@/lib/edge/analytics/contract";
import { eventTargetFromKey } from "@/lib/edge/analytics/contract/event-identity";
import { assertAnalyticsFilterAccess } from "@/lib/edge/analytics/contract/filter-access";

const conversion = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("purchase"),
    includeRenewals: z.boolean().default(false),
  }),
  z.strictObject({
    kind: z.literal("event"),
    eventKey: z
      .string()
      .max(200)
      .refine((key) => Boolean(eventTargetFromKey(key)), "invalid event key"),
  }),
  z.strictObject({
    kind: z.literal("page"),
    path: z.string().startsWith("/").max(2048),
  }),
  z.strictObject({
    kind: z.literal("goal"),
    goalId: z.string().min(1).max(120),
  }),
  z.strictObject({
    kind: z.literal("filter"),
    expression: z.string().trim().min(1).max(16_384),
  }),
]);

const shared = {
  conversion,
  dimension: z.enum(ATTRIBUTION_DIMENSIONS).default("channel"),
  counting: z.enum(ATTRIBUTION_COUNTINGS).default(DEFAULT_ATTRIBUTION_COUNTING),
  lookbackDays: z
    .literal([...ATTRIBUTION_LOOKBACKS])
    .default(DEFAULT_ATTRIBUTION_LOOKBACK),
  limit: z.number().int().min(1).max(100).default(20),
};
export const attributionOptions = {
  "attribution.report": z.strictObject({
    ...shared,
    models: z
      .array(z.enum(ATTRIBUTION_MODELS))
      .min(1)
      .max(ATTRIBUTION_MODELS.length)
      .refine(
        (models) => new Set(models).size === models.length,
        "duplicate models",
      )
      .default([ATTRIBUTION_MODELS[0]]),
    creditedTo: z
      .strictObject({
        dimension: z.enum(ATTRIBUTION_DIMENSIONS),
        value: z.string().max(4000),
      })
      .optional(),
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

function conversionOf(
  input: AttributionParams["conversion"],
  principal: AttributionPrincipal,
): AttributionConversion {
  if (input.kind === "purchase") return { kind: input.kind };
  if (input.kind === "goal") assertSavedGoal(principal);
  if (input.kind !== "filter") return input;
  assertCondition(
    input.expression,
    principal,
    ["params", "conversion", "expression"],
    "attribution.report",
  );
  return { kind: "filter", filterDsl: input.expression };
}

/** The part of the query that comes from the parameters. */
export const attributionQuery = (
  params: AttributionParams,
  principal: AttributionPrincipal,
) => ({
  conversion: conversionOf(params.conversion, principal),
  dimension: params.dimension,
  counting: params.counting,
  lookbackDays: params.lookbackDays,
  renewals:
    params.conversion.kind === "purchase" && params.conversion.includeRenewals,
  limit: params.limit,
});

const amounts = (
  purchases: boolean,
  {
    grossMinor,
    refundsMinor,
    netMinor,
  }: Omit<AttributionCredit, "conversions">,
) => (purchases ? { grossMinor, refundsMinor, netMinor } : {});

const currencyOf = (group: {
  readonly currency: string | null;
  readonly exponent: number | null;
}) =>
  group.currency === null
    ? {}
    : { currency: group.currency, exponent: group.exponent };

/** Only the chosen models, and amounts only for orders. */
export function projectAttributionReport(
  { groups, reporting, trend }: AttributionReport,
  models: readonly AttributionModel[],
) {
  const visitors = trend?.visitors ?? null;
  return {
    visitors,
    reporting,
    groups: groups.map((group) => {
      const purchases = group.currency !== null;
      const credits = (row: AttributionRow) =>
        Object.fromEntries(
          models.map((model) => [
            model,
            {
              conversions: row.models[model].conversions,
              ...amounts(purchases, row.models[model]),
            },
          ]),
        );
      const size = (row: AttributionRow) => row.models[models[0]!].conversions;
      const unattributed = group.items.find(({ value }) => value === null);
      return {
        ...currencyOf(group),
        conversions: group.conversions,
        convertedVisitors: group.visitors,
        conversionRate: visitors ? group.visitors / visitors : null,
        attributed: group.attributed,
        ...amounts(purchases, group),
        averageSessions: group.averageTouches,
        averageDelayMs: group.averageDelayMs,
        items: group.items
          .filter(
            (row) =>
              row.value !== null &&
              models.some((model) => row.models[model].conversions),
          )
          .sort((a, b) => size(b) - size(a))
          .map((row) => ({ value: row.value, credits: credits(row) })),
        other: group.other && {
          values: group.other.values,
          credits: credits(group.other),
        },
        unattributed: unattributed ? { credits: credits(unattributed) } : null,
      };
    }),
  };
}

export function projectAttributionPaths({
  groups,
  reporting,
}: AttributionPathReport) {
  return {
    reporting,
    groups: groups.map((group) => {
      const result = (
        path: AttributionCredit & { readonly averageDelayMs: number | null },
      ) => ({
        conversions: path.conversions,
        ...amounts(group.currency !== null, path),
        averageDelayMs: path.averageDelayMs,
      });
      return {
        ...currencyOf(group),
        conversions: group.conversions,
        attributed: group.attributed,
        paths: group.paths.map((path) => ({
          steps: path.steps,
          earlier: path.earlier,
          ...result(path),
        })),
        other: group.other && {
          paths: group.other.paths,
          ...result(group.other),
        },
        sessions: group.sessions,
        delays: group.delays.map(({ from, to, conversions }: PathBucket) => ({
          fromMs: from,
          toMs: to,
          conversions,
        })),
      };
    }),
  };
}
