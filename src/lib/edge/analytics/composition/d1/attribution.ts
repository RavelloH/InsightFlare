import type { AnalyticsProviderRegistry } from "@/lib/edge/analytics/application/provider-registry";
import { typedQueryProviderFor } from "@/lib/edge/analytics/application/provider-registry";
import {
  type AttributionQuery,
  EMPTY_FILTER_DOCUMENT,
  GOAL_FILTER_DSL_VERSION,
  parseGoalFilter,
} from "@/lib/edge/analytics/contract";
import { eventTargetFromKey } from "@/lib/edge/analytics/contract/event-identity";
import {
  type AttributionSource,
  queryAttributionPathsFromD1,
  queryAttributionReportFromD1,
} from "@/lib/edge/analytics/providers/d1/internal/attribution-report";
import { queryGoalDefinition } from "@/lib/edge/analytics/providers/d1/internal/goals";

import { exact, readReporting } from "./revenue";
import { type D1SiteRuntimeBindings, measured, timeWindow } from "./shared";

async function readSource(
  options: D1SiteRuntimeBindings,
  input: Omit<AttributionQuery, "interval" | "match" | "models" | "visitors">,
): Promise<AttributionSource> {
  const { conversion, counting } = input;
  if (conversion.kind === "purchase")
    return {
      kind: "purchase",
      renewals: input.renewals,
      currency: input.currency,
      ...(await readReporting(options, timeWindow(input.time), input.convert)),
    };
  if (conversion.kind === "event") {
    const target = eventTargetFromKey(conversion.eventKey);
    if (!target) throw new Error("resource-not-found");
    return { kind: "event", target, counting };
  }
  if (conversion.kind === "page") return { ...conversion, counting };
  if (conversion.kind === "filter")
    return {
      kind: "goal",
      filter: parseGoalFilter({
        filterDslVersion: GOAL_FILTER_DSL_VERSION,
        filterDsl: conversion.filterDsl,
      }),
      counting,
    };
  const goal = await queryGoalDefinition(
    options.env,
    options.siteId,
    conversion.goalId,
  );
  if (!goal) throw new Error("resource-not-found");
  return { kind: "goal", filter: parseGoalFilter(goal), counting };
}

/** Which sources the conversions of a private site are credited to. */
export function registerAttributionProviders(
  registry: AnalyticsProviderRegistry,
  options: D1SiteRuntimeBindings,
): void {
  registry.register(
    "attribution-report",
    typedQueryProviderFor("attribution-report", (input) =>
      measured("attribution-report", async () => {
        const source = await readSource(options, input);
        return exact(() =>
          queryAttributionReportFromD1(
            options.env,
            options.siteId,
            timeWindow(input.time),
            input.filters ?? EMPTY_FILTER_DOCUMENT,
            source,
            input,
          ),
        );
      }),
    ),
  );
  registry.register(
    "attribution-paths",
    typedQueryProviderFor("attribution-paths", (input) =>
      measured("attribution-paths", async () => {
        const source = await readSource(options, input);
        return exact(() =>
          queryAttributionPathsFromD1(
            options.env,
            options.siteId,
            timeWindow(input.time),
            input.filters ?? EMPTY_FILTER_DOCUMENT,
            source,
            input,
          ),
        );
      }),
    ),
  );
}
