import { z } from "zod";

import { formatAttributionMatch } from "@/lib/attribution/report";
import { attributionQuery } from "@/lib/attribution/results";
import type {
  DashboardCardV2,
  DashboardConfigV2,
} from "@/lib/custom-dashboards/contract/config-v2";
import {
  CATEGORY_DIMENSIONS,
  isCategoryDimension,
} from "@/lib/custom-dashboards/query/category";
import {
  type CanvasDomainRead,
  isCanvasDomainOperation,
  parseDomainRequest,
  projectCanvasAttribution,
  projectCanvasRevenue,
  projectCanvasRevenueBreakdown,
  projectCanvasSessionPaths,
} from "@/lib/custom-dashboards/server/canvas-domain";
import {
  type CanvasCardReadOptions,
  type DashboardQueryInput,
  readCanvasCardData,
} from "@/lib/custom-dashboards/server/card-data";
import { generateDemoOverview } from "@/lib/demo/analytics/overview";
import { generateDemoPerformance } from "@/lib/demo/analytics/performance";
import { generateDemoRetention } from "@/lib/demo/analytics/retention";
import { DEMO_SITE_PROFILES } from "@/lib/demo/data/site-profiles";
import { generateDemoAttributionReport } from "@/lib/demo/realtime/attribution";
import {
  generateDemoEventsSummary,
  generateDemoEventsTrend,
  generateDemoEventTypes,
} from "@/lib/demo/realtime/events";
import { buildDemoFactDataset } from "@/lib/demo/realtime/fact-builder";
import { parseDemoInterval } from "@/lib/demo/realtime/filters";
import { generateDemoFunnels } from "@/lib/demo/realtime/funnels";
import { generateDemoGoals } from "@/lib/demo/realtime/goals";
import {
  generateDemoRevenueCurrencyBreakdown,
  generateDemoRevenueReport,
} from "@/lib/demo/realtime/revenue";
import { generateDemoSessionPaths } from "@/lib/demo/realtime/session-paths";
import { buildDemoTimeBuckets } from "@/lib/demo/realtime/shared";
import { computeMetrics } from "@/lib/demo/realtime/site-curves";
import { generateDemoTeamDashboard } from "@/lib/demo/realtime/team-dashboard";
import { demoRequest } from "@/lib/demo/runtime";
import {
  createQueryTime,
  type QueryResultMeta,
} from "@/lib/edge/analytics/contract";
import {
  analyticsFilterRegistry,
  parseFilterDsl,
  serializeFilterParams,
} from "@/lib/filter-contract";
import {
  buildRealtimeOnlineSeries,
  REALTIME_ONLINE_TREND_LOOKBACK_MS,
  REALTIME_ONLINE_TREND_MINUTES,
} from "@/lib/realtime/presence";
import { sessionPathParams } from "@/lib/session-paths/report";
import { sessionPathOptions } from "@/lib/session-paths/results";

import { executeDemoExplore, isTeamViewSeries } from "./explore";

const counts = z.object({
  views: z.number().finite(),
  visitors: z.number().finite(),
  sessions: z.number().finite(),
  bounces: z.number().finite(),
  totalDurationMs: z.number().finite(),
});
type Counts = z.infer<typeof counts>;
type WindowCount = Counts & { timestampMs: number };

function sumCounts(left: Counts, right: Counts): Counts {
  return {
    views: left.views + right.views,
    visitors: left.visitors + right.visitors,
    sessions: left.sessions + right.sessions,
    bounces: left.bounces + right.bounces,
    totalDurationMs: left.totalDurationMs + right.totalDurationMs,
  };
}
const emptyCounts = (): Counts => ({
  views: 0,
  visitors: 0,
  sessions: 0,
  bounces: 0,
  totalDurationMs: 0,
});

const teamCurves = z.object({
  data: z.object({
    sites: z.array(
      z.object({ id: z.string(), name: z.string(), overview: counts }),
    ),
    trend: z.array(
      z.object({
        timestampMs: z.number(),
        sites: z.array(z.object({ views: z.number(), visitors: z.number() })),
      }),
    ),
  }),
});

/**
 * Unfiltered team reads come from the same site-curve fixture as the classic
 * Team dashboard (and the V1 Demo dashboards), not from every site's fact
 * dataset: identical numbers, and milliseconds instead of seconds per read.
 */
