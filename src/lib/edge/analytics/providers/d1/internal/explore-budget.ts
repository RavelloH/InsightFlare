import { AnalyticsProviderDomainError } from "@/lib/edge/analytics/application/errors";
import {
  type FilterDocument,
  type QueryTime,
  scopedFilterMetadata,
} from "@/lib/edge/analytics/contract";
import type { EventTargetInput } from "@/lib/edge/analytics/contract/event-identity";
import {
  EXPLORE_READ_LIMITS,
  type QueryLimitExceeded,
} from "@/lib/edge/analytics/contract/query-limit";
import type { Env } from "@/lib/edge/types";
import { filterDocumentUsesAdvancedExpressions } from "@/lib/filter-contract/filter-types";

import { queryD1All } from "./core";
import { usesSessionBoundaryFilter } from "./core-filters";
import {
  countExploreVisits,
  type ExploreEventReads,
  exploreEventsSql,
  exploreVisitsSql,
  measureExploreEvents,
  type Range,
} from "./explore-shared-reads";
import { eventTargetsDecideRows } from "./scoped-dataset";

const DAY_MS = 86_400_000;
const MAX_RANGE_DAYS = 90;
export const MAX_EXPLORE_GROUPS = 1_000;

/** A refusal counts on until this many times its limit, to tell the size. */
const REFUSAL_COUNT_FACTOR = 2;

/** The limits for one period of a query with these filters. */
export function exploreLimits(filters: FilterDocument | undefined) {
  if (!filters?.root) return EXPLORE_READ_LIMITS.facts;
  if (filterDocumentUsesAdvancedExpressions(filters))
    return EXPLORE_READ_LIMITS.relations;
  return filterReadsWholeEntities(filters)
    ? EXPLORE_READ_LIMITS.entities
    : EXPLORE_READ_LIMITS.facts;
}

/** Refuse a query, and say which limit it went over where that is known. */
export function refuseExplore(exceeded?: QueryLimitExceeded): never {
  throw new AnalyticsProviderDomainError({
    kind: "query-cost-exceeded",
    cost: 10_000,
    ...(exceeded ? { exceeded } : {}),
  });
}

/** The period that the statements read, which a filter may extend. */
export function exploreReadRange({ time }: { readonly time: QueryTime }) {
  const range = time.readRange ?? time.range;
  if (time.fullHistory && !time.readRange) refuseExplore();
  const width = Math.max(
    range.endExclusiveMs - range.startMs,
    time.range.endExclusiveMs - time.range.startMs,
  );
  if (width > MAX_RANGE_DAYS * DAY_MS)
    refuseExplore({
      resource: "days",
      limit: MAX_RANGE_DAYS,
      actual: Math.ceil(width / DAY_MS),
    });
  if (
    range.endExclusiveMs <= range.startMs ||
    time.range.endExclusiveMs <= time.range.startMs
  )
    refuseExplore();
  return range;
}

function refuseReference(error: unknown): never {
  if (
    error instanceof AnalyticsProviderDomainError &&
    error.domainError.kind === "query-cost-exceeded" &&
    error.domainError.exceeded
  )
    refuseExplore({ ...error.domainError.exceeded, reference: true });
  throw error;
}

/** The period that a query is compared with has the same limits. A refusal
 * says that it is the one to change. */
export function planReference<T>(plan: () => T): T {
  try {
    return plan();
  } catch (error) {
    refuseReference(error);
  }
}
export function readReference<T>(read: () => Promise<T>): Promise<T> {
  return read().catch(refuseReference);
}

/** Whether a filter takes more than the event itself and its visit. The first
 * and the last page of a session take all its visits. */
export function filterReadsWholeEntities(filters: FilterDocument): boolean {
  if (usesSessionBoundaryFilter(filters)) return true;
  const plan = scopedFilterMetadata(filters)?.plan;
  return plan ? !eventTargetsDecideRows(filters, plan) : filters.root !== null;
}

/** What a filtered read of events has to go through. */
export function exploreEventReads(
  filters: FilterDocument | undefined,
  options: {
    readonly targets?: readonly EventTargetInput[];
    /** Whether the query itself reads a property. */
    readonly properties?: boolean;
  } = {},
): ExploreEventReads {
  const plan = filters && scopedFilterMetadata(filters)?.plan;
  return {
    ...(options.targets && plan && eventTargetsDecideRows(filters, plan)
      ? { targets: options.targets }
      : {}),
    properties:
      Boolean(options.properties) ||
      (plan ? plan.requiredSources.has("payload") : Boolean(filters?.root)),
  };
}

export interface ExploreReads {
  readonly visits: boolean;
  readonly events?: ExploreEventReads;
}

/** Counts what the statements of one side are about to read, over all its
 * shards, and refuses the query before it reads too much. */
