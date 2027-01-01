import { validateD1FunnelConfigForWrite } from "@/lib/edge/analytics/composition/d1/funnel-config";
import { queryUnsavedFunnel } from "@/lib/edge/analytics/composition/d1/funnels";
import {
  createQueryTime,
  EMPTY_FILTER_DOCUMENT,
} from "@/lib/edge/analytics/contract";
import { assertAnalyticsFilterAccess } from "@/lib/edge/analytics/contract/filter-access";
import {
  type FunnelConfigV2,
  FunnelConfigValidationError,
  MAX_FUNNEL_STEPS,
  MIN_FUNNEL_STEPS,
} from "@/lib/edge/analytics/contract/funnel-config";
import {
  GoalConfigValidationError,
  validateGoalConfigForWrite,
} from "@/lib/edge/analytics/contract/goal-config";
import type { Env } from "@/lib/edge/types";
import {
  analyticsFilterRegistry,
  parseFilterDsl,
} from "@/lib/filter-contract/index";

import { agentPrincipal } from "./access";
import { filterErrorHelp } from "./cli-help";
import {
  assertShared,
  isAboutWhole,
  usesDetails,
  WHOLE_CONDITION,
} from "./details";
import { withSystemEvents } from "./lookup";
import { type CliRange, CliUsageError } from "./ranges";

/**
 * These are read without the query core, so what the agent may filter by is
 * checked here. Never a visitor or a session, as everywhere.
 */
function documentOf(text: string, details: boolean) {
  assertShared(details, usesDetails(text));
  const document = parseFilterDsl(text, analyticsFilterRegistry);
  assertAnalyticsFilterAccess(document, agentPrincipal("", "", [], details));
  return document;
}

function explained<T>(text: string, details: boolean, read: () => T): T {
  try {
    return read();
  } catch (error) {
    if (error instanceof CliUsageError) throw error;
    const cause =
      error instanceof GoalConfigValidationError ? error.cause : error;
    throw new CliUsageError(
      `The condition ${text} does not work here. ${cause instanceof Error ? cause.message : ""}\n${filterErrorHelp(details)}`,
    );
  }
}

/** A condition for a goal or a step, as it can be saved. */
export const conditionOf = (text: string, details: boolean): string =>
  explained(text, details, () => {
    const filterDsl = withSystemEvents(text.trim());
    if (isAboutWhole(filterDsl)) throw new CliUsageError(WHOLE_CONDITION);
    documentOf(filterDsl, details);
    // Steps of funnels follow the same rules.
    return validateGoalConfigForWrite({ filterDslVersion: 1, filterDsl })
      .filterDsl;
  });

/** How many reach each step of a funnel that nobody saved. */
export async function readSteps(
  env: Env,
  siteId: string,
  { from, to }: Pick<CliRange, "from" | "to">,
  timeZone: string,
  config: FunnelConfigV2,
  filter?: { text: string; details: boolean },
) {
  const { length } = config.steps;
  if (length < MIN_FUNNEL_STEPS || length > MAX_FUNNEL_STEPS)
    throw new CliUsageError(
      `A funnel has ${MIN_FUNNEL_STEPS} to ${MAX_FUNNEL_STEPS} steps.`,
    );
  try {
    validateD1FunnelConfigForWrite(config);
  } catch (error) {
    if (!(error instanceof FunnelConfigValidationError)) throw error;
    throw new CliUsageError("These steps do not work as a funnel.");
  }
  const { steps } = await queryUnsavedFunnel(
    env,
    siteId,
    createQueryTime(from, to, timeZone, to),
    filter
      ? explained(filter.text, filter.details, () =>
          documentOf(filter.text, filter.details),
        )
      : EMPTY_FILTER_DOCUMENT,
    config,
  );
  return steps;
}