function demoTeamCurveRead(
  query: DashboardQueryInput,
  params: Record<string, string | number>,
  meta: Record<string, unknown>,
): unknown {
  const from = Number(params.from);
  const to = Number(params.to);
  const interval = parseDemoInterval(params.interval);
  const timeZone = query.timeRange.timeZone;
  const team = teamCurves.parse(
    generateDemoTeamDashboard(query.subject.id, {
      from,
      to,
      interval,
      timeZone,
    }),
  );
  const { sites } = team.data;
  if (query.type === "overview")
    return {
      data: {
        current: sites
          .map((site) => site.overview)
          .reduce(sumCounts, emptyCounts()),
      },
      meta,
    };
  if (query.type === "team_sites") {
    const limit = z.number().int().min(1).max(20).parse(params.limit);
    return {
      data: {
        items: sites.slice(0, limit).map((site) => ({
          siteId: site.id,
          name: site.name,
          metrics: site.overview,
        })),
        pagination: { hasMore: sites.length > limit },
      },
      meta,
    };
  }
  if (query.type !== "timeseries")
    throw new Error("unsupported_demo_team_query");
  // Same buckets as the fixture's trend; it carries views and visitors only.
  const buckets = buildDemoTimeBuckets(from, to, interval, timeZone);
  return {
    data: {
      points: team.data.trend.map((point, index) => {
        const bucket = buckets[index];
        const rest = bucket
          ? sites
              .map((site) =>
                counts.parse(
                  computeMetrics(
                    site.id,
                    Math.max(from, bucket.fromMs),
                    Math.min(bucket.toMs, to),
                  ),
                ),
              )
              .reduce(sumCounts, emptyCounts())
          : emptyCounts();
        return {
          ...rest,
          timestampMs: point.timestampMs,
          views: point.sites.reduce((total, site) => total + site.views, 0),
          visitors: point.sites.reduce(
            (total, site) => total + site.visitors,
            0,
          ),
        };
      }),
    },
    meta,
  };
}

/** The classic client's URL filter parameters. Some fixtures (goals,
 * funnels) seed their synthetic figures from them, so the same filter must
 * reach them in the same form as on the V1 dashboards. */
function legacyFilterParams(expression: string): Record<string, string> {
  return Object.fromEntries(
    serializeFilterParams(
      parseFilterDsl(expression, analyticsFilterRegistry),
      analyticsFilterRegistry,
    ),
  );
}

function demoAttributionConversion(
  conversion: ReturnType<typeof attributionQuery>["conversion"],
) {
  switch (conversion.kind) {
    case "purchase":
      return "purchase";
    case "page":
      return "page:" + conversion.path;
    case "event":
      return "event:" + conversion.eventKey;
    case "goal":
      return "goal:" + conversion.goalId;
    case "filter":
      return "filter:" + conversion.filterDsl;
  }
}

function demoDomainResult<T>(
  result: { readonly data: T } | { readonly error: { readonly code: string } },
): T {
  if ("error" in result) throw new Error(result.error.code);
  return result.data;
}

