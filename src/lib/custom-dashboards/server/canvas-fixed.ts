import { z } from "zod";

import { attributionQuery } from "@/lib/attribution/results";
import { CANVAS_CARD_BATCH_LIMIT } from "@/lib/custom-dashboards/contract/canvas-http";
import { isCategoryDimension } from "@/lib/custom-dashboards/query/category";
import { parseBindingFilter } from "@/lib/custom-dashboards/query/effective-filters";
import {
  runWithDimensionPageBatch,
  runWithEventTotalsBatch,
  runWithFunnelBatch,
  runWithGoalBatch,
} from "@/lib/edge/analytics/composition";
import {
  createEdgeSiteAnalyticsRuntime,
  createEdgeTeamAnalyticsRuntime,
} from "@/lib/edge/analytics/composition/edge-runtime";
import {
  type AnalyticsResult,
  createQueryTime,
  type QueryContext,
  type QueryInput,
  type QueryTime,
} from "@/lib/edge/analytics/contract";
import { parseEventKey } from "@/lib/edge/analytics/contract/event-identity";
import { previousComparableRange } from "@/lib/edge/analytics/contract/helpers";
import type { Env } from "@/lib/edge/types";
import {
  projectRealtimeOnlineTrend,
  REALTIME_ONLINE_TREND_LOOKBACK_MS,
} from "@/lib/realtime/presence";
import { sessionPathOptions } from "@/lib/session-paths/results";

import {
  type CanvasDomainRead,
  canvasDomainRequestAllowed,
  parseDomainRequest,
  projectCanvasAttribution,
  projectCanvasRevenue,
  projectCanvasRevenueBreakdown,
  projectCanvasSessionPaths,
} from "./canvas-domain";
import type { CanvasCardReadOptions, DashboardQueryInput } from "./card-data";

type CanvasAudience = "private-dashboard" | "api-v1";
const interval = z.enum(["minute", "hour", "day", "week", "month"]);
const resourceId = z.string().min(1).max(120);
const categoryLimit = z.number().int().min(1).max(100);
const categorySort = z.enum(["views", "sessions", "visitors"]);
const ONLINE_TREND_SNAPSHOT_LIMIT = 2000;

type Reads = readonly (() => Promise<void>)[];
interface MergedReads {
  readonly name: string;
  readonly run: (
    reads: Reads,
    signal: AbortSignal | undefined,
    audience: CanvasAudience,
  ) => Promise<unknown>;
}
const goalReads: MergedReads = {
  name: "goal",
  run: (reads, signal) => runWithGoalBatch(reads, (read) => read(), signal),
};
const eventReads: MergedReads = {
  name: "event",
  run: (reads, signal) =>
    runWithEventTotalsBatch(reads, (read) => read(), signal),
};
/** The reads that share their scan with others like them on the dashboard. */
const MERGED_READS: Partial<Record<DashboardQueryInput["type"], MergedReads>> =
  {
    goal_summary: goalReads,
    goal_timeseries: goalReads,
    events: eventReads,
    event_trend: eventReads,
    funnel: {
      name: "funnel",
      run: (reads, signal) =>
        runWithFunnelBatch(reads, (read) => read(), signal),
    },
    breakdown: {
      name: "breakdown",
      run: (reads, _signal, audience) =>
        runWithDimensionPageBatch(
          () => Promise.all(reads.map((read) => read())),
          audience,
          Math.min(reads.length, CANVAS_CARD_BATCH_LIMIT),
        ),
    },
  };

/** Fixed reads that share their scan with others of the same site. Reads of
 * other periods or filters may run together too: the batches put only those of
 * the same data into one statement. */
export function mergeCanvasFixed(
  audience: CanvasAudience,
  signal?: AbortSignal,
): NonNullable<CanvasCardReadOptions["mergeFixed"]> {
  return (query) => {
    const batch =
      query.subject.type === "site" ? MERGED_READS[query.type] : undefined;
    return (
      batch && {
        key: JSON.stringify([batch.name, query.subject.id]),
        run: (reads) => batch.run(reads, signal, audience),
      }
    );
  };
}

function unwrap<T>(result: AnalyticsResult<T>) {
  if (result.ok) return result;
  const { error } = result;
  throw new Error(
    error.kind === "internal" && error.overloaded
      ? "temporarily_unavailable"
      : error.kind,
  );
}

/** One fixed read of a card, the same for the dashboard page and for agents.
 * The host has authorized the subject of the context, whose policy decides
 * which filters the viewer may use. */
