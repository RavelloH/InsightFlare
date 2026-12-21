import { z } from "zod";

import type {
  DashboardCardV2,
  DashboardConfigV2,
} from "@/lib/custom-dashboards/contract/config-v2";
import { isCategoryDimension } from "@/lib/custom-dashboards/query/category";
import { parseBindingFilter } from "@/lib/custom-dashboards/query/effective-filters";
import {
  createEdgeSiteAnalyticsRuntime,
  createEdgeTeamAnalyticsRuntime,
} from "@/lib/edge/analytics/composition/edge-runtime";
import { resolveTeamDashboardScope } from "@/lib/edge/analytics/composition/ssr-query-runtime";
import {
  type AnalyticsResult,
  createQueryTime,
  siteQueryContext,
  teamQueryContext,
} from "@/lib/edge/analytics/contract";
import { parseEventKey } from "@/lib/edge/analytics/contract/event-identity";
import { previousComparableRange } from "@/lib/edge/analytics/contract/helpers";
import { assertSitesBelongToTeam } from "@/lib/edge/auth/member-site-access";
import type { EdgeSessionClaims } from "@/lib/edge/auth/session-auth";
import { resolvePrivateSiteForSession } from "@/lib/edge/auth/site-access";
import { appNow } from "@/lib/edge/runtime/e2e-clock";
import type { Env } from "@/lib/edge/types";
import {
  projectRealtimeOnlineTrend,
  REALTIME_ONLINE_TREND_LOOKBACK_MS,
} from "@/lib/realtime/presence";

import { canvasExploreExecutor } from "./canvas-host";
import {
  type CanvasCardReadOptions,
  type DashboardQueryInput,
  readCanvasCardData,
} from "./card-data";

const interval = z.enum(["minute", "hour", "day", "week", "month"]);
const resourceId = z.string().min(1).max(120);
const categoryLimit = z.number().int().min(1).max(100);
const categorySort = z.enum(["views", "sessions", "visitors"]);
const ONLINE_TREND_SNAPSHOT_LIMIT = 2000;

function unwrap<T>(result: AnalyticsResult<T>) {
  if (!result.ok) throw new Error(result.error.kind);
  return result;
}

/** Private Dashboard context must already have authenticated its dashboard
 * resource. Each concrete data source (including legacy operands) is then
 * checked again through the existing site/team authorization gates. */
export function readPrivateCanvasCardData(
  request: Request,
  env: Env,
  input: {
    readonly session: EdgeSessionClaims;
    readonly dashboardTeamId: string | null;
    readonly config: DashboardConfigV2;
    readonly card: DashboardCardV2;
    readonly timeRange?: unknown;
    readonly interval?: CanvasCardReadOptions["interval"];
    readonly reference?: CanvasCardReadOptions["reference"];
    readonly factBrush?: CanvasCardReadOptions["factBrush"];
    /** Trusted server prefetch only; never populate from a user request body. */
    readonly nowMs?: number;
    readonly scheduler?: CanvasCardReadOptions["scheduler"];
  },
) {
  const { session, dashboardTeamId, card, config, timeRange } = input;
  const nowMs = input.nowMs ?? appNow();
  const siteAccess = new Map<string, ReturnType<typeof authorizeSite>>();
  const teamAccess = new Map<
    string,
    ReturnType<typeof resolveTeamDashboardScope>
  >();

  async function authorizeSite(siteId: string) {
    const url = new URL(request.url);
    url.searchParams.set("siteId", siteId);
    const site = await resolvePrivateSiteForSession(request, env, url, session);
    if (site instanceof Response || site.id !== siteId) return null;
    if (
      dashboardTeamId &&
      !(await assertSitesBelongToTeam(env, dashboardTeamId, [siteId]))
    )
      return null;
    return site;
  }

  function readSite(siteId: string) {
    let value = siteAccess.get(siteId);
    if (!value) {
      value = authorizeSite(siteId);
      siteAccess.set(siteId, value);
    }
    return value;
  }
  function readTeam(teamId: string) {
    let value = teamAccess.get(teamId);
    if (!value) {
      value = resolveTeamDashboardScope({ request, env, session, teamId });
      teamAccess.set(teamId, value);
    }
    return value;
  }

  const authority = [
    "private-canvas-v1",
    session.userId,
    session.credentialVersion ?? null,
    session.systemRole,
    dashboardTeamId,
  ];
  const authorize: CanvasCardReadOptions["authorize"] = async (intent) => {
    if (intent.kind === "explore" || intent.input.subject.type === "site") {
      const siteId =
        intent.kind === "explore" ? intent.siteId : intent.input.subject.id;
      const site = await readSite(siteId);
      return site
        ? [...authority, "site", siteId, site.canManage ?? false]
        : null;
    }
    const teamId = intent.input.subject.id;
    if (dashboardTeamId !== null && dashboardTeamId !== teamId) return null;
    // Only legacy team-level traffic reports are valid fixed team sources.
    if (!["overview", "timeseries", "team_sites"].includes(intent.input.type))
      return null;
    const team = await readTeam(teamId);
    return team instanceof Response
      ? null
      : [
          ...authority,
          "team",
          teamId,
          team.allowedSiteIds === undefined
            ? null
            : [...team.allowedSiteIds].sort(),
        ];
  };
  const executeExplore = canvasExploreExecutor(async (siteId) => {
    const site = await readSite(siteId);
    return site
      ? {
          context: siteQueryContext(site.id, "private-dashboard"),
          identity: [...authority, "site", site.id, site.canManage ?? false],
          executor: createEdgeSiteAnalyticsRuntime({ env, siteId: site.id }),
          secrets: env,
        }
      : null;
  }, nowMs);

  async function executeFixed(query: DashboardQueryInput, signal: AbortSignal) {
    const site =
      query.subject.type === "site" ? await readSite(query.subject.id) : null;
    const team =
      query.subject.type === "team" ? await readTeam(query.subject.id) : null;
    if ((!site && !team) || team instanceof Response)
      throw new Error("capability-denied");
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
    if (team) {
      if (dashboardTeamId !== null && dashboardTeamId !== team.teamId)
        throw new Error("capability-denied");
      const context = teamQueryContext(
        team.teamId,
        "private-dashboard",
        team.allowedSiteIds,
      );
      const runtime = createEdgeTeamAnalyticsRuntime({
        env,
        teamId: team.teamId,
        allowedSiteIds: team.allowedSiteIds,
      });
      const base = {
        context,
        time,
        filters,
        scopePreference,
        teamId: team.teamId,
        allowedSiteIds: team.allowedSiteIds,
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
    if (!site) throw new Error("capability-denied");
    const siteId = site.id;
    const context = siteQueryContext(siteId, "private-dashboard");
    const runtime = createEdgeSiteAnalyticsRuntime({ env, siteId });
    const base = { context, time, filters, scopePreference };
    switch (query.type) {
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
            { ...base, siteId, interval: interval.parse(params.interval) },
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
                  await runtime.execute(
                    "channels",
                    { ...query, tab },
                    execution,
                  ),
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

  return readCanvasCardData(config, card, {
    nowMs,
    privateDashboard: true,
    scheduler: input.scheduler,
    timeRange,
    interval: input.interval,
    reference: input.reference,
    factBrush: input.factBrush,
    authorize,
    executeFixed,
    executeExplore,
    signal: request.signal,
  });
}

/** Retention start/return events travel as event keys; anything else is ignored. */
function retentionEventKey(value: unknown): string | undefined {
  return typeof value === "string" && parseEventKey(value) ? value : undefined;
}