function demoDomainCardRead(
  query: DashboardQueryInput,
  params: Record<string, string | number>,
  meta: QueryResultMeta,
): CanvasDomainRead {
  const read = parseDomainRequest(query);
  if (!read || query.subject.type !== "site") throw new Error("invalid_config");
  const { domain, interval, shape } = read;
  const siteId = query.subject.id;
  const common = { ...params, limit: domain.limit };
  switch (domain.kind) {
    case "revenue": {
      const options = {
        ...common,
        ...(domain.currency === undefined ? {} : { currency: domain.currency }),
        ...(domain.convertTo === undefined
          ? {}
          : { convert: domain.convertTo }),
      };
      if (shape === "category-series") {
        const result = generateDemoRevenueCurrencyBreakdown(siteId, {
          ...options,
          operation: "revenue-currency-breakdown",
          dimension: domain.dimension,
        });
        return projectCanvasRevenueBreakdown(
          demoDomainResult(result),
          read,
          meta,
        );
      }
      const result = generateDemoRevenueReport(siteId, {
        ...options,
        operation: "revenue-report",
        ...(shape === "time-series" ? { interval } : {}),
      });
      return projectCanvasRevenue(demoDomainResult(result), read, meta);
    }
    case "attribution": {
      const attribution = attributionQuery(domain);
      const result = generateDemoAttributionReport(siteId, {
        ...common,
        operation: "attribution-report",
        conversion: demoAttributionConversion(attribution.conversion),
        renewals: Number(attribution.renewals),
        dimension: attribution.dimension,
        counting: attribution.counting,
        lookback: attribution.lookbackDays,
        ...(attribution.currency === undefined
          ? {}
          : { currency: attribution.currency }),
        ...(attribution.convert === null
          ? {}
          : { convert: attribution.convert }),
        ...(shape === "time-series" ? { interval } : {}),
        ...(shape === "time-series" && domain.creditedValue !== undefined
          ? {
              credited: formatAttributionMatch({
                dimension: domain.dimension,
                value: domain.creditedValue,
              }),
            }
          : {}),
      });
      return projectCanvasAttribution(demoDomainResult(result), read, meta);
    }
    case "path": {
      const result = generateDemoSessionPaths(siteId, {
        ...common,
        operation: "session-paths",
        ...sessionPathParams(sessionPathOptions(domain)),
      });
      return projectCanvasSessionPaths(demoDomainResult(result), read, meta);
    }
  }
}

