import "@tanstack/react-start/server-only";

import type { ComparisonProviderSet } from "@/lib/edge/analytics/application/comparison-runtime";
import {
  buildCalendarBucketPlan,
  type ComparisonBreakdownQuery,
  type ComparisonProvider,
  type ComparisonQuery,
  type ComparisonRawBreakdownResult,
  type ComparisonRawMetrics,
  type ComparisonRawTrendResult,
  type ComparisonTrendQuery,
  type FilterDocument,
  type QuerySource,
  type QueryTime,
} from "@/lib/edge/analytics/contract";
import { queryComparisonListFromD1 } from "@/lib/edge/analytics/providers/d1/internal/comparison-list";
import type { QueryWindow } from "@/lib/edge/analytics/providers/d1/internal/core";
import { queryEventTotalFromD1 } from "@/lib/edge/analytics/providers/d1/internal/events-summary";
import { queryEventTotalsTrendFromD1 } from "@/lib/edge/analytics/providers/d1/internal/events-totals";
import { listTeamSites } from "@/lib/edge/analytics/providers/d1/internal/team";
import { createOverviewReader } from "@/lib/edge/analytics/providers/d1/operations/overview-reader";
import { readSiteBreakdown } from "@/lib/edge/analytics/providers/d1/operations/site-breakdown";
import type { Env } from "@/lib/edge/types";

export interface ComparisonProviderOptions {
  readonly env: Env;
  readonly siteId?: string;
  readonly teamId?: string;
  readonly allowedSiteIds?: readonly string[];
}

const EMPTY_FILTER: FilterDocument = { version: 1, root: null };

function filtersOf(time: QueryTime, filters: FilterDocument | undefined) {
  return { time, filters: filters ?? EMPTY_FILTER };
}

function windowOf(time: QueryTime): QueryWindow {
  return {
    startMs: time.range.startMs,
    endExclusiveMs: time.range.endExclusiveMs,
    nowMs: time.capturedAtMs,
    timeZone: time.reportingTimeZone,
  };
}

function sourceOf(values: readonly QuerySource[]): QuerySource {
  if (values.length === 0) return "raw";
  return values.every((value) => value === values[0]) ? values[0]! : "mixed";
}

function emptyMetrics(): ComparisonRawMetrics {
  return {
    views: 0,
    sessions: 0,
    visitors: 0,
    bounces: 0,
    totalDurationMs: 0,
    durationViews: 0,
    events: 0,
  };
}

function siteIdsForTeam(options: ComparisonProviderOptions) {
  return listTeamSites(options.env, options.teamId!).then((sites) => {
    const allowed = options.allowedSiteIds
      ? new Set(options.allowedSiteIds)
      : null;
    return sites.filter((site) => !allowed || allowed.has(site.id));
  });
}

async function readSiteMetrics(
  options: ComparisonProviderOptions,
  time: QueryTime,
  filters: FilterDocument,
  includeEvents: boolean,
) {
  const reader = createOverviewReader(options.env, options.siteId!);
  const [overview, events] = await Promise.all([
    reader.readOverview(filtersOf(time, filters)),
    includeEvents
      ? queryEventTotalFromD1(
          options.env,
          options.siteId!,
          windowOf(time),
          filters,
        )
      : Promise.resolve(0),
  ]);
  return {
    data: { ...overview.value, events },
    source: overview.source ?? "raw",
    approximateVisitors: Boolean(overview.approximateVisitors),
  };
}

async function readTeamMetrics(
  options: ComparisonProviderOptions,
  time: QueryTime,
  filters: FilterDocument,
  includeEvents: boolean,
) {
  const sites = await siteIdsForTeam(options);
  const results = await Promise.all(
    sites.map((site) =>
      Promise.all([
        createOverviewReader(options.env, site.id).readOverview(
          filtersOf(time, filters),
        ),
        includeEvents
          ? queryEventTotalFromD1(options.env, site.id, windowOf(time), filters)
          : Promise.resolve(0),
      ]),
    ),
  );
  const data = results.reduce<ComparisonRawMetrics>(
    (total, [overview, events]) => ({
      views: total.views + overview.value.views,
      sessions: total.sessions + overview.value.sessions,
      visitors: total.visitors + overview.value.visitors,
      bounces: total.bounces + overview.value.bounces,
      totalDurationMs: total.totalDurationMs + overview.value.totalDurationMs,
      durationViews: total.durationViews + overview.value.durationViews,
      events: total.events + events,
    }),
    emptyMetrics(),
  );
  return {
    data,
    source: sourceOf(results.map(([overview]) => overview.source ?? "raw")),
    approximateVisitors: results.some(
      ([overview]) => overview.approximateVisitors,
    ),
  };
}

