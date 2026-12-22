export { assertAuthorizedEventTargetKnown } from "@/lib/edge/analytics/providers/d1/internal/team";
import type { EventTargetInput } from "@/lib/edge/analytics/contract/event-identity";
export {
  prepareScopedApiEventCount,
  prepareScopedApiEventHourly,
  prepareScopedApiEventSiteRanking,
} from "@/lib/edge/analytics/providers/d1/internal/events-explore";
export {
  inspectRawVisitScalar,
  preparePrivateVisitAlignment,
  prepareScopedApiVisitHourly,
  prepareScopedApiVisitSiteRanking,
  readRawObservedVisitHoursFromD1 as readPrivateStoredVisitHours,
} from "@/lib/edge/analytics/providers/d1/internal/visit-explore";

import type { EventExploreExecution } from "@/lib/edge/analytics/application/event-explore-policy";
import { requireObservedFactReadScope } from "@/lib/edge/analytics/application/query-validation";
import type { QueryContext } from "@/lib/edge/analytics/contract";
import type { SemanticSubjectDomain } from "@/lib/edge/analytics/engine/semantic/subject";
import type { SemanticTemporalDomains } from "@/lib/edge/analytics/engine/semantic/time";
import type { ObservedPagePathEquality } from "@/lib/edge/analytics/providers/d1/internal/analytics-page-session-lowering";
import type { ObservedPageEntityGrain } from "@/lib/edge/analytics/providers/d1/internal/analytics-relational-storage";
import {
  prepareObservedPageEventConversion,
  preparePrivateCanvasObservedHistogram as planPrivateHistogram,
  prepareScopedApiObservedHistogram as planApiHistogram,
  privateCanvasFactBudget,
  type PrivateCanvasFactExecution,
} from "@/lib/edge/analytics/providers/d1/internal/team";
import { createD1FunnelDefinitionResource } from "@/lib/edge/analytics/providers/d1/resources/funnels";
import { createD1GoalDefinitionResource } from "@/lib/edge/analytics/providers/d1/resources/goals";
import type { FunnelDefinitionResource } from "@/lib/edge/analytics/resources/funnels";
import type { GoalDefinitionResource } from "@/lib/edge/analytics/resources/goals";
import type { Env } from "@/lib/edge/types";

import { createD1SiteProviderRegistry } from "./d1/create-site-runtime";
import { createD1TeamProviderRegistry } from "./d1/create-team-runtime";
import { registerComparisonQueryProviders } from "./comparison-query-providers";
import { createComparisonRuntime } from "./comparison-runtime";
import type { AnalyticsReadDiagnostics } from "./query-diagnostics";
import type { AnalyticsQueryRuntime } from "./query-runtime";
import { registerSiteRealtimeProviders } from "./site-realtime-providers";
import { createSiteAnalyticsRuntime } from "./site-runtime";
import { createTeamAnalyticsRuntime } from "./team-runtime";

export interface EdgeSiteAnalyticsRuntimeOptions {
  readonly env: Env;
  readonly siteId: string;
  readonly diagnostics?: AnalyticsReadDiagnostics;
}

export interface EdgeTeamAnalyticsRuntimeOptions {
  readonly env: Env;
  readonly teamId: string;
  readonly allowedSiteIds?: readonly string[];
}

export type EdgeAnalyticsRuntime = AnalyticsQueryRuntime & {
  readonly readSiteCount: () => Promise<number>;
  readonly readAuthorizedSiteIds: () => Promise<readonly string[]>;
};
export type EdgeSiteAnalyticsRuntime = EdgeAnalyticsRuntime & {
  readonly resources: {
    readonly goals: GoalDefinitionResource;
    readonly funnels: FunnelDefinitionResource;
  };
};

