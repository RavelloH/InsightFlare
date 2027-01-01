import {
  averageNumbers,
  countDistinctBy,
  scalarExtremum,
  sumNumbers,
} from "@/lib/analytics/calculation";
import type { ExploreStatisticSample } from "@/lib/analytics/explore-statistic-values";
import {
  ExploreStatisticInputError,
  pinExploreStatisticEdges,
} from "@/lib/analytics/explore-statistic-values";
import { resolveApiV1TimeRange } from "@/lib/api-v1/analytics/time-range";
import {
  type CanvasExploreQueryDto,
  CanvasExploreQueryDtoSchema,
} from "@/lib/api-v1/contract/dto/explore";
import {
  applyDemoFilters,
  buildDemoFactDataset,
} from "@/lib/demo/realtime/fact-builder";
import {
  decodeDemoCursor,
  DemoInvalidCursorError,
  encodeDemoCursor,
} from "@/lib/demo/realtime/pagination";
import {
  buildDemoTimeBuckets,
  findDemoTimeBucketIndex,
} from "@/lib/demo/realtime/shared";
import { integrateViews } from "@/lib/demo/realtime/site-curves";
import type { DemoVisitFact } from "@/lib/demo/realtime/types";
import {
  analyticsFilterRegistry,
  createQueryTime,
  EMPTY_FILTER_DOCUMENT,
} from "@/lib/edge/analytics/contract";
import { comparisonMetricRegistry } from "@/lib/edge/analytics/contract/comparison-metrics";
import {
  entityExploreColumns,
  orderExploreRows,
  visitExploreColumns,
} from "@/lib/edge/analytics/contract/event-explore-presentation";
import {
  entityExploreScope,
  type ExploreResult,
  type ExploreRow,
  isEntityExplore,
  type VisitExploreParams,
} from "@/lib/edge/analytics/contract/operations/explore";
import {
  type ExploreFactBrush,
  validExploreFactBrush,
  withinExploreFactBrush,
} from "@/lib/edge/analytics/contract/operations/explore-fact-brush";
import { exploreStatisticFields } from "@/lib/edge/analytics/contract/operations/explore-statistics";
import type {
  AnalyticsDomainError,
  AnalyticsResult,
} from "@/lib/edge/analytics/contract/types";
import { normalizeFilterDocument, parseFilterDsl } from "@/lib/filter-contract";
import { filterDocumentUsesAdvancedExpressions } from "@/lib/filter-contract/filter-types";

import { demoEntityRows } from "./entity-explore";
import { demoSiteEventVisits, executeDemoEventExplore } from "./event-explore";
import { demoFactLimit } from "./explore-budget";
import {
  demoNumericStatisticSample,
  demoStatisticCellBudget,
  demoStatistics,
  resolveDemoStatisticEdges,
} from "./explore-statistics";

function failure(status: number, error: AnalyticsDomainError) {
  return { status, payload: { ok: false as const, error } };
}

function invalid(path: string, code: string) {
  return failure(400, { kind: "invalid-input", issues: [{ path, code }] });
}

/** The team overview and scoreboard use the site's traffic curve. Only an
 * unfiltered view count by site and time can use that same aggregate. */
export function isTeamViewSeries(input: CanvasExploreQueryDto) {
  if (
    input.source !== "visit" ||
    input.filter ||
    !input.interval ||
    input.statistics?.length
  )
    return false;
  const fields = input.dimensions.map(({ field }) => field.field);
  const [measure] = input.measures;
  return (
    fields.length === 2 &&
    fields.includes("site") &&
    fields.includes("visitedAt") &&
    input.measures.length === 1 &&
    measure?.operation === "metric" &&
    measure.metric === "views"
  );
}

/** Sampled Demo data. No weighted population estimates or unsupported
 * request behavior disguised as exact production results. */