function completePoints(
  time: QueryTime,
  interval: ComparisonTrendQuery["interval"],
  points: readonly {
    readonly bucket: number;
    readonly timestampMs: number;
    readonly views: number;
    readonly sessions: number;
    readonly visitors: number;
    readonly bounces: number;
    readonly totalDurationMs: number;
    readonly durationViews: number;
    readonly events?: number;
  }[],
  eventsByBucket: ReadonlyMap<number, number>,
): ComparisonRawTrendResult {
  const plan = buildCalendarBucketPlan({
    range: time.range,
    granularity: interval,
    reportingTimeZone: time.reportingTimeZone,
  });
  const byBucket = new Map(points.map((point) => [point.bucket, point]));
  return {
    interval,
    points: plan.buckets.map((bucket) => {
      const point = byBucket.get(bucket.index);
      return {
        bucket: bucket.index,
        timestampMs: bucket.startMs,
        fromMs: bucket.startMs,
        toMs: bucket.endExclusiveMs,
        views: point?.views ?? 0,
        sessions: point?.sessions ?? 0,
        visitors: point?.visitors ?? 0,
        bounces: point?.bounces ?? 0,
        totalDurationMs: point?.totalDurationMs ?? 0,
        durationViews: point?.durationViews ?? 0,
        events: eventsByBucket.get(bucket.index) ?? point?.events ?? 0,
      };
    }),
  };
}

async function readSiteTrend(
  options: ComparisonProviderOptions,
  time: QueryTime,
  filters: FilterDocument,
  interval: ComparisonTrendQuery["interval"],
  includeEvents: boolean,
) {
  const reader = createOverviewReader(options.env, options.siteId!);
  const window = windowOf(time);
  const [trend, events] = await Promise.all([
    reader.readTrend({ ...filtersOf(time, filters), interval }),
    includeEvents
      ? queryEventTotalsTrendFromD1(
          options.env,
          options.siteId!,
          window,
          interval,
          filters,
        )
      : Promise.resolve([]),
  ]);
  return {
    data: completePoints(
      time,
      interval,
      trend.value,
      new Map(events.map((point) => [point.bucket, point.totalEvents])),
    ),
    source: trend.source ?? "raw",
    approximateVisitors: Boolean(trend.approximateVisitors),
  };
}

async function readTeamTrend(
  options: ComparisonProviderOptions,
  time: QueryTime,
  filters: FilterDocument,
  interval: ComparisonTrendQuery["interval"],
  includeEvents: boolean,
) {
  const sites = await siteIdsForTeam(options);
  const results = await Promise.all(
    sites.map(async (site) => {
      const reader = createOverviewReader(options.env, site.id);
      const window = windowOf(time);
      const [trend, events] = await Promise.all([
        reader.readTrend({ ...filtersOf(time, filters), interval }),
        includeEvents
          ? queryEventTotalsTrendFromD1(
              options.env,
              site.id,
              window,
              interval,
              filters,
            )
          : Promise.resolve([]),
      ]);
      return { trend, events };
    }),
  );
  const totals = new Map<
    number,
    {
      bucket: number;
      timestampMs: number;
      views: number;
      sessions: number;
      visitors: number;
      bounces: number;
      totalDurationMs: number;
      durationViews: number;
      events: number;
    }
  >();
  for (const { trend, events } of results) {
    for (const point of trend.value) {
      const current = totals.get(point.bucket) ?? {
        bucket: point.bucket,
        timestampMs: point.timestampMs,
        views: 0,
        sessions: 0,
        visitors: 0,
        bounces: 0,
        totalDurationMs: 0,
        durationViews: 0,
        events: 0,
      };
      current.views += point.views;
      current.sessions += point.sessions;
      current.visitors += point.visitors;
      current.bounces += point.bounces;
      current.totalDurationMs += point.totalDurationMs;
      current.durationViews += point.durationViews;
      totals.set(point.bucket, current);
    }
    for (const point of events) {
      const current = totals.get(point.bucket);
      if (current) current.events += point.totalEvents;
      else {
        totals.set(point.bucket, {
          bucket: point.bucket,
          timestampMs: point.timestampMs,
          views: 0,
          sessions: 0,
          visitors: 0,
          bounces: 0,
          totalDurationMs: 0,
          durationViews: 0,
          events: point.totalEvents,
        });
      }
    }
  }
  return {
    data: completePoints(time, interval, [...totals.values()], new Map()),
    source: sourceOf(results.map(({ trend }) => trend.source ?? "raw")),
    approximateVisitors: results.some(({ trend }) => trend.approximateVisitors),
  };
}

