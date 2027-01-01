import {
  ExploreStatisticInputError,
  pinExploreStatisticEdges,
} from "@/lib/analytics/explore-statistic-values";
import { resolveApiV1TimeRange } from "@/lib/api-v1/analytics/time-range";
import { SiteAnalyticsQueryBaseDtoSchema } from "@/lib/api-v1/contract/dto/analytics";
import {
  buildDemoCanvasEvents,
  type DemoCanvasEvent,
} from "@/lib/demo/realtime/canvas-events";
import {
  createDemoSiteEventFacts,
  type DemoCustomEventFact,
} from "@/lib/demo/realtime/events-facts";
import { demoEventRecordPayload } from "@/lib/demo/realtime/events-payload";
import { filterDemoCustomEventsByPayload } from "@/lib/demo/realtime/events-payload-filter";
import {
  applyDemoFilters,
  buildDemoFactDataset,
} from "@/lib/demo/realtime/fact-builder";
import {
  buildCanonicalDemoFacts,
  canonicalFieldValue,
} from "@/lib/demo/realtime/fact-filters";
import { buildDemoObservationEvents } from "@/lib/demo/realtime/observation-events";
import {
  decodeDemoCursor,
  DemoInvalidCursorError,
  encodeDemoCursor,
} from "@/lib/demo/realtime/pagination";
import {
  buildDemoTimeBuckets,
  findDemoTimeBucketIndex,
} from "@/lib/demo/realtime/shared";
import type { DemoVisitFact } from "@/lib/demo/realtime/types";
import { createScopedFilterPlan } from "@/lib/edge/analytics/contract";
import {
  analyticsFilterRegistry,
  createQueryTime,
  EMPTY_FILTER_DOCUMENT,
  siteQueryContext,
} from "@/lib/edge/analytics/contract";
import {
  eventExploreColumns,
  orderEventExploreRows,
} from "@/lib/edge/analytics/contract/event-explore-presentation";
import {
  eventKey,
  eventTargetKey,
} from "@/lib/edge/analytics/contract/event-identity";
import type {
  EventExploreDimensionValue,
  EventExploreQuery,
  EventExploreResult,
  EventExploreRow,
  EventFieldRef,
} from "@/lib/edge/analytics/contract/operations/events";
import {
  CanvasExploreEventParamsSchema,
  type ExploreResult,
  normalizeExploreEventTarget,
} from "@/lib/edge/analytics/contract/operations/explore";
import {
  type ExploreFactBrush,
  withinExploreFactBrush,
} from "@/lib/edge/analytics/contract/operations/explore-fact-brush";
import type {
  AnalyticsDomainError,
  AnalyticsResult,
} from "@/lib/edge/analytics/contract/types";
import { normalizeFilterDocument, parseFilterDsl } from "@/lib/filter-contract";
import { evaluateFilterDocument } from "@/lib/filter-contract/filter-evaluator";
import { filterDocumentUsesAdvancedExpressions } from "@/lib/filter-contract/filter-types";

import { demoFactLimit } from "./explore-budget";
import {
  demoNumericStatisticSample,
  demoStatisticCellBudget,
  demoStatistics,
  demoStatisticUnits,
  demoUnitStatisticReader,
  resolveDemoStatisticEdges,
} from "./explore-statistics";

const DemoEventExploreSchema = CanvasExploreEventParamsSchema.safeExtend(
  SiteAnalyticsQueryBaseDtoSchema.shape,
);