export async function executeCanvasFixed(
  env: Env,
  context: QueryContext,
  query: DashboardQueryInput,
  { signal, nowMs }: { readonly signal: AbortSignal; readonly nowMs: number },
) {
  const { subject } = context;
  const time = createQueryTime(
    Date.parse(query.timeRange.from),
    Date.parse(query.timeRange.to),
    query.timeRange.timeZone,
    nowMs,
  );
  const filters = parseBindingFilter(query.filter?.expression ?? "");
  if (!filters) throw new Error("invalid_filter");
  const scopePreference = query.scope ?? "auto";
  const params = query.params ?? {};
  const execution = { signal, capturedAtMs: nowMs };
  if (subject.kind === "team") {
    const { teamId, authorizedSiteIds: allowedSiteIds } = subject;
    const runtime = createEdgeTeamAnalyticsRuntime({
      env,
      teamId,
      allowedSiteIds,
    });
    const base = {
      context,
      time,
      filters,
      scopePreference,
      teamId,
      allowedSiteIds,
    };
    if (query.type === "overview")
      return unwrap(await runtime.execute("overview", base, execution));
    if (query.type === "team_sites") {
      const limit = categoryLimit.parse(params.limit);
      return unwrap(
        await runtime.execute(
          "team-sites",
          { ...base, page: { limit } },
          execution,
        ),
      );
    }
    if (query.type === "timeseries")
      return unwrap(
        await runtime.execute(
          "trend",
          { ...base, interval: interval.parse(params.interval) },
          execution,
        ),
      );
    throw new Error("capability-denied");
  }
  const { siteId } = subject;
  const runtime = createEdgeSiteAnalyticsRuntime({ env, siteId });
  const base = { context, time, filters, scopePreference };
  switch (query.type) {
    case "revenue_report":
    case "revenue_currency_breakdown":
    case "attribution_report":
    case "session_paths":
      return executeCanvasDomain(runtime, query, base, execution);
    case "team_sites":
      throw new Error("capability-denied");
    case "overview":
      return unwrap(await runtime.execute("overview", base, execution));
    case "timeseries":
      return unwrap(
        await runtime.execute(
          "trend",
          { ...base, interval: interval.parse(params.interval) },
          execution,
        ),
      );
    case "goal_summary":
      return unwrap(
        await runtime.execute(
          "goal-summary",
          { ...base, goalId: resourceId.parse(params.goalId) },
          execution,
        ),
      );
    case "goal_timeseries":
      return unwrap(
        await runtime.execute(
          "goal-timeseries",
          {
            ...base,
            goalId: resourceId.parse(params.goalId),
            interval: interval.parse(params.interval),
          },
          execution,
        ),
      );
    case "funnel":
      return unwrap(
        await runtime.execute(
          "funnel-analysis",
          {
            ...base,
            funnelId: resourceId.parse(params.funnelId),
          },
          execution,
        ),
      );
    case "events": {
      const result = unwrap(
        await runtime.execute(
          "event-summary",
          {
            ...base,
            siteId,
            includeContext: false,
            includeBreakdowns: false,
            totalsOnly: true,
          },
          execution,
        ),
      );
      return { ...result, data: result.data.summary };
    }
    case "event_trend":
      return unwrap(
        await runtime.execute(
          "event-trend",
          {
            ...base,
            siteId,
            interval: interval.parse(params.interval),
            totalsOnly: true,
          },
          execution,
        ),
      );
    case "event_types":
      return unwrap(
        await runtime.execute(
          "event-types",
          { ...base, siteId, limit: categoryLimit.parse(params.limit) },
          execution,
        ),
      );
    case "realtime": {
      if (params.includeOnlineTrend === true) {
        const timeZone = query.timeRange.timeZone;
        const snapshot = await runtime.execute(
          "realtime",
          {
            ...base,
            siteId,
            mode: "snapshot",
            time: createQueryTime(
              Math.max(0, nowMs - REALTIME_ONLINE_TREND_LOOKBACK_MS),
              nowMs,
              timeZone,
              nowMs,
            ),
            limit: ONLINE_TREND_SNAPSHOT_LIMIT,
          },
          execution,
        );
        signal.throwIfAborted();
        if (snapshot.ok && "events" in snapshot.data) {
          const { activeNow, events } = snapshot.data;
          return {
            ...snapshot,
            data: {
              activeNow,
              asOf: nowMs,
              realtimeOnlineTrend: {
                timeZone,
                points: projectRealtimeOnlineTrend(
                  events,
                  nowMs,
                  activeNow,
                  ONLINE_TREND_SNAPSHOT_LIMIT,
                ),
              },
            },
          };
        }
      }
      const result = unwrap(
        await runtime.execute(
          "realtime",
          { ...base, siteId, mode: "active-visitors" },
          execution,
        ),
      );
      if (!("activeNow" in result.data))
        throw new Error("invalid_realtime_result");
      return {
        ...result,
        data: { activeNow: result.data.activeNow, asOf: nowMs },
      };
    }
    case "performance":
      return unwrap(
        await runtime.execute(
          "performance",
          params.mode === "timeseries"
            ? {
                ...base,
                mode: "timeseries",
                interval: interval.parse(params.interval ?? "day"),
              }
            : { ...base, mode: "summary" },
          execution,
        ),
      );
    case "retention":
      return unwrap(
        await runtime.execute(
          "retention",
          {
            ...base,
            granularity: z.enum(["day", "week"]).parse(params.granularity),
            startEvent: retentionEventKey(params.startEvent),
            returnEvent: retentionEventKey(params.returnEvent),
          },
          execution,
        ),
      );
    case "breakdown": {
      const limit = categoryLimit.parse(params.limit);
      if (params.dashboardCategory === true) {
        const tab = params.dimension;
        if (!isCategoryDimension(tab)) throw new Error("capability-denied");
        const query = {
          ...base,
          mode: "overview-tab" as const,
          limit,
          sort: categorySort.parse(params.sort),
          direction: "desc" as const,
          includeTotalViews: params.includeTotalViews === true,
        };
        // The original private event-name table is a two-window report even
        // when chips only show current counts. Preserve its union/ranking
        // rather than substituting the event inventory endpoint.
        const comparison =
          tab === "event.name"
            ? {
                current: { time, filters },
                reference: {
                  time: {
                    ...time,
                    range: previousComparableRange(time.range),
                  },
                  filters,
                },
                metric: "views" as const,
                sortBy: "current" as const,
                direction: "desc" as const,
              }
            : undefined;
        const result =
          tab === "source.channel"
            ? unwrap(
                await runtime.execute("channels", { ...query, tab }, execution),
              )
            : unwrap(
                await runtime.execute(
                  "dimension",
                  {
                    ...query,
                    tab,
                    ...(comparison
                      ? {
                          comparison,
                          current: comparison.current,
                          reference: comparison.reference,
                        }
                      : {}),
                  },
                  execution,
                ),
              );
        if (!("data" in result.data))
          throw new Error("invalid_category_result");
        return { ...result.data, meta: result.meta };
      }
      return unwrap(
        await runtime.execute(
          "dimension",
          {
            ...base,
            mode: "breakdown",
            dimension: resourceId.parse(params.dimension),
            limit,
            page: { limit },
          },
          execution,
        ),
      );
    }
  }
}

