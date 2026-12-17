import { z } from "zod";

import { legacyGeoPointsSchema } from "@/lib/analytics/dataset";
import type {
  DashboardCardV2,
  DashboardConfigV2,
} from "@/lib/custom-dashboards/contract/config-v2";
import {
  CATEGORY_DIMENSIONS,
  isCategoryDimension,
} from "@/lib/custom-dashboards/query/category";
import {
  type CanvasCardReadOptions,
  type DashboardQueryInput,
  readCanvasCardData,
} from "@/lib/custom-dashboards/server/card-data";
import { generateDemoOverview } from "@/lib/demo/analytics/overview";
import { generateDemoPerformance } from "@/lib/demo/analytics/performance";
import { generateDemoRetention } from "@/lib/demo/analytics/retention";
import { DEMO_SITE_PROFILES } from "@/lib/demo/data/site-profiles";
import {
  generateDemoEventsSummary,
  generateDemoEventsTrend,
  generateDemoEventTypes,
} from "@/lib/demo/realtime/events";
import { buildDemoFactDataset } from "@/lib/demo/realtime/fact-builder";
import { generateDemoFunnels } from "@/lib/demo/realtime/funnels";
import { generateDemoGoals } from "@/lib/demo/realtime/goals";
import { generateDemoGeoPoints } from "@/lib/demo/realtime/utm-overview";
import { demoRequest } from "@/lib/demo/runtime";

import { executeDemoExplore } from "./explore";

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
      ? { __filterDsl: query.filter.expression, scope: query.scope ?? "auto" }
      : {}),
  };
  const meta = {
    source: "mock",
    approximateVisitors: true,
    interval: params.interval,
  };
  const overview = (siteId: string) =>
    generateDemoOverview(siteId, { ...params, siteId, includeDetail: 1 });
  if (query.subject.type === "team") {
    const sites = DEMO_SITE_PROFILES.filter(
      (site) => site.teamId === query.subject.id,
    );
    if (!sites.length) throw new Error("team_not_found");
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
      if (query.params?.dashboardGeoPoints === true) {
        const payload = generateDemoGeoPoints(
          siteId,
          {
            ...params,
            limit: 5000,
            applyGeoFilter: 1,
          },
          true,
        );
        return {
          data: legacyGeoPointsSchema.parse({
            points: payload.data,
            countryCounts: payload.countryCounts,
          }),
          meta,
        };
      }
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
export function readDemoCanvasCardData(input: {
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
  return readCanvasCardData(input.config, input.card, {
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
      return executeDemoExplore(siteId, dto, nowMs, factBrush).payload;
    },
  });
}