function demoFixedCardRead(query: DashboardQueryInput, nowMs: number): unknown {
  const from = Date.parse(query.timeRange.from);
  const to = Date.parse(query.timeRange.to);
  const params: Record<string, string | number> = {
    from,
    to,
    nowMs,
    timeZone: query.timeRange.timeZone,
    ...Object.fromEntries(
      Object.entries(query.params ?? {}).filter(
        (entry): entry is [string, string | number] =>
          typeof entry[1] === "string" || typeof entry[1] === "number",
      ),
    ),
    ...(query.filter
      ? {
          ...legacyFilterParams(query.filter.expression),
          __filterDsl: query.filter.expression,
          scope: query.scope ?? "auto",
        }
      : {}),
  };
  const meta = {
    source: "mock",
    approximateVisitors: true,
    interval: params.interval,
  };
  if (isCanvasDomainOperation(query.type))
    return {
      ...demoDomainCardRead(query, params, {
        time: createQueryTime(from, to, query.timeRange.timeZone, nowMs),
        source: "mock",
        approximateVisitors: true,
      }),
      demoSampled: true as const,
    };
  const overview = (siteId: string) =>
    generateDemoOverview(siteId, { ...params, siteId, includeDetail: 1 });
  if (query.subject.type === "team") {
    const sites = DEMO_SITE_PROFILES.filter(
      (site) => site.teamId === query.subject.id,
    );
    if (!sites.length) throw new Error("team_not_found");
    if (!query.filter) return demoTeamCurveRead(query, params, meta);
    if (query.type === "overview") {
      const current = sites
        .map(({ id }) => counts.parse(overview(id).data))
        .reduce(sumCounts, emptyCounts());
      return { data: { current }, meta };
    }
    if (query.type === "team_sites") {
      const limit = z.number().int().min(1).max(20).parse(params.limit);
      const items = sites.slice(0, limit).map((site) => ({
        siteId: site.id,
        name: site.name,
        metrics: counts.parse(overview(site.id).data),
      }));
      return {
        data: { items, pagination: { hasMore: sites.length > limit } },
        meta,
      };
    }
    if (query.type === "timeseries") {
      const groups = new Map<number, WindowCount>();
      for (const { id } of sites) {
        const detail = z
          .object({ data: z.array(counts.extend({ timestampMs: z.number() })) })
          .parse(overview(id).detail);
        for (const point of detail.data)
          groups.set(point.timestampMs, {
            ...sumCounts(groups.get(point.timestampMs) ?? emptyCounts(), point),
            timestampMs: point.timestampMs,
          });
      }
      return {
        data: {
          points: [...groups.values()].sort(
            (a, b) => a.timestampMs - b.timestampMs,
          ),
        },
        meta,
      };
    }
    throw new Error("unsupported_demo_team_query");
  }
  const siteId = query.subject.id;
  params.siteId = siteId;
  switch (query.type) {
    case "team_sites":
      throw new Error("unsupported_demo_site_query");
    case "overview":
      return {
        data: { current: generateDemoOverview(siteId, params).data },
        meta,
      };
    case "timeseries": {
      const detail = z
        .object({ data: z.array(z.unknown()) })
        .parse(overview(siteId).detail);
      return { data: { points: detail.data }, meta };
    }
    case "goal_summary":
      return {
        ...generateDemoGoals(siteId, {
          ...params,
          id: String(params.goalId),
          operation: "goal-summary",
        }),
        meta,
      };
    case "goal_timeseries":
      return {
        ...generateDemoGoals(siteId, {
          ...params,
          id: String(params.goalId),
          operation: "goal-timeseries",
        }),
        meta,
      };
    case "funnel":
      return {
        ...generateDemoFunnels(siteId, {
          ...params,
          id: String(params.funnelId),
        }),
        meta,
      };
    case "retention":
      return { data: generateDemoRetention(siteId, params), meta };
    case "events":
      return { data: generateDemoEventsSummary(siteId, params).summary, meta };
    case "event_trend":
      return { ...generateDemoEventsTrend(siteId, params), meta };
    case "event_types": {
      const result = z
        .object({
          data: z.object({
            items: z.array(
              z.object({
                eventKey: z.string(),
                label: z.string(),
                kind: z.string(),
                views: z.number(),
                sessions: z.number(),
                visitors: z.number(),
              }),
            ),
            pagination: z.object({ hasMore: z.boolean() }),
          }),
        })
        .parse(generateDemoEventTypes(siteId, params));
      return { data: result.data, meta };
    }
    case "performance": {
      const interval = z
        .enum(["minute", "hour", "day", "week", "month"])
        .parse(params.interval ?? "day");
      const data = generateDemoPerformance(siteId, { ...params, interval });
      if (params.mode !== "timeseries")
        return { data: { metrics: data.summaries }, meta };
      const series = z
        .record(
          z.string(),
          z.array(z.object({ timestampMs: z.number() }).passthrough()),
        )
        .parse(data.trends);
      return {
        data: {
          interval,
          series: Object.fromEntries(
            Object.entries(series).map(([key, samples]) => [
              key,
              samples.map(({ timestampMs, ...sample }) => ({
                ...sample,
                timestamp: new Date(timestampMs).toISOString(),
              })),
            ]),
          ),
        },
        meta,
      };
    }
    case "breakdown": {
      const dimension = params.dimension;
      if (!isCategoryDimension(dimension))
        throw new Error("unsupported_demo_dimension");
      const result = z
        .object({
          data: z.object({
            items: z.array(
              z.object({
                key: z.string().optional(),
                value: z.string().optional(),
                kind: z.string().optional(),
                label: z.string(),
                views: z.number(),
                sessions: z.number(),
                visitors: z.number(),
              }),
            ),
            pagination: z.object({ hasMore: z.boolean() }),
            totalViews: z.number().finite().optional(),
          }),
        })
        .parse(
          demoRequest({
            path: "/api/private/" + CATEGORY_DIMENSIONS[dimension],
            method: "GET",
            params: paramsForCategory(params, query),
          }),
        );
      return {
        data: {
          ...result.data,
          items: result.data.items.map((row) => ({
            ...row,
            key: row.key ?? row.value ?? row.label,
          })),
        },
        meta,
      };
    }
    case "realtime": {
      if (query.params?.includeOnlineTrend === true) {
        const { visits } = buildDemoFactDataset(
          siteId,
          nowMs - REALTIME_ONLINE_TREND_LOOKBACK_MS,
          nowMs,
        );
        const events = visits
          .map(({ startedAt, visitId, visitorId }) => ({
            eventAt: startedAt,
            eventType: "pageview",
            visitId,
            visitorId,
          }))
          .sort((a, b) => b.eventAt - a.eventAt);
        const points = buildRealtimeOnlineSeries(
          events,
          nowMs,
          REALTIME_ONLINE_TREND_MINUTES,
        ).map(({ timestampMs, online }) => ({ timestampMs, value: online }));
        return {
          data: {
            activeNow: points.at(-1)?.value ?? 0,
            asOf: nowMs,
            realtimeOnlineTrend: { timeZone: query.timeRange.timeZone, points },
          },
          meta,
        };
      }
      const recent = buildDemoFactDataset(siteId, from, to);
      const activeNow = new Set(
        recent.visits
          .filter((visit) => visit.startedAt >= from && visit.startedAt < to)
          .map(({ visitorId }) => visitorId),
      ).size;
      return { data: { activeNow, asOf: nowMs }, meta };
    }
  }
}