/** Compose current Edge data sources before entering the source-neutral runtime. */
export function createEdgeSiteAnalyticsRuntime(
  options: EdgeSiteAnalyticsRuntimeOptions,
): EdgeSiteAnalyticsRuntime {
  const providerRegistry = createD1SiteProviderRegistry(options);
  registerSiteRealtimeProviders(providerRegistry, options);
  const comparisonRuntime = createComparisonRuntime({
    env: options.env,
    siteId: options.siteId,
  });
  registerComparisonQueryProviders(
    providerRegistry,
    comparisonRuntime,
    options.env,
  );
  return {
    ...createSiteAnalyticsRuntime(providerRegistry),
    readSiteCount: comparisonRuntime.readSiteCount,
    readAuthorizedSiteIds: comparisonRuntime.readAuthorizedSiteIds,
    resources: {
      goals: createD1GoalDefinitionResource(options.env),
      funnels: createD1FunnelDefinitionResource(options.env),
    },
  };
}

/** Compose current Edge data sources before entering the source-neutral runtime. */
export function createEdgeTeamAnalyticsRuntime(
  options: EdgeTeamAnalyticsRuntimeOptions,
): EdgeAnalyticsRuntime {
  const providerRegistry = createD1TeamProviderRegistry(options);
  const comparisonRuntime = createComparisonRuntime({
    env: options.env,
    teamId: options.teamId,
    allowedSiteIds: options.allowedSiteIds,
  });
  registerComparisonQueryProviders(
    providerRegistry,
    comparisonRuntime,
    options.env,
  );
  return {
    ...createTeamAnalyticsRuntime(providerRegistry),
    readSiteCount: comparisonRuntime.readSiteCount,
    readAuthorizedSiteIds: comparisonRuntime.readAuthorizedSiteIds,
  };
}

/** This single typed target applies only to event facts, never to the Page
 * denominator. The two hosts must establish their existing site/namespace
 * authority before calling their own composition entry point. */
export function prepareScopedApiPageEventConversion(
  env: Env,
  subject: SemanticSubjectDomain,
  context: QueryContext,
  time: SemanticTemporalDomains,
  execution: EventExploreExecution,
  target: EventTargetInput,
) {
  return prepareObservedPageEventConversion(
    env,
    requireObservedFactReadScope("api-page-event-cohort", context, subject),
    time,
    execution,
    target,
  );
}
export function preparePrivateCanvasPageEventConversion(
  env: Env,
  subject: SemanticSubjectDomain,
  context: QueryContext,
  time: SemanticTemporalDomains,
  execution: PrivateCanvasFactExecution,
  target: EventTargetInput,
  work: EventExploreExecution = execution,
) {
  const plan = prepareObservedPageEventConversion(
    env,
    requireObservedFactReadScope("private-page-event-cohort", context, subject),
    time,
    work,
    target,
  );
  privateCanvasFactBudget(execution).reserve(plan.plannedFactStatements);
  return plan;
}

/** Public callers can only plan this aggregate through the API admission. */
export function prepareScopedApiObservedHistogram<
  Grain extends ObservedPageEntityGrain,
>(
  grain: Grain,
  env: Env,
  subject: SemanticSubjectDomain,
  context: QueryContext,
  time: SemanticTemporalDomains,
  execution: EventExploreExecution,
  pageObservations?: ObservedPagePathEquality,
) {
  return planApiHistogram(
    grain,
    env,
    requireObservedFactReadScope("api-histogram", context, subject),
    time,
    execution,
    pageObservations,
  );
}

/** The private preview has its own verified authority and no qualifier. */
export function preparePrivateCanvasObservedHistogram<
  Grain extends ObservedPageEntityGrain,
>(
  grain: Grain,
  env: Env,
  subject: SemanticSubjectDomain,
  context: QueryContext,
  time: SemanticTemporalDomains,
  execution: EventExploreExecution,
  sharedExecution?: PrivateCanvasFactExecution,
) {
  const plan = planPrivateHistogram(
    grain,
    env,
    requireObservedFactReadScope("private-histogram", context, subject),
    time,
    execution,
  );
  if (sharedExecution)
    privateCanvasFactBudget(sharedExecution).reserve(
      plan.plannedFactStatements,
    );
  return plan;
}