/** Retention start/return events travel as event keys; anything else is ignored. */
function retentionEventKey(value: unknown): string | undefined {
  return typeof value === "string" && parseEventKey(value) ? value : undefined;
}

async function executeCanvasDomain(
  runtime: ReturnType<typeof createEdgeSiteAnalyticsRuntime>,
  query: DashboardQueryInput,
  base: QueryInput & { time: QueryTime },
  execution: { signal: AbortSignal; capturedAtMs: number },
): Promise<CanvasDomainRead> {
  const read = parseDomainRequest(query);
  if (!read || !canvasDomainRequestAllowed(query, base.context))
    throw Error("capability-denied");
  const { domain, shape, interval } = read;
  switch (domain.kind) {
    case "revenue": {
      if (shape === "category-series") {
        const result = unwrap(
          await runtime.execute(
            "revenue-currency-breakdown",
            {
              ...base,
              dimension: domain.dimension,
              limit: domain.limit,
              currency: domain.currency,
              convert: domain.convertTo,
            },
            execution,
          ),
        );
        return projectCanvasRevenueBreakdown(result.data, read, result.meta);
      }
      const result = unwrap(
        await runtime.execute(
          "revenue-report",
          {
            ...base,
            currency: domain.currency,
            convert: domain.convertTo ?? null,
            amountsOnly: true,
            ...(shape === "time-series" ? { interval } : {}),
          },
          execution,
        ),
      );
      return projectCanvasRevenue(result.data, read, result.meta);
    }
    case "attribution": {
      const result = unwrap(
        await runtime.execute(
          "attribution-report",
          {
            ...base,
            ...attributionQuery(domain),
            visitors: true,
            ...(shape === "time-series"
              ? {
                  interval,
                  ...(domain.creditedValue === undefined
                    ? {}
                    : {
                        match: {
                          dimension: domain.dimension,
                          value: domain.creditedValue,
                        },
                      }),
                }
              : {}),
          },
          execution,
        ),
      );
      return projectCanvasAttribution(result.data, read, result.meta);
    }
    case "path": {
      const result = unwrap(
        await runtime.execute(
          "session-paths",
          {
            ...base,
            ...sessionPathOptions(domain),
            limit: domain.limit,
          },
          execution,
        ),
      );
      return projectCanvasSessionPaths(result.data, read, result.meta);
    }
  }
}