function paramsForCategory(
  params: Record<string, string | number>,
  query: DashboardQueryInput,
): Record<string, string | number> {
  return query.params?.dashboardCategory === true
    ? {
        ...params,
        strictFilters: 1,
        direction: "desc",
        ...(params.dimension === "event.name" ? { compare: "previous" } : {}),
        ...(query.params.includeTotalViews === true
          ? { includeTotalViews: 1 }
          : {}),
      }
    : params;
}

/** Demo-only, worker-safe fixture reads. No request, mutation or production access. */
export async function readDemoCanvasCardData(input: {
  readonly config: DashboardConfigV2;
  readonly card: DashboardCardV2;
  readonly timeRange?: unknown;
  readonly interval?: CanvasCardReadOptions["interval"];
  readonly reference?: CanvasCardReadOptions["reference"];
  readonly factBrush?: CanvasCardReadOptions["factBrush"];
  readonly signal?: AbortSignal;
  readonly nowMs?: number;
  readonly scheduler?: CanvasCardReadOptions["scheduler"];
}) {
  const nowMs = input.nowMs ?? Date.now();
  const result = await readCanvasCardData(input.config, input.card, {
    nowMs,
    privateDashboard: true,
    timeRange: input.timeRange,
    interval: input.interval,
    reference: input.reference,
    factBrush: input.factBrush,
    signal: input.signal,
    scheduler: input.scheduler,
    authorize: async (intent) => {
      const id =
        intent.kind === "explore" ? intent.siteId : intent.input.subject.id;
      const source =
        intent.kind === "explore" ? "site" : intent.input.subject.type;
      const present =
        source === "site"
          ? DEMO_SITE_PROFILES.some((profile) => profile.id === id)
          : DEMO_SITE_PROFILES.some((profile) => profile.teamId === id);
      return present ? ["demo-canvas-fixture", source, id] : null;
    },
    executeFixed: async (query, signal) => {
      signal.throwIfAborted();
      return demoFixedCardRead(query, nowMs);
    },
    executeExplore: async (siteId, dto, _filters, signal, factBrush) => {
      signal.throwIfAborted();
      return {
        ...executeDemoExplore([siteId], dto, nowMs, factBrush).payload,
        demoSampled: true as const,
      };
    },
    resolveScopedExplore: async (source) => {
      const siteIds =
        source.type === "team"
          ? DEMO_SITE_PROFILES.filter(
              ({ teamId }) => teamId === source.teamId,
            ).map(({ id }) => id)
          : [...source.siteIds].sort();
      const teams = new Set(
        siteIds.map(
          (id) => DEMO_SITE_PROFILES.find((site) => site.id === id)?.teamId,
        ),
      );
      if (teams.size !== 1 || teams.has(undefined)) return null;
      return {
        identity: ["demo-canvas-fixture", source.type, siteIds],
        execute: async (dto, _filters, signal, factBrush) => {
          signal.throwIfAborted();
          const curves =
            source.type === "team" && !factBrush && isTeamViewSeries(dto);
          const { payload } = executeDemoExplore(
            siteIds,
            dto,
            nowMs,
            factBrush,
            curves,
          );
          return curves ? payload : { ...payload, demoSampled: true as const };
        },
      };
    },
  });
  // Some demo providers synthesize values even for a historical date with
  // no seeded observations. Give the UI fixture an empty result with the
  // same schema so it exercises the ordinary empty-card rendering path.
  if (!/^ui-empty-(cube|fat|tall|bigCube)$/.test(input.card.id))
    return result.queries.some(
      (query) => query.status !== "error" && query.demoSampled,
    )
      ? { ...result, demoSampled: true }
      : result;
  return {
    ...result,
    datasets: result.datasets.map((dataset) => ({
      ...dataset,
      rows: [],
      totals: undefined,
    })),
    referenceDatasets: [],
  };
}