type Fact = {
  siteId: string;
  visit?: DemoVisitFact;
  event?: DemoCustomEventFact | DemoCanvasEvent;
  /** The one value of an object, in place of the field it was reduced from. */
  reduced?: { readonly path: string; readonly value: number };
};
const missing = { kind: "missing" } as const;
const nil = { kind: "null" } as const;
const value = (v: string | number | boolean): EventExploreDimensionValue => ({
  kind: "value",
  value: v,
});
function project(
  f: Fact,
  field: EventFieldRef,
  buckets?: ReturnType<typeof buildDemoTimeBuckets>,
): EventExploreDimensionValue {
  if (field.kind === "visit") {
    if (!f.visit) return missing;
    const v = field.field === "os" ? f.visit.osVersion : f.visit[field.field];
    return v == null ? nil : value(v);
  }
  const e = f.event;
  if (!e) return missing;
  if (field.kind === "event") {
    const system = "system" in e && !!e.system;
    if (field.field === "key") return value(eventKey(e.eventName, system));
    if (field.field === "source")
      return value(e.source ?? (system ? "server" : "browser"));
    if (!buckets) return value(e.occurredAt);
    const index = findDemoTimeBucketIndex(buckets, e.occurredAt);
    return index === null ? missing : value(buckets[index]!.timestampMs);
  }
  if (f.reduced?.path === field.path && field.valueType === "number")
    return value(f.reduced.value);
  let v: unknown = "sequence" in e ? demoEventRecordPayload(e) : e.properties;
  for (const segment of field.path
    .slice(1)
    .split("/")
    .map((s) => s.replaceAll("~1", "/").replaceAll("~0", "~"))) {
    if (
      !v ||
      typeof v !== "object" ||
      !Object.prototype.hasOwnProperty.call(v, segment)
    )
      return missing;
    if (Array.isArray(v) && !/^(0|[1-9][0-9]*)$/.test(segment)) return missing;
    v = (v as Record<string, unknown>)[segment];
  }
  if (v === null) return nil;
  if (
    typeof v !== field.valueType ||
    (typeof v === "number" && !Number.isFinite(v))
  )
    throw new IncompatibleFieldError();
  if (
    new TextEncoder().encode(
      JSON.stringify({
        t:
          field.valueType === "string"
            ? 1
            : field.valueType === "number"
              ? 2
              : 3,
        v,
      }),
    ).length > 512
  )
    throw new BudgetError();
  return value(v as string | number | boolean);
}
class BudgetError extends Error {}
class IncompatibleFieldError extends Error {}
/** One site's facts, qualified before any grouping across sites. */
function siteEventFacts(
  siteId: string,
  input: Pick<
    EventExploreQuery,
    | "time"
    | "filters"
    | "scopePreference"
    | "eventTargets"
    | "factBrush"
    | "grain"
  >,
): Fact[] {
  const { range, reportingTimeZone } = input.time;
  const from = range.startMs,
    to = range.endExclusiveMs;
  if (to - from > 90 * 86400000) throw new BudgetError();
  const dataset = buildDemoFactDataset(siteId, from, to);
  const filter = {
    filterDocument: input.filters ?? EMPTY_FILTER_DOCUMENT,
    scope: input.scopePreference === "auto" ? undefined : input.scopePreference,
    siteId,
    candidateRange: range,
    reportingTimeZone,
    capturedAtMs: input.time.capturedAtMs,
  };
  const filtered = applyDemoFilters(dataset, filter);
  const events = filterDemoCustomEventsByPayload(
    createDemoSiteEventFacts(siteId, filtered.visits, from, to),
    filter,
    { allVisits: dataset.visits },
  ).filter(
    (e) =>
      e.occurredAt >= from &&
      e.occurredAt < to &&
      (!input.eventTargets ||
        input.eventTargets.some(
          (t) => eventTargetKey(t) === eventKey(e.eventName, !!e.system),
        )),
  );
  const model = [
    ...buildDemoCanvasEvents(siteId, dataset.visits, from, to),
    ...buildDemoObservationEvents(
      siteId,
      dataset.visits,
      from,
      to,
      input.eventTargets,
    ),
  ];
  const document = input.filters ?? EMPTY_FILTER_DOCUMENT;
  const modelFacts = (() => {
    if (!model.length || !document.root) return model;
    const demo = buildCanonicalDemoFacts(dataset);
    const fields = (visit: DemoVisitFact | undefined) =>
      visit
        ? Object.fromEntries(
            [...analyticsFilterRegistry.keys()].flatMap((field) => {
              const scalar = canonicalFieldValue(visit, field, demo);
              return scalar === undefined ? [] : [[field, scalar]];
            }),
          )
        : {};
    const pages = dataset.visits.map((visit) => ({
      kind: "page" as const,
      id: visit.visitId,
      time: visit.startedAt,
      visitId: visit.visitId,
      sessionId: visit.sessionId,
      visitorId: visit.visitorId,
      fields: fields(visit),
    }));
    const candidates = [
      ...createDemoSiteEventFacts(siteId, dataset.visits, from, to),
      ...model,
    ];
    if (candidates.length > demoFactLimit()) throw new BudgetError();
    const scope =
      createScopedFilterPlan(
        "explore",
        document,
        input.scopePreference ?? "auto",
      )?.scope ?? "event";
    const matching = evaluateFilterDocument(
      document,
      {
        pages,
        events: candidates.map((event) => ({
          kind: "event",
          id: event.eventId,
          time: event.occurredAt,
          visitId: event.visit?.visitId,
          sessionId: event.visit?.sessionId,
          visitorId: event.visit?.visitorId,
          fields: {
            ...fields(event.visit),
            "event.key": eventKey(
              event.eventName,
              "system" in event && !!event.system,
            ),
            "event.source":
              event.source ??
              ("system" in event && event.system ? "server" : "browser"),
            ...(!("system" in event) || !event.system
              ? { "event.name": event.eventName }
              : {}),
          },
          payload:
            "sequence" in event
              ? demoEventRecordPayload(event)
              : event.properties,
        })),
        coverageRange: range,
      },
      {
        scope,
        candidateRange: range,
        reportingTimeZone,
        capturedAtMs: input.time.capturedAtMs,
      },
    ).matchingEventIds;
    return model.filter((event) => matching.has(event.eventId));
  })();
  const matchesTarget = (event: DemoCustomEventFact | DemoCanvasEvent) =>
    !input.eventTargets ||
    input.eventTargets.some(
      (target) =>
        eventTargetKey(target) ===
        eventKey(event.eventName, "system" in event && !!event.system),
    );
  const scopedEventObservations = [
    ...events,
    ...modelFacts.filter(matchesTarget),
  ];
  if (input.factBrush) {
    // A narrow brush does not make the full scoped observation scan cheaper.
    const beforeBrush =
      input.grain === "event"
        ? scopedEventObservations.length
        : new Set(
            scopedEventObservations.flatMap((event) =>
              event.visit ? [event.visit.visitId] : [],
            ),
          ).size;
    if (beforeBrush > demoFactLimit()) throw new BudgetError();
  }
  const eventObservations = scopedEventObservations.filter((event) =>
    withinExploreFactBrush(event.occurredAt, input.factBrush),
  );
  const eventVisits = new Map(
    eventObservations.flatMap((event) =>
      event.visit ? [[event.visit.visitId, event.visit] as const] : [],
    ),
  );
  return input.grain === "event"
    ? eventObservations.map((event) => ({ event, visit: event.visit, siteId }))
    : [...eventVisits.values()].map((visit) => ({ visit, siteId }));
}
/** The Visit behind each qualifying Event of one site; null when over budget. */
export function demoSiteEventVisits(
  siteId: string,
  input: Pick<EventExploreQuery, "time" | "filters" | "scopePreference">,
): (DemoVisitFact | undefined)[] | null {
  try {
    return siteEventFacts(siteId, { ...input, grain: "event" }).map(
      ({ visit }) => visit,
    );
  } catch (error) {
    if (error instanceof BudgetError) return null;
    throw error;
  }
}
type Scalar = string | number | boolean;
type PerObject = NonNullable<EventExploreQuery["perObject"]>;
function reduceValues(
  operation: Exclude<PerObject["operation"], "last" | "first">,
  values: readonly number[],
) {
  switch (operation) {
    case "min":
      return Math.min(...values);
    case "max":
      return Math.max(...values);
    case "sum":
      return values.reduce((sum, value) => sum + value, 0);
    case "count":
      return values.length;
  }
}
function holds(
  { operator, value }: NonNullable<PerObject["having"]>,
  reduced: Scalar,
) {
  switch (operator) {
    case "eq":
      return reduced === value;
    case "gt":
      return reduced > value;
    case "gte":
      return reduced >= value;
    case "lt":
      return reduced < value;
    case "lte":
      return reduced <= value;
  }
}

