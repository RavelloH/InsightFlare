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
const SEGMENT_LIMIT = 8;
const BREAKDOWN_FIELDS = {
  referrer: "referrerHost",
  country: "country",
  device: "deviceType",
} as const;

/** The visitors of each entry value, as the D1 provider groups them. */
function demoSegments<T extends { readonly visitorId: string }>(
  entries: readonly (T & { readonly at: number; readonly value: string })[],
): { value: string; other?: true; ids: Set<string> }[] {
  const first = new Map<string, { at: number; value: string }>();
  for (const { visitorId, at, value } of entries) {
    const current = first.get(visitorId);
    if (!current || at < current.at) first.set(visitorId, { at, value });
  }
  const groups = new Map<string, Set<string>>();
  for (const [visitorId, { value }] of first) {
    const ids = groups.get(value) ?? new Set<string>();
    ids.add(visitorId);
    groups.set(value, ids);
  }
  const sorted = [...groups].sort(
    ([a, left], [b, right]) => right.size - left.size || a.localeCompare(b),
  );
  const rest = sorted.slice(SEGMENT_LIMIT).flatMap(([, ids]) => [...ids]);
  return [
    ...sorted.slice(0, SEGMENT_LIMIT).map(([value, ids]) => ({ value, ids })),
    ...(rest.length
      ? [{ value: "", other: true as const, ids: new Set(rest) }]
      : []),
  ];
}

/** Visits of identified people, each known by their user ID alone. */
function byUser<T extends { visitorId: string; userId?: string }>(
  visits: readonly T[],
  countBy: string | number | undefined,
): T[] {
  if (countBy !== "user") return [...visits];
  return visits.flatMap((visit) =>
    visit.userId?.trim() ? [{ ...visit, visitorId: visit.userId }] : [],
  );
}

/** The visitors of one cell, as the D1 provider picks them. */
export function demoRetentionMembers(
  siteId: string,
  params: Record<string, string | number>,
): Set<string> {
  const from = parseDemoNumber(params.from, Date.now() - 30 * 24 * 3600 * 1000);
  const to = parseDemoNumber(params.to, Date.now());
  const buckets = buildDemoTimeBuckets(
    from,
    to,
    parseDemoRetentionGranularity(params.granularity),
    parseDemoTimeZone(params),
  );
  const filtered = applyDemoFilters(
    buildDemoFactDataset(siteId, from, to),
    parseDemoFilters(params),
  );
  const startEvent = demoRetentionEventKey(params.startEvent);
  const returnEvent = demoRetentionEventKey(params.returnEvent);
  const observations =
    startEvent || returnEvent
      ? createDemoSiteEventFacts(
          siteId,
          byUser(filtered.visits, params.countBy),
          from,
          to,
        ).map((event) => ({
          visitorId: event.visit.visitorId.trim(),
          at: event.occurredAt,
          key: eventKey(event.eventName, !!event.system),
        }))
      : byUser(filtered.visits, params.countBy).map((visit) => ({
          visitorId: visit.visitorId.trim(),
          at: visit.startedAt,
          key: "",
        }));
  const located = observations.flatMap((item) => {
    const bucket = findDemoTimeBucketIndex(buckets, item.at);
    return item.visitorId && bucket !== null ? [{ ...item, bucket }] : [];
  });
  const entered = new Map<string, { bucket: number; startAt: number }>();
  for (const { visitorId, at, bucket, key } of located) {
    if (startEvent && key !== startEvent) continue;
    const current = entered.get(visitorId);
    if (!current || at < current.startAt) {
      entered.set(visitorId, { bucket, startAt: at });
    }
  }
  const cohort = buckets.findIndex(
    (bucket) => bucket.timestampMs === Number(params.retentionCohort),
  );
  const target = cohort + Number(params.retentionPeriod);
  const onOrAfter = params.retentionMode === "onOrAfter";
  const returned = new Set(
    located
      .filter(({ visitorId, at, bucket, key }) => {
        const entry = entered.get(visitorId);
        return (
          entry !== undefined &&
          at >= entry.startAt &&
          (onOrAfter ? bucket >= target : bucket === target) &&
          (!returnEvent || key === returnEvent)
        );
      })
      .map(({ visitorId }) => visitorId),
  );
  const wanted = params.analysisOutcome !== "notReturned";
  const people = new Set(
    [...entered]
      .filter(
        ([id, entry]) => entry.bucket === cohort && returned.has(id) === wanted,
      )
      .map(([id]) => id),
  );
  if (params.countBy !== "user") return people;
  return new Set(
    filtered.visits
      .filter((visit) => people.has(visit.userId ?? ""))
      .map((visit) => visit.visitorId.trim()),
  );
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
  const visits = byUser(filtered.visits, params.countBy);
  const startEvent = demoRetentionEventKey(params.startEvent);
  const returnEvent = demoRetentionEventKey(params.returnEvent);
  const field =
    BREAKDOWN_FIELDS[
      String(params.breakdown ?? "") as keyof typeof BREAKDOWN_FIELDS
    ];
  const weight = (ids: Iterable<string>) => weightedVisitorCount(dataset, ids);
  const events =
    startEvent || returnEvent
      ? createDemoSiteEventFacts(siteId, visits, from, to)
      : null;
  const cohortsOf = (ids?: ReadonlySet<string>) =>
    events
      ? demoEventCohorts(
          ids
            ? events.filter((event) => ids.has(event.visit.visitorId.trim()))
            : events,
          buckets,
          weight,
          startEvent,
          returnEvent,
        )
      : demoVisitCohorts(
          ids
            ? visits.filter((visit) => ids.has(visit.visitorId.trim()))
            : visits,
          buckets,
          weight,
        );

  const entries = !field
    ? []
    : events
      ? events
          .filter(
            (event) =>
              !startEvent ||
              eventKey(event.eventName, !!event.system) === startEvent,
          )
          .map((event) => ({
            visitorId: event.visit.visitorId.trim(),
            at: event.occurredAt,
            value: String(event.visit[field] ?? ""),
          }))
      : visits.map((visit) => ({
          visitorId: visit.visitorId.trim(),
          at: visit.startedAt,
          value: String(visit[field] ?? ""),
        }));

  return {
    ok: true,
    granularity,
    cohorts: cohortsOf(),
    ...(field
      ? {
          segments: demoSegments(
            entries.filter((entry) => entry.visitorId),
          ).map(({ ids, ...segment }) => ({
            ...segment,
            cohorts: cohortsOf(ids),
          })),
        }
      : {}),
  };
}

