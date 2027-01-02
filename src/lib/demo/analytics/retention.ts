import type { DemoCustomEventFact } from "@/lib/demo/realtime/events-facts";
import { createDemoSiteEventFacts } from "@/lib/demo/realtime/events-facts";
import {
  applyDemoFilters,
  buildDemoFactDataset,
  weightedVisitorCount,
} from "@/lib/demo/realtime/fact-builder";
import { parseDemoFilters, parseDemoNumber } from "@/lib/demo/realtime/filters";
import {
  buildDemoTimeBuckets,
  findDemoTimeBucketIndex,
  parseDemoTimeZone,
} from "@/lib/demo/realtime/shared";
import {
  eventKey,
  parseEventKey,
} from "@/lib/edge/analytics/contract/event-identity";
type DemoRetentionGranularity = "minute" | "hour" | "day" | "week" | "month";
function parseDemoRetentionGranularity(
  value: string | number | undefined,
): DemoRetentionGranularity {
  const normalized = String(value ?? "week")
    .trim()
    .toLowerCase();
  if (
    normalized === "minute" ||
    normalized === "hour" ||
    normalized === "day" ||
    normalized === "week" ||
    normalized === "month"
  ) {
    return normalized;
  }
  return "week";
}
/** The visitors of a period who are in no later one of their cohort. */
function lastVisitorIds(
  periods: ReadonlyMap<number, ReadonlySet<string>>,
  index: number,
  visitorIds: ReadonlySet<string>,
): string[] {
  const later = [...periods].filter(([other]) => other > index);
  return [...visitorIds].filter((id) => !later.some(([, ids]) => ids.has(id)));
}
export function generateDemoRetention(
  siteId: string,
  params: Record<string, string | number>,
): Record<string, unknown> {
  const from = parseDemoNumber(params.from, Date.now() - 30 * 24 * 3600 * 1000);
  const to = parseDemoNumber(params.to, Date.now());
  const granularity = parseDemoRetentionGranularity(params.granularity);
  const timeZone = parseDemoTimeZone(params);
  const buckets = buildDemoTimeBuckets(from, to, granularity, timeZone);
  const filters = parseDemoFilters(params);
  const dataset = buildDemoFactDataset(siteId, from, to);
  const filtered = applyDemoFilters(dataset, filters);
  const startEvent = demoRetentionEventKey(params.startEvent);
  const returnEvent = demoRetentionEventKey(params.returnEvent);
  if (startEvent || returnEvent) {
    return demoEventRetention(
      createDemoSiteEventFacts(siteId, filtered.visits, from, to),
      buckets,
      granularity,
      (ids) => weightedVisitorCount(dataset, ids),
      startEvent,
      returnEvent,
    );
  }

  const cohortByVisitor = new Map<string, number>();
  for (const visit of filtered.visits) {
    const visitorId = visit.visitorId.trim();
    if (!visitorId) continue;
    const bucket = findDemoTimeBucketIndex(buckets, visit.startedAt);
    if (bucket === null) continue;
    const current = cohortByVisitor.get(visitorId);
    if (current === undefined || bucket < current) {
      cohortByVisitor.set(visitorId, bucket);
    }
  }

  const periodsByCohort = new Map<number, Map<number, Set<string>>>();
  for (const visit of filtered.visits) {
    const visitorId = visit.visitorId.trim();
    if (!visitorId) continue;
    const cohortBucket = cohortByVisitor.get(visitorId);
    if (cohortBucket === undefined) continue;
    const visitBucket = findDemoTimeBucketIndex(buckets, visit.startedAt);
    if (visitBucket === null) continue;
    const index = Math.max(0, visitBucket - cohortBucket);
    const cohortPeriods =
      periodsByCohort.get(cohortBucket) ?? new Map<number, Set<string>>();
    const visitorSet = cohortPeriods.get(index) ?? new Set<string>();
    visitorSet.add(visitorId);
    cohortPeriods.set(index, visitorSet);
    periodsByCohort.set(cohortBucket, cohortPeriods);
  }

  const cohorts = Array.from(periodsByCohort.entries())
    .sort(([leftBucket], [rightBucket]) => leftBucket - rightBucket)
    .map(([bucket, periods]) => {
      const size = Math.max(
        0,
        Math.round(weightedVisitorCount(dataset, periods.get(0) ?? [])),
      );
      return {
        bucket: buckets[bucket]?.timestampMs ?? 0,
        size,
        periods: Array.from(periods.entries())
          .sort(([leftIndex], [rightIndex]) => leftIndex - rightIndex)
          .map(([index, visitorIds]) => {
            const visitors = Math.max(
              0,
              Math.round(weightedVisitorCount(dataset, visitorIds)),
            );
            const last = lastVisitorIds(periods, index, visitorIds);
            return {
              index,
              visitors,
              rate: size > 0 ? visitors / size : 0,
              ...(last.length
                ? {
                    lastVisitors: Math.round(
                      weightedVisitorCount(dataset, last),
                    ),
                  }
                : {}),
            };
          }),
      };
    })
    .filter((cohort) => cohort.size > 0);

  return {
    ok: true,
    granularity,
    cohorts,
  };
}