export function executeDemoExplore(
  sites: string | readonly string[],
  raw: unknown,
  now = Date.now(),
  factBrush?: ExploreFactBrush,
  teamCurves = false,
): { status: number; payload: AnalyticsResult<ExploreResult> } {
  const siteIds = typeof sites === "string" ? [sites] : sites;
  const parsed = CanvasExploreQueryDtoSchema.safeParse(raw);
  if (!parsed.success) return invalid("body", "invalid_explore_query");
  const { page, ...query } = parsed.data;
  if (
    factBrush &&
    (factBrush.source !== query.source || !validExploreFactBrush(factBrush))
  )
    return invalid("filter", "invalid_fact_brush");
  const limit = page?.limit ?? 50;
  const binding = [
    "demo-explore-clock-v1",
    ...siteIds,
    ...(teamCurves ? ["team-curves"] : []),
    query,
    limit,
    ...(factBrush ? [factBrush] : []),
  ];
  try {
    const token = decodeDemoCursor(
      page?.cursor,
      binding,
      (v): v is { capturedAtMs: number; cursor: string } => {
        if (!v || typeof v !== "object") return false;
        return (
          "capturedAtMs" in v &&
          typeof v.capturedAtMs === "number" &&
          Number.isSafeInteger(v.capturedAtMs) &&
          v.capturedAtMs >= 0 &&
          v.capturedAtMs <= now &&
          "cursor" in v &&
          typeof v.cursor === "string" &&
          Boolean(v.cursor)
        );
      },
    );
    const capturedAtMs = token?.capturedAtMs ?? now;
    const result = runDemoExplore(
      siteIds,
      { ...query, page: { limit, ...(token ? { cursor: token.cursor } : {}) } },
      capturedAtMs,
      factBrush,
      teamCurves && !factBrush && isTeamViewSeries(parsed.data),
    );
    if (!result.payload.ok || !result.payload.data.pagination.nextCursor)
      return result;
    const pagination = result.payload.data.pagination;
    const nextCursor = encodeDemoCursor(binding, {
      capturedAtMs,
      cursor: pagination.nextCursor,
    });
    return {
      ...result,
      payload: {
        ...result.payload,
        data: {
          ...result.payload.data,
          pagination: { ...pagination, nextCursor },
        },
      },
    };
  } catch (error) {
    if (error instanceof ExploreStatisticInputError)
      return invalid("statistics", error.issue);
    if (error instanceof DemoInvalidCursorError)
      return failure(400, { kind: "invalid-cursor", cursorKind: "explore" });
    throw error;
  }
}