/** One fact per object, as the contract of `perObject` describes. */
function factsPerObject(
  facts: readonly Fact[],
  input: EventExploreQuery,
  { by, operation, field, having }: PerObject,
  buckets?: ReturnType<typeof buildDemoTimeBuckets>,
): Fact[] {
  const keeps = operation === "last" || operation === "first";
  const objects = new Map<string, { fact: Fact; value: Scalar }[]>();
  for (const fact of facts) {
    const object =
      by.kind === "property"
        ? project(fact, by)
        : value(
            (by.kind === "visitor"
              ? fact.visit?.visitorId
              : fact.visit?.sessionId) ?? "",
          );
    const read = project(fact, field);
    if (object.kind !== "value" || object.value === "" || read.kind !== "value")
      continue;
    // Kept whole, an object has one place in each period; reduced, one in
    // every group that it has events in.
    const groups = (input.dimensions ?? [])
      .filter(
        ({ field }) =>
          !keeps || (field.kind === "event" && field.field === "occurredAt"),
      )
      .map(({ field }) => project(fact, field, buckets));
    const key = JSON.stringify([fact.siteId, object.value, groups]);
    const entries = objects.get(key) ?? [];
    objects.set(key, entries);
    entries.push({ fact, value: read.value });
  }
  return [...objects.values()].flatMap((entries) => {
    entries.sort(
      (a, b) =>
        a.fact.event!.occurredAt - b.fact.event!.occurredAt ||
        (a.fact.event!.eventId < b.fact.event!.eventId ? -1 : 1),
    );
    const { fact, value } = entries.at(operation === "last" ? -1 : 0)!;
    const reduced = keeps
      ? value
      : reduceValues(
          operation,
          entries.map((entry) => entry.value as number),
        );
    return having && !holds(having, reduced)
      ? []
      : [
          // A text or a yes that was kept is read from its own event.
          typeof reduced === "number"
            ? { ...fact, reduced: { path: field.path, value: reduced } }
            : fact,
        ];
  });
}
function rowsFor(
  siteIds: readonly string[],
  input: EventExploreQuery,
): EventExploreRow[] {
  const { range, reportingTimeZone } = input.time;
  const from = range.startMs,
    to = range.endExclusiveMs;
  const read = siteIds.flatMap((siteId) => siteEventFacts(siteId, input));
  if (read.length > demoFactLimit()) throw new BudgetError();
  const buckets = input.interval
    ? buildDemoTimeBuckets(from, to - 1, input.interval, reportingTimeZone)
    : undefined;
  if (buckets && buckets.length > 1000) throw new BudgetError();
  const facts = input.perObject
    ? factsPerObject(read, input, input.perObject, buckets)
    : read;
  const groups = new Map<
    string,
    { dimensions: Record<string, EventExploreDimensionValue>; facts: Fact[] }
  >();
  if (!input.dimensions?.length)
    groups.set("[]", { dimensions: {}, facts: [] });
  for (const f of facts) {
    const dimensions = Object.fromEntries(
      (input.dimensions ?? []).map((d) => [
        d.id,
        // What an object is grouped by is not what it was reduced to.
        project({ ...f, reduced: undefined }, d.field, buckets),
      ]),
    );
    const key = JSON.stringify(Object.values(dimensions));
    let group = groups.get(key);
    if (!group) {
      if (groups.size >= 1000) throw new BudgetError();
      group = { dimensions, facts: [] };
      groups.set(key, group);
    }
    group.facts.push(f);
  }
  if (!demoStatisticCellBudget(input.statistics ?? [], groups.size))
    throw new BudgetError();
  const rollup = input.statisticRollup;
  const unitsOf = (facts: readonly Fact[]) =>
    demoStatisticUnits(
      facts,
      rollup,
      (fact) =>
        fact.visit && JSON.stringify([fact.siteId, fact.visit.visitorId]),
    );
  const readUnit = demoUnitStatisticReader(
    rollup,
    (fact: Fact, field: EventFieldRef) =>
      demoNumericStatisticSample(project(fact, field)),
  );
  const statistics = resolveDemoStatisticEdges(
    input.statistics,
    [...groups.values()].flatMap((group) => unitsOf(group.facts)),
    readUnit,
  );
  return orderEventExploreRows(
    [...groups].map(([key, group]) => {
      const measures = Object.fromEntries(
        input.measures.map((m) => {
          if (m.operation === "count") {
            if (m.entity === "event") return [m.id, group.facts.length];
            const ids = group.facts.flatMap((f) =>
              f.visit
                ? [
                    JSON.stringify([
                      f.siteId,
                      m.entity === "visit"
                        ? f.visit.visitId
                        : m.entity === "session"
                          ? f.visit.sessionId
                          : f.visit.visitorId,
                    ]),
                  ]
                : [],
            );
            return [m.id, new Set(ids).size];
          }
          const values = group.facts
            .map((f) => project(f, m.field))
            .flatMap((v) => (v.kind === "value" ? [v.value] : []));
          if (m.operation === "count_distinct")
            return [m.id, new Set(values).size];
          const nums = values.filter((v): v is number => typeof v === "number");
          if (m.operation === "count_present") return [m.id, nums.length];
          if (!nums.length) return [m.id, null];
          if (
            m.operation === "sum" &&
            m.field.path === "/amountMinor" &&
            nums.every(Number.isSafeInteger)
          )
            return [m.id, nums.reduce((s, n) => s + BigInt(n), 0n).toString()];
          const sum = nums.reduce((s, n) => s + n, 0);
          const n =
            m.operation === "sum"
              ? sum
              : m.operation === "avg"
                ? sum / nums.length
                : m.operation === "min"
                  ? Math.min(...nums)
                  : Math.max(...nums);
          return [m.id, String(n)];
        }),
      );
      const stats = demoStatistics(
        statistics,
        statistics?.length
          ? unitsOf(
              [...group.facts].sort((a, b) => {
                const delta =
                  (a.event?.occurredAt ?? a.visit?.startedAt ?? 0) -
                  (b.event?.occurredAt ?? b.visit?.startedAt ?? 0);
                const left = a.event?.eventId ?? a.visit?.visitId ?? "";
                const right = b.event?.eventId ?? b.visit?.visitId ?? "";
                return delta || (left < right ? -1 : left > right ? 1 : 0);
              }),
            )
          : [],
        readUnit,
      );
      return {
        key,
        dimensions: group.dimensions,
        measures: { ...measures, ...stats.measures },
        ...(stats.statistics ? { statistics: stats.statistics } : {}),
      };
    }),
    input,
  );
}
function failure(status: number, error: AnalyticsDomainError) {
  return { status, payload: { ok: false as const, error } };
}
function invalid(path: string, code: string) {
  return failure(400, { kind: "invalid-input", issues: [{ path, code }] });
}
/** Deterministic sampled fixture only. No production database or signing secret.
 * Source mock is explicit; unsupported advanced filters fail rather than invent
 * exact production semantics. */