export function createExploreReadBudget(
  env: Env,
  input: {
    readonly filters?: FilterDocument;
    readonly range: Range;
    /** The period asked for, which `range` may exceed. */
    readonly report: Range;
    /** Instead of the limit that the filters set. */
    readonly visitLimit?: number;
    /** Each event is a sample of the statistics, which have this limit. */
    readonly sampleLimit?: number;
  },
  guard: () => void,
) {
  const { range, report } = input;
  const limits = exploreLimits(input.filters);
  const visitLimit = input.visitLimit ?? limits.facts;
  const eventLimit = input.sampleLimit ?? limits.facts;
  let visits = 0,
    events = 0,
    propertyValues = 0,
    propertyBytes = 0,
    shards = 0;

  /** The size of a refused read, and the start of the newest `limit`, with the
   * size of their properties. That takes an index in the order of time, which
   * there is for one site. */
  async function measure(
    { sql, bindings }: ReturnType<typeof exploreVisitsSql>,
    time: "started_at" | "occurred_at",
    limit: number,
    ordered: boolean,
    properties = false,
  ) {
    const cap = limit * REFUSAL_COUNT_FACTOR;
    const count = `SELECT count(*) AS n FROM (SELECT 1 ${sql} LIMIT ${cap})`;
    const [row] = await queryD1All<{
      n: number;
      since: number | null;
      nodes: number;
      bytes: number;
    }>(
      env,
      ordered
        ? `SELECT size.n, newest.* FROM (${count}) size, (
          SELECT CASE WHEN count(*) > ${limit} THEN min(time) END AS since,
            coalesce(sum(nodes),0) AS nodes, coalesce(sum(bytes),0) AS bytes
          FROM (SELECT ${time} AS time,
              ${properties ? "node_count AS nodes, payload_bytes AS bytes" : "0 AS nodes, 0 AS bytes"}
            ${sql} ORDER BY ${time} DESC LIMIT ${limit + 1})
        ) newest`
        : `SELECT n, NULL AS since, 0 AS nodes, 0 AS bytes FROM (${count})`,
      ordered ? [...bindings, ...bindings] : bindings,
    );
    return row;
  }

  async function refuse(
    siteIds: readonly string[],
    reads: ExploreReads,
    resource: "visits" | "events",
  ): Promise<never> {
    const counted = resource === "visits" ? visits : events;
    const limit = resource === "visits" ? visitLimit : eventLimit;
    const name =
      resource === "events" && input.sampleLimit !== undefined
        ? "samples"
        : resource;
    const beyondRange =
      range.startMs < report.startMs ||
      range.endExclusiveMs > report.endExclusiveMs;
    const partial = {
      resource: name,
      limit,
      actual: counted,
      atLeast: true,
      ...(beyondRange ? { beyondRange } : {}),
    } as const;
    // Earlier shards have used a part of the limit.
    if (shards > 1) refuseExplore(partial);
    // Both have to fit, or the next try is refused as well.
    const ordered = siteIds.length === 1 && !reads.events?.targets;
    const [visitSize, eventSize] = await Promise.all([
      reads.visits
        ? measure(
            exploreVisitsSql(siteIds, range),
            "started_at",
            visitLimit,
            ordered,
          )
        : undefined,
      reads.events
        ? measure(
            exploreEventsSql(siteIds, range, reads.events.targets),
            "occurred_at",
            eventLimit,
            ordered,
            reads.events.properties,
          )
        : undefined,
    ]);
    guard();
    const size = resource === "visits" ? visitSize : eventSize;
    if (!size) refuseExplore(partial);
    // The newest `limit` start after this one. A whole minute is easier to
    // repeat.
    const since = Math.max(visitSize?.since ?? 0, eventSize?.since ?? 0);
    const fits = Math.floor(since / 60_000 + 1) * 60_000;
    const propertiesFit =
      !eventSize ||
      (eventSize.nodes <= limits.propertyValues &&
        eventSize.bytes <= limits.propertyBytes);
    refuseExplore({
      resource: name,
      limit,
      actual: size.n,
      ...(size.n >= limit * REFUSAL_COUNT_FACTOR ? { atLeast: true } : {}),
      ...(beyondRange
        ? // The filter would look as far back from a later start.
          { beyondRange }
        : since > 0 && fits < report.endExclusiveMs && propertiesFit
          ? { fitsFromMs: fits }
          : {}),
    });
  }

  return {
    async admit(siteIds: readonly string[], reads: ExploreReads) {
      shards += 1;
      const [visitCount, eventSize] = await Promise.all([
        reads.visits ? countExploreVisits(env, siteIds, range, visitLimit) : 0,
        reads.events
          ? measureExploreEvents(env, siteIds, range, eventLimit, reads.events)
          : { n: 0, nodes: 0, bytes: 0 },
      ]);
      guard();
      if (visitCount === undefined || !eventSize) refuseExplore();
      visits += visitCount;
      events += eventSize.n;
      if (visits > visitLimit) await refuse(siteIds, reads, "visits");
      if (events > eventLimit) await refuse(siteIds, reads, "events");
      propertyValues += eventSize.nodes;
      propertyBytes += eventSize.bytes;
      for (const [resource, actual] of [
        ["propertyValues", propertyValues],
        ["propertyBytes", propertyBytes],
      ] as const)
        if (actual > limits[resource])
          refuseExplore({ resource, limit: limits[resource], actual });
      return eventSize.n;
    },
  };
}