function demoVisitCohorts(
  visits: ReturnType<typeof applyDemoFilters>["visits"],
  buckets: ReturnType<typeof buildDemoTimeBuckets>,
  weight: (visitorIds: Iterable<string>) => number,
) {
  const cohortByVisitor = new Map<string, number>();
  for (const visit of visits) {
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
  for (const visit of visits) {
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

  return Array.from(periodsByCohort.entries())
    .sort(([leftBucket], [rightBucket]) => leftBucket - rightBucket)
    .map(([bucket, periods]) => {
      const size = Math.max(0, Math.round(weight(periods.get(0) ?? [])));
      return {
        bucket: buckets[bucket]?.timestampMs ?? 0,
        size,
        periods: Array.from(periods.entries())
          .sort(([leftIndex], [rightIndex]) => leftIndex - rightIndex)
          .map(([index, visitorIds]) => {
            const visitors = Math.max(0, Math.round(weight(visitorIds)));
            const last = lastVisitorIds(periods, index, visitorIds);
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
}

function demoRetentionEventKey(
  value: string | number | undefined,
): string | undefined {
  return typeof value === "string" && parseEventKey(value) ? value : undefined;
}

/** Event cohorts, matching the D1 provider: first start event joins, later return events count. */
function demoEventCohorts(
  events: readonly DemoCustomEventFact[],
  buckets: ReturnType<typeof buildDemoTimeBuckets>,
  weight: (visitorIds: Iterable<string>) => number,
  startEvent: string | undefined,
  returnEvent: string | undefined,
) {
  const located = events.flatMap((event) => {
    const visitorId = event.visit.visitorId.trim();
    const bucket = findDemoTimeBucketIndex(buckets, event.occurredAt);
    if (!visitorId || bucket === null) return [];
    return [
      {
        visitorId,
        bucket,
        occurredAt: event.occurredAt,
        key: eventKey(event.eventName, !!event.system),
      },
    ];
  });

  const cohortByVisitor = new Map<
    string,
    { bucket: number; startAt: number }
  >();
  for (const { visitorId, bucket, occurredAt, key } of located) {
    if (startEvent && key !== startEvent) continue;
    const current = cohortByVisitor.get(visitorId);
    if (current === undefined || occurredAt < current.startAt) {
      cohortByVisitor.set(visitorId, { bucket, startAt: occurredAt });
    }
  }

  const membersByCohort = new Map<number, Set<string>>();
  for (const [visitorId, { bucket: cohortBucket }] of cohortByVisitor) {
    const members = membersByCohort.get(cohortBucket) ?? new Set<string>();
    members.add(visitorId);
    membersByCohort.set(cohortBucket, members);
  }

  const periodsByCohort = new Map<number, Map<number, Set<string>>>();
  for (const { visitorId, bucket, occurredAt, key } of located) {
    if (returnEvent && key !== returnEvent) continue;
    const cohort = cohortByVisitor.get(visitorId);
    if (
      cohort === undefined ||
      bucket < cohort.bucket ||
      occurredAt < cohort.startAt
    ) {
      continue;
    }
    const periods =
      periodsByCohort.get(cohort.bucket) ?? new Map<number, Set<string>>();
    const visitors = periods.get(bucket - cohort.bucket) ?? new Set<string>();
    visitors.add(visitorId);
    periods.set(bucket - cohort.bucket, visitors);
    periodsByCohort.set(cohort.bucket, periods);
  }

  return Array.from(membersByCohort.entries())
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
}