export function executeDemoEventExplore(
  sites: string | readonly string[],
  raw: unknown,
  now = Date.now(),
  factBrush?: ExploreFactBrush,
): { status: number; payload: AnalyticsResult<ExploreResult> } {
  const siteIds = typeof sites === "string" ? [sites] : sites;
  const parsed = DemoEventExploreSchema.safeParse(raw);
  if (!parsed.success) return invalid("body", "invalid_event_query");
  const {
    timeRange,
    filter,
    scope,
    page,
    comparison,
    source: _source,
    eventTargets,
    ...params
  } = parsed.data;
  let filters = EMPTY_FILTER_DOCUMENT;
  try {
    if (filter?.type === "saved")
      return invalid("filter", "resolve_saved_filter_in_authorized_context");
    if (filter?.type === "inline")
      filters = normalizeFilterDocument(
        { version: 1, root: filter.expression },
        analyticsFilterRegistry,
      );
    if (filter?.type === "dsl")
      filters = parseFilterDsl(filter.expression, analyticsFilterRegistry);
  } catch {
    return invalid("filter", "invalid_filter");
  }
  if (filterDocumentUsesAdvancedExpressions(filters))
    return invalid("filter", "demo_advanced_filter_unavailable");
  const resolved = resolveApiV1TimeRange(timeRange, now);
  const reference = comparison
    ? resolveApiV1TimeRange(
        { kind: "absolute", ...comparison.referenceTimeRange },
        now,
      )
    : undefined;
  if (!resolved || (comparison && !reference))
    return invalid("timeRange", "invalid_time_range");
  const time = createQueryTime(
    Date.parse(resolved.from),
    Date.parse(resolved.to),
    resolved.timeZone,
    now,
  );
  const input: EventExploreQuery = {
    ...params,
    eventTargets: eventTargets?.flatMap((t) => {
      const target = normalizeExploreEventTarget(t);
      return target === null ? [] : [target];
    }),
    context: siteQueryContext(siteIds[0] ?? "", "private-dashboard"),
    filters,
    scopePreference: scope ?? "auto",
    factBrush,
    time,
  };
  const binding = [
    "demo-explore-v1",
    siteIds,
    time.range,
    time.reportingTimeZone,
    params,
    input.eventTargets,
    filters,
    scope,
    ...(factBrush ? [factBrush] : []),
  ];
  const limit = page?.limit ?? 50;
  try {
    const all = rowsFor(siteIds, input);
    const cursor = decodeDemoCursor(
      page?.cursor,
      binding,
      (v): v is string => typeof v === "string",
    );
    const start =
      cursor === null ? 0 : all.findIndex((r) => r.key === cursor) + 1;
    if (cursor !== null && start === 0) throw new DemoInvalidCursorError();
    const rows = all.slice(start, start + limit),
      hasMore = start + rows.length < all.length;
    let comparisonResult: EventExploreResult["comparison"];
    if (reference) {
      const referenceTime = createQueryTime(
        Date.parse(reference.from),
        Date.parse(reference.to),
        reference.timeZone,
        now,
      );
      const referenceRows = rowsFor(siteIds, {
        ...input,
        time: referenceTime,
        factBrush: undefined,
        statistics: pinExploreStatisticEdges(input.statistics, all),
      });
      if (hasMore || referenceRows.length > limit) throw new BudgetError();
      comparisonResult = { referenceTime, rows: referenceRows };
    }
    return {
      status: 200,
      payload: {
        ok: true,
        data: {
          source: "event",
          columns: eventExploreColumns(input),
          rows,
          pagination: {
            limit,
            returned: rows.length,
            hasMore,
            nextCursor:
              hasMore && rows.length
                ? encodeDemoCursor(binding, rows.at(-1)!.key)
                : null,
          },
          ...(comparisonResult ? { comparison: comparisonResult } : {}),
        },
        meta: { source: "mock", time, approximateVisitors: true },
      },
    };
  } catch (error) {
    if (error instanceof DemoInvalidCursorError)
      return failure(400, {
        kind: "invalid-cursor",
        cursorKind: "event-explore",
      });
    if (error instanceof BudgetError)
      return failure(422, { kind: "query-cost-exceeded", cost: 10000 });
    if (error instanceof IncompatibleFieldError)
      return invalid("fields", "incompatible_or_container_field_type");
    if (error instanceof ExploreStatisticInputError)
      return invalid("statistics", error.issue);
    throw error;
  }
}
