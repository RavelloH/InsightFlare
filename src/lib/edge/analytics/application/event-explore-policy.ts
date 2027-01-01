import type { QueryContext } from "@/lib/edge/analytics/contract";
import type { EventExploreQuery } from "@/lib/edge/analytics/contract/operations/events";
import {
  type EntityExploreQuery,
  type ExploreParams,
  isEntityExplore,
  type VisitExploreQuery,
} from "@/lib/edge/analytics/contract/operations/explore";
import { exploreStatisticFields } from "@/lib/edge/analytics/contract/operations/explore-statistics";

import { AnalyticsProviderDomainError } from "./errors";

export const EVENT_EXPLORE_DEADLINE_MS = 15_000;

/** A caller's report clock (including cursor-frozen clocks) is not the wall
 * clock used for execution limits. D1 queries already dispatched cannot
 * necessarily be interrupted, so guard each subsequent stage as well. */
export interface EventExploreExecution {
  readonly signal?: AbortSignal;
  readonly deadlineMs?: number;
  readonly now?: () => number;
}
export function guardEventExploreExecution(
  execution: EventExploreExecution = {},
) {
  if (execution.signal?.aborted)
    throw new AnalyticsProviderDomainError({ kind: "request-cancelled" });
  if (
    execution.deadlineMs !== undefined &&
    (execution.now?.() ?? Date.now()) >= execution.deadlineMs
  )
    throw new AnalyticsProviderDomainError({ kind: "deadline-exceeded" });
}

/** Shared projected-field authorization for execution and MCP dry-run.
 * Filter expression authorization remains the application/filter boundary. */
export function eventExploreProjectionDenied(
  context: QueryContext,
  input: Pick<
    EventExploreQuery,
    "dimensions" | "measures" | "statistics" | "perObject"
  >,
): "event.payload" | "event.context" | null {
  const fields = [
    // It is always reduced from a field of the payload.
    ...(input.perObject ? [input.perObject.field] : []),
    ...exploreStatisticFields(input.statistics),
    ...(input.dimensions ?? []).map((d) => d.field),
    ...input.measures.flatMap((m) =>
      m.operation === "count" ? [] : [m.field],
    ),
  ];
  if (
    fields.some((f) => f.kind === "property") &&
    (!context.policy.allowedDetails.has("event.payload") ||
      !context.policy.allowedFilters.has("event.payload"))
  )
    return "event.payload";
  const visitFilterIds = {
    pathname: "page.path",
    title: "page.title",
    hostname: "page.hostname",
    country: "geo.country",
    region: "geo.region",
    city: "geo.city",
    browser: "client.browser",
    os: "client.os",
    deviceType: "client.deviceType",
  } as const;
  if (
    fields.some(
      (f) =>
        f.kind === "visit" &&
        !context.policy.allowedFilters.has(visitFilterIds[f.field]),
    )
  )
    return "event.context";
  return null;
}

const visitFilterIds = {
  pathname: "page.path",
  title: "page.title",
  hostname: "page.hostname",
  referrerHost: "referrer.domain",
  utmSource: "utm.source",
  utmMedium: "utm.medium",
  utmCampaign: "utm.campaign",
  utmTerm: "utm.term",
  utmContent: "utm.content",
  country: "geo.country",
  region: "geo.region",
  city: "geo.city",
  browser: "client.browser",
  os: "client.os",
  deviceType: "client.deviceType",
  visitedAt: null,
  durationMs: "page.durationMs",
} as const;

export function visitExploreProjectionDenied(
  context: QueryContext,
  input: Pick<VisitExploreQuery, "dimensions" | "measures" | "statistics">,
): "visit.context" | null {
  const fields = [
    ...exploreStatisticFields(input.statistics),
    ...(input.dimensions ?? []).map((d) => d.field),
    ...input.measures.flatMap((m) =>
      m.operation === "metric" ? [] : [m.field],
    ),
  ];
  return fields.some((f) => {
    // A site key is query-subject metadata, not a Visit DSL field.
    // Keep it off the public-share surface.
    if (f.field === "site") return context.policy.audience === "public-share";
    const filterId = visitFilterIds[f.field];
    return filterId !== null && !context.policy.allowedFilters.has(filterId);
  })
    ? "visit.context"
    : null;
}

/** What each Session or Visitor value reveals about the Visits behind it.
 * Counts and activity times are report facts and carry no Visit context. */
const entityFilterIds = {
  ...visitFilterIds,
  entryPage: "page.path",
  exitPage: "page.path",
  startedAt: null,
  firstSeenAt: null,
  lastSeenAt: null,
  views: null,
  sessions: null,
  events: null,
  activeSpanMs: null,
} as const;

export function entityExploreProjectionDenied(
  context: QueryContext,
  input: Pick<EntityExploreQuery, "dimensions" | "measures" | "statistics">,
): "visit.context" | null {
  // A statistic's numbers are report facts, named in entityFilterIds as null.
  const fields = [
    ...(input.dimensions ?? []).map((d) => d.field.field),
    ...input.measures.flatMap((m) =>
      m.operation === "metric" ? [] : [m.field.field],
    ),
    ...exploreStatisticFields<{ readonly field: keyof typeof entityFilterIds }>(
      input.statistics,
    ).map((f) => f.field),
  ];
  return fields.some((field) => {
    if (field === "site") return context.policy.audience === "public-share";
    const filterId = entityFilterIds[field];
    return filterId !== null && !context.policy.allowedFilters.has(filterId);
  })
    ? "visit.context"
    : null;
}

/** Used equally by transport validation/dry runs and the bounded readers. */
export function exploreProjectionDenied(
  context: QueryContext,
  input: ExploreParams,
) {
  if (input.source === "event")
    return eventExploreProjectionDenied(context, input);
  return isEntityExplore(input)
    ? entityExploreProjectionDenied(context, input)
    : visitExploreProjectionDenied(context, input);
}