function runDemoExplore(
  siteIds: readonly string[],
  input: CanvasExploreQueryDto,
  now: number,
  factBrush?: ExploreFactBrush,
  teamCurves = false,
): { status: number; payload: AnalyticsResult<ExploreResult> } {
  if (input.source === "event")
    return executeDemoEventExplore(siteIds, input, now, factBrush);
  const { timeRange, filter, comparison, page, scope, ...query } = input;
  if (filter?.type === "saved")
    return invalid("filter", "demo_saved_filter_unavailable");
  const resolved = resolveApiV1TimeRange(timeRange, now);
  const reference = comparison
    ? resolveApiV1TimeRange(
        { kind: "absolute", ...comparison.referenceTimeRange },
        now,
      )
    : undefined;
  if (!resolved || (comparison && !reference))
    return invalid("timeRange", "invalid_time_range");
  const createTime = (r: NonNullable<typeof resolved>) =>
    createQueryTime(Date.parse(r.from), Date.parse(r.to), r.timeZone, now);
  const time = createTime(resolved);
  const referenceTime = reference && createTime(reference);
  let filters = EMPTY_FILTER_DOCUMENT;
  try {
    if (filter?.type === "dsl")
      filters = parseFilterDsl(filter.expression, analyticsFilterRegistry);
    if (filter?.type === "inline")
      filters = normalizeFilterDocument(
        { version: 1, root: filter.expression },
        analyticsFilterRegistry,
      );
  } catch {
    return invalid("filter", "invalid_filter");
  }
  if (filterDocumentUsesAdvancedExpressions(filters))
    return invalid("filter", "demo_advanced_filter_unavailable");
  if (
    [
      ...query.dimensions.map((d) => d.field),
      ...query.measures.flatMap((m) => ("field" in m ? [m.field] : [])),
    ].some((f) => f.field === "utmTerm" || f.field === "utmContent")
  )
    return invalid("dimensions", "demo_utm_field_unavailable");

  // A row is a whole Session or Visitor, so conditions must select those.
  const rowScope = isEntityExplore(query)
    ? entityExploreScope(
        query.source,
        filters.root ? (scope ?? "auto") : "auto",
      )
    : (scope ?? "auto");
  if (!rowScope) return invalid("scope", "scope_narrower_than_rows");
  const columns = isEntityExplore(query)
    ? entityExploreColumns(query)
    : visitExploreColumns(query);
  const getEntityRows = (
    t: typeof time,
    requested = query.statistics,
  ): ExploreRow[] | null => {
    if (!isEntityExplore(query)) return null;
    const { startMs, endExclusiveMs } = t.range;
    if (endExclusiveMs - startMs > 90 * 86400000) return null;
    const buckets = query.interval
      ? buildDemoTimeBuckets(
          startMs,
          endExclusiveMs - 1,
          query.interval,
          t.reportingTimeZone,
        )
      : undefined;
    if (buckets && buckets.length > 1000) return null;
    const countsEvents = [
      ...query.measures.flatMap((m) =>
        m.operation === "metric" ? [] : [m.field.field],
      ),
      ...exploreStatisticFields<{ readonly field: string }>(
        query.statistics,
      ).map(({ field }) => field),
    ].includes("events");
    let scanned = 0;
    let scannedEvents = 0;
    const facts = [];
    for (const siteId of siteIds) {
      const dataset = buildDemoFactDataset(siteId, startMs, endExclusiveMs);
      scanned += dataset.visits.length;
      if (scanned > demoFactLimit()) return null;
      const eventVisits = countsEvents
        ? demoSiteEventVisits(siteId, {
            time: t,
            filters,
            scopePreference: rowScope,
          })
        : [];
      if (!eventVisits) return null;
      scannedEvents += eventVisits.length;
      if (scannedEvents > demoFactLimit()) return null;
      facts.push({
        siteId,
        visits: applyDemoFilters(dataset, {
          siteId,
          filterDocument: filters,
          scope: rowScope === "auto" ? undefined : rowScope,
          candidateRange: t.range,
          capturedAtMs: t.capturedAtMs,
          reportingTimeZone: t.reportingTimeZone,
        }).visits.filter(
          ({ startedAt }) => startedAt >= startMs && startedAt < endExclusiveMs,
        ),
        eventVisits,
      });
    }
    const rows = demoEntityRows(
      { ...query, statistics: requested } as typeof query,
      facts,
      buckets,
    );
    return rows && orderExploreRows(rows, columns, query.sort);
  };
  const getRows = (
    t: typeof time,
    brush?: ExploreFactBrush,
    requested = query.statistics,
  ): ExploreRow[] | null => {
    if (isEntityExplore(query)) return getEntityRows(t, requested);
    const { startMs, endExclusiveMs } = t.range;
    if (endExclusiveMs - startMs > 90 * 86400000) return null;
    const buckets =
      query.interval &&
      buildDemoTimeBuckets(
        startMs,
        endExclusiveMs - 1,
        query.interval,
        t.reportingTimeZone,
      );
    if (buckets && buckets.length > 1000) return null;
    if (teamCurves && buckets) {
      if (buckets.length * siteIds.length > 1000) return null;
      const rows = buckets.flatMap((bucket) =>
        siteIds.map((siteId): ExploreRow => {
          const cells = query.dimensions.map(
            ({ id, field }) =>
              [
                id,
                {
                  kind: "value" as const,
                  value: field.field === "site" ? siteId : bucket.timestampMs,
                },
              ] as const,
          );
          const views = integrateViews(
            siteId,
            Math.max(startMs, bucket.fromMs),
            Math.min(endExclusiveMs, bucket.toMs),
          );
          return {
            key: JSON.stringify(cells),
            dimensions: Object.fromEntries(cells),
            measures: { [query.measures[0]!.id]: views },
          };
        }),
      );
      return orderExploreRows(rows, columns, query.sort);
    }
    // Local IDs are identities only inside their own site.
    const siteOf = new Map<DemoVisitFact, string>();
    const bounced = new Set<string>();
    let scanned = 0;
    const candidates: DemoVisitFact[] = [];
    for (const siteId of siteIds) {
      const dataset = buildDemoFactDataset(siteId, startMs, endExclusiveMs);
      scanned += dataset.visits.length;
      if (scanned > demoFactLimit()) return null;
      for (const [id, session] of dataset.sessions)
        if (session.bounce) bounced.add(JSON.stringify([siteId, id]));
      for (const v of applyDemoFilters(dataset, {
        siteId,
        filterDocument: filters,
        scope: scope === "auto" ? undefined : scope,
        candidateRange: t.range,
        capturedAtMs: t.capturedAtMs,
        reportingTimeZone: t.reportingTimeZone,
      }).visits) {
        if (
          v.startedAt < startMs ||
          v.startedAt >= endExclusiveMs ||
          !withinExploreFactBrush(v.startedAt, brush)
        )
          continue;
        siteOf.set(v, siteId);
        candidates.push(v);
      }
    }
    const local = (v: DemoVisitFact, id: string) =>
      JSON.stringify([siteOf.get(v), id]);
    const value = (
      v: DemoVisitFact,
      f: VisitExploreParams["dimensions"][number]["field"]["field"],
    ) => {
      switch (f) {
        case "site":
          return siteOf.get(v);
        case "os":
          return v.osVersion;
        case "visitedAt": {
          if (!buckets) return v.startedAt;
          const at = findDemoTimeBucketIndex(buckets, v.startedAt);
          return at === null ? undefined : buckets[at]?.timestampMs;
        }
        case "utmTerm":
        case "utmContent":
          return undefined;
        default:
          return v[f];
      }
    };
    const groups = new Map<
      string,
      { dimensions: ExploreRow["dimensions"]; visits: DemoVisitFact[] }
    >();
    if (!query.dimensions.length)
      groups.set("[]", { dimensions: {}, visits: [] });
    for (const v of candidates) {
      const cells = query.dimensions.map(({ id, field }) => {
        const item = value(v, field.field);
        return [
          id,
          item === undefined
            ? { kind: "missing" as const }
            : { kind: "value" as const, value: item },
        ] as const;
      });
      const key = JSON.stringify(cells);
      if (!groups.has(key))
        groups.set(key, { dimensions: Object.fromEntries(cells), visits: [] });
      if (groups.size > 1000) return null;
      groups.get(key)!.visits.push(v);
    }
    if (!demoStatisticCellBudget(requested ?? [], groups.size)) return null;
    const readDuration = (visit: DemoVisitFact): ExploreStatisticSample =>
      Number.isFinite(visit.durationMs) && visit.durationMs >= 0
        ? demoNumericStatisticSample({
            kind: "value",
            value: visit.durationMs,
          })
        : { kind: "null" };
    const statistics = resolveDemoStatisticEdges<unknown, DemoVisitFact>(
      requested,
      [...groups.values()].flatMap((group) => group.visits),
      readDuration,
    );
    const result = [...groups].map(([key, group]): ExploreRow => {
      const sessions = new Set(group.visits.map((v) => local(v, v.sessionId)));
      const visitors = new Set(group.visits.map((v) => local(v, v.visitorId)));
      const durations = group.visits
        .map((v) => v.durationMs)
        .filter((v) => Number.isFinite(v) && v >= 0);
      const indicators = {
        views: group.visits.length,
        sessions: sessions.size,
        visitors: visitors.size,
        bounces: [...sessions].filter((id) => bounced.has(id)).length,
        totalDurationMs: sumNumbers(durations, "zero") ?? 0,
        durationViews: durations.length,
        events: 0,
      };
      const measures = Object.fromEntries(
        query.measures.map((m) => {
          const n =
            m.operation === "metric"
              ? comparisonMetricRegistry[m.metric].project(indicators)
              : m.operation === "count_distinct"
                ? countDistinctBy(group.visits, (v) => {
                    const k = value(v, m.field.field);
                    return k === undefined ? undefined : JSON.stringify(k);
                  })
                : m.operation === "count_present"
                  ? durations.length
                  : m.operation === "sum"
                    ? sumNumbers(durations, "null")
                    : m.operation === "avg"
                      ? averageNumbers(durations)
                      : scalarExtremum(durations, m.operation, (a, b) => a - b);
          return [m.id, n];
        }),
      );
      const stats = demoStatistics(
        statistics,
        statistics?.length
          ? [...group.visits].sort(
              (a, b) =>
                a.startedAt - b.startedAt ||
                (a.visitId < b.visitId ? -1 : a.visitId > b.visitId ? 1 : 0),
            )
          : [],
        readDuration,
      );
      return {
        key,
        dimensions: group.dimensions,
        measures: { ...measures, ...stats.measures },
        ...(stats.statistics ? { statistics: stats.statistics } : {}),
      };
    });
    return orderExploreRows(result, columns, query.sort);
  };
  const limit = page?.limit ?? 50;
  const budget = () =>
    failure(422, { kind: "query-cost-exceeded", cost: demoFactLimit() });
  const all = getRows(time, factBrush);
  const referenceRows =
    referenceTime &&
    getRows(
      referenceTime,
      undefined,
      pinExploreStatisticEdges(query.statistics, all ?? []),
    );
  if (
    !all ||
    referenceRows === null ||
    (referenceRows && Math.max(all.length, referenceRows.length) > limit)
  )
    return budget();
  const binding = [
    "demo-visit-explore",
    ...(factBrush ? [factBrush] : []),
    siteIds,
    time.range,
    time.reportingTimeZone,
    query,
    scope,
    filters,
  ];
  try {
    const cursor = decodeDemoCursor(
      page?.cursor,
      binding,
      (v): v is string => typeof v === "string",
    );
    const start =
      cursor === null ? 0 : all.findIndex((r) => r.key === cursor) + 1;
    if (cursor !== null && start === 0) throw new DemoInvalidCursorError();
    const rows = all.slice(start, start + limit);
    const hasMore = start + rows.length < all.length;
    return {
      status: 200,
      payload: {
        ok: true,
        data: {
          source: query.source,
          columns,
          rows,
          pagination: {
            limit,
            returned: rows.length,
            hasMore,
            nextCursor: hasMore
              ? encodeDemoCursor(binding, rows.at(-1)!.key)
              : null,
          },
          ...(referenceTime && referenceRows
            ? { comparison: { referenceTime, rows: referenceRows } }
            : {}),
        },
        meta: { source: "mock", time, approximateVisitors: true },
      },
    };
  } catch (error) {
    if (error instanceof ExploreStatisticInputError)
      return invalid("statistics", error.issue);
    if (error instanceof DemoInvalidCursorError)
      return failure(400, { kind: "invalid-cursor", cursorKind: "explore" });
    throw error;
  }
}