function demoRetentionEventKey(
  value: string | number | undefined,
): string | undefined {
  return typeof value === "string" && parseEventKey(value) ? value : undefined;
}

/** Event cohorts, matching the D1 provider: first start event joins, later return events count. */
function demoEventRetention(
  events: readonly DemoCustomEventFact[],
  buckets: ReturnType<typeof buildDemoTimeBuckets>,
  granularity: DemoRetentionGranularity,
  weight: (visitorIds: Iterable<string>) => number,
  startEvent: string | undefined,
  returnEvent: string | undefined,
): Record<string, unknown> {
  const located = events.flatMap((event) => {
    const visitorId = event.visit.visitorId.trim();
    const bucket = findDemoTimeBucketIndex(buckets, event.occurredAt);
    if (!visitorId || bucket === null) return [];
    return [
      { visitorId, bucket, key: eventKey(event.eventName, !!event.system) },
    ];
  });

  const cohortByVisitor = new Map<string, number>();
  for (const { visitorId, bucket, key } of located) {
    if (startEvent && key !== startEvent) continue;
    const current = cohortByVisitor.get(visitorId);
    if (current === undefined || bucket < current)
      cohortByVisitor.set(visitorId, bucket);
  }

  const membersByCohort = new Map<number, Set<string>>();
  for (const [visitorId, cohortBucket] of cohortByVisitor) {
    const members = membersByCohort.get(cohortBucket) ?? new Set<string>();
    members.add(visitorId);
    membersByCohort.set(cohortBucket, members);
  }

  const periodsByCohort = new Map<number, Map<number, Set<string>>>();
  for (const { visitorId, bucket, key } of located) {
    if (returnEvent && key !== returnEvent) continue;
    const cohortBucket = cohortByVisitor.get(visitorId);
    if (cohortBucket === undefined || bucket < cohortBucket) continue;
    const periods =
      periodsByCohort.get(cohortBucket) ?? new Map<number, Set<string>>();
    const visitors = periods.get(bucket - cohortBucket) ?? new Set<string>();
    visitors.add(visitorId);
    periods.set(bucket - cohortBucket, visitors);
    periodsByCohort.set(cohortBucket, periods);
  }

  const cohorts = Array.from(membersByCohort.entries())
    .sort(([left], [right]) => left - right)
    .map(([bucket, members]) => {
      const size = Math.max(0, Math.round(weight(members)));
      return {
        bucket: buckets[bucket]?.timestampMs ?? 0,
        size,
        periods: Array.from(periodsByCohort.get(bucket)?.entries() ?? [])
          .sort(([left], [right]) => left - right)
          .map(([index, visitorIds]) => {
            const visitors = Math.max(0, Math.round(weight(visitorIds)));
            const last = lastVisitorIds(
              periodsByCohort.get(bucket)!,
              index,
              visitorIds,
            );
            return {
              index,
              visitors,
              rate: size > 0 ? visitors / size : 0,
              ...(last.length
                ? { lastVisitors: Math.round(weight(last)) }
                : {}),
            };
          }),
      };
    })
    .filter((cohort) => cohort.size > 0);

  return { ok: true, granularity, cohorts };
}