function rawBreakdownItem(item: {
  readonly key: string;
  readonly label: string;
  readonly views: number;
  readonly sessions: number;
  readonly visitors: number;
}) {
  return {
    key: item.key,
    label: item.label,
    views: item.views,
    sessions: item.sessions,
    visitors: item.visitors,
    bounces: 0,
    totalDurationMs: 0,
    durationViews: 0,
    events: 0,
  };
}

async function readBreakdownForSites(
  options: ComparisonProviderOptions,
  time: QueryTime,
  filters: FilterDocument,
  dimension: string,
): Promise<ComparisonRawBreakdownResult> {
  const sites = options.siteId
    ? [{ id: options.siteId }]
    : await siteIdsForTeam(options);
  const results = await Promise.all(
    sites.map((site) =>
      readSiteBreakdown({
        env: options.env,
        siteId: site.id,
        dimension,
        limit: 0,
        window: windowOf(time),
        filters,
      }),
    ),
  );
  const merged = new Map<string, ReturnType<typeof rawBreakdownItem>>();
  for (const result of results) {
    for (const item of result.items) {
      const previous = merged.get(item.key);
      if (!previous) merged.set(item.key, rawBreakdownItem(item));
      else {
        merged.set(item.key, {
          ...previous,
          views: previous.views + item.views,
          sessions: previous.sessions + item.sessions,
          visitors: previous.visitors + item.visitors,
        });
      }
    }
  }
  return { items: [...merged.values()], complete: true };
}

export function createComparisonProviders(options: ComparisonProviderOptions) {
  const overview: ComparisonProvider<
    ComparisonRawMetrics,
    ComparisonQuery
  > = async ({ query, comparison }) => {
    const includeEvents = comparison.metrics.includes("events");
    const result = options.siteId
      ? await readSiteMetrics(
          options,
          query.time,
          query.filters ?? EMPTY_FILTER,
          includeEvents,
        )
      : await readTeamMetrics(
          options,
          query.time,
          query.filters ?? EMPTY_FILTER,
          includeEvents,
        );
    return {
      value: result.data,
      source: result.source,
      approximateVisitors: result.approximateVisitors,
    };
  };
  const trend: ComparisonProvider<
    ComparisonRawTrendResult,
    ComparisonTrendQuery
  > = async ({ query, comparison }) => {
    const includeEvents = comparison.trendMetrics.includes("events");
    const result = options.siteId
      ? await readSiteTrend(
          options,
          query.time,
          query.filters ?? EMPTY_FILTER,
          comparison.interval,
          includeEvents,
        )
      : await readTeamTrend(
          options,
          query.time,
          query.filters ?? EMPTY_FILTER,
          comparison.interval,
          includeEvents,
        );
    return {
      value: result.data,
      source: result.source,
      approximateVisitors: result.approximateVisitors,
    };
  };
  const breakdown: ComparisonProvider<
    ComparisonRawBreakdownResult,
    ComparisonBreakdownQuery
  > = async ({ query, comparison }) => ({
    value: await readBreakdownForSites(
      options,
      query.time,
      query.filters ?? EMPTY_FILTER,
      comparison.dimension,
    ),
    source: "raw",
    approximateVisitors: false,
  });
  const side = ({ time, filters }: ComparisonBreakdownQuery["current"]) => ({
    window: windowOf(time),
    filters: filters ?? EMPTY_FILTER,
  });
  const list: ComparisonProviderSet["list"] = async (query, after) => ({
    value: await queryComparisonListFromD1(
      options.env,
      options.siteId!,
      side(query.current),
      side(query.reference),
      query,
      after,
    ),
    source: "raw",
    approximateVisitors: false,
  });
  return { overview, trend, breakdown, ...(options.siteId ? { list } : {}) };
}
