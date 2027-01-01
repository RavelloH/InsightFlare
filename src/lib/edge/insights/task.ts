import { createDatabaseRuntime } from "@/lib/db";
import { queryGoalDefinitionsPage } from "@/lib/edge/analytics/providers/d1/internal/goals";
import type {
  ScheduledTaskContext,
  ScheduledTaskOutcome,
  ScheduledTaskStopReason,
} from "@/lib/edge/scheduled-tasks/runner";
import {
  createSubrequestBudget,
  isSubrequestLimitError,
  resolveSubrequestLimit,
  type SubrequestBudget,
  withSubrequestBudget,
} from "@/lib/edge/scheduled-tasks/subrequest-budget";
import type { Env } from "@/lib/edge/types";
import { dueInsightDay, insightDayAt } from "@/lib/insights/calendar";
import type { InsightDay } from "@/lib/insights/day-summary";
import type { InsightLevel } from "@/lib/insights/detect";
import {
  analyzeInsightDays,
  type InsightRecord,
  insightSeriesOf,
  SERIES_DAYS_AFTER,
} from "@/lib/insights/lifecycle";
import { PERF_DAYS_READ } from "@/lib/insights/performance";
import { MIN_REFERRER_DAYS } from "@/lib/insights/referrers";
import {
  parsePendingNotificationDelivery,
  type PendingNotificationDelivery,
  sendLiveInsightsWithProgress,
  serializePendingNotificationDelivery,
} from "@/lib/notifications/edge/notification-task";

import { explainInsights } from "./causes";
import {
  buildInsightDays,
  findMissingInsightDays,
  INSIGHT_DAY_CHUNK,
  insightDayChunkSize,
  MAX_INSIGHT_GOALS,
  readFirstInsightDay,
  readInsightDays,
  readInsightPerf,
} from "./day-store";
import {
  type InsightSettingsRow,
  markInsightFailure,
  readEnabledInsightSettings,
  readInsightsWithoutSeries,
  readRecentInsights,
  startInsightsOfNewSites,
  storeInsightAnalysis,
} from "./insight-store";
import { runLiveInsights } from "./live-task";

/** Days that are analyzed afterwards when insights are turned on. */
const HISTORY_DAYS = 30;
/** Days that are made up for when the task did not run. */
const MAX_LATE_DAYS = 7;
/** The baseline and the week that are compared with each analyzed day. */
const DAYS_BEFORE = 62;
/** An insight that started a month ago is compared with the month before it. */
const DAYS_READ = 100;
const DAYS_KEPT = 130;
/** Days of page speed that a chart shows before the weeks that are compared. */
const PERF_CHART_DAYS = 28;
/**
 * Rows that all sites together may read in one UTC day to count days that are
 * long past. The free plan of D1 has 5 million for everything.
 */
const MAX_HISTORY_ROWS_PER_DAY = 2_000_000;
/** A site that failed waits this long, so it does not fail all day. */
const FAILURE_PAUSE_MS = 3 * 60 * 60_000;

function dueDay(settings: InsightSettingsRow, now: number): number | null {
  const { timeZone, runSlot, pending, lastDay, failedAt } = settings;
  if (failedAt !== null && now < failedAt + FAILURE_PAUSE_MS) return null;
  if (pending) return insightDayAt(now, timeZone) - 1;
  const day = dueInsightDay(now, timeZone, runSlot);
  return lastDay === null || lastDay < day ? day : null;
}

/** What people wait for comes first, then short work, then long work. */
const urgency = ({ pending, lastDay }: InsightSettingsRow) =>
  pending === "run" ? 0 : lastDay !== null && pending === null ? 1 : 2;

/** Subrequests needed after day chunks to read recent insights, read days + perf, read goal definitions, explain causes, and store results. */
const ANALYSIS_FINISH_SUBREQUESTS = 7;
const ANALYSIS_FINISH_WITH_CHARTS_SUBREQUESTS = 10;

/**
 * Maximum interval between live insight + live notification refreshes while a
 * long daily continuation chain is in progress, matching the 30-minute regular
 * `site_insights` cadence so live alerts are not starved behind backfills.
 */
export const LIVE_REFRESH_INTERVAL_MS = 30 * 60_000;

type InsightTaskPhase = "onboarding" | "live" | "live_notify" | "daily";

interface DailySiteProgress {
  readonly siteId: string;
  readonly timeZone: string;
  readonly lastDay: number;
  readonly refreshedDays: readonly number[];
}

interface InsightTaskCheckpoint {
  readonly phase: InsightTaskPhase;
  readonly liveAfterSiteId?: string;
  readonly liveNotifyAfterRuleId?: string;
  readonly liveNotifyActiveRuleId?: string;
  readonly liveNotifyAfterUserId?: string;
  readonly liveNotifyBatchId?: string;
  readonly liveNotifyPendingDelivery?: PendingNotificationDelivery;
  readonly lastLiveAtMs?: number;
  readonly dailyAttempts?: Record<string, number>;
  readonly dailySite?: DailySiteProgress;
}

function parseDailySiteProgress(raw: unknown): DailySiteProgress | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  if (
    typeof record.siteId !== "string" ||
    record.siteId.length === 0 ||
    typeof record.timeZone !== "string" ||
    record.timeZone.length === 0 ||
    typeof record.lastDay !== "number" ||
    !Number.isSafeInteger(record.lastDay) ||
    !Array.isArray(record.refreshedDays)
  ) {
    return undefined;
  }
  const refreshedDays = [
    ...new Set(
      record.refreshedDays.filter(
        (day): day is number =>
          typeof day === "number" && Number.isSafeInteger(day),
      ),
    ),
  ].sort((left, right) => left - right);
  if (refreshedDays.length === 0) return undefined;
  return {
    siteId: record.siteId,
    timeZone: record.timeZone,
    lastDay: record.lastDay,
    refreshedDays,
  };
}

function parseCheckpoint(
  raw: Record<string, unknown> | undefined,
): InsightTaskCheckpoint {
  if (!raw || typeof raw !== "object") return { phase: "onboarding" };
  const phase =
    raw.phase === "onboarding" ||
    raw.phase === "live" ||
    raw.phase === "live_notify" ||
    raw.phase === "daily"
      ? raw.phase
      : "onboarding";
  const liveAfterSiteId =
    typeof raw.liveAfterSiteId === "string" && raw.liveAfterSiteId.length > 0
      ? raw.liveAfterSiteId
      : undefined;
  const liveNotifyAfterRuleId =
    typeof raw.liveNotifyAfterRuleId === "string" &&
    raw.liveNotifyAfterRuleId.length > 0
      ? raw.liveNotifyAfterRuleId
      : undefined;
  const liveNotifyActiveRuleId =
    typeof raw.liveNotifyActiveRuleId === "string" &&
    raw.liveNotifyActiveRuleId.length > 0
      ? raw.liveNotifyActiveRuleId
      : undefined;
  const liveNotifyAfterUserId =
    liveNotifyActiveRuleId &&
    typeof raw.liveNotifyAfterUserId === "string" &&
    raw.liveNotifyAfterUserId.length > 0
      ? raw.liveNotifyAfterUserId
      : undefined;
  const liveNotifyBatchId =
    liveNotifyActiveRuleId &&
    typeof raw.liveNotifyBatchId === "string" &&
    raw.liveNotifyBatchId.length > 0
      ? raw.liveNotifyBatchId
      : undefined;
  const liveNotifyPendingDelivery = liveNotifyActiveRuleId
    ? parsePendingNotificationDelivery(raw.liveNotifyPendingDelivery)
    : undefined;
  let dailyAttempts: Record<string, number> | undefined;
  if (
    raw.dailyAttempts &&
    typeof raw.dailyAttempts === "object" &&
    !Array.isArray(raw.dailyAttempts)
  ) {
    const entries: [string, number][] = [];
    for (const [key, value] of Object.entries(
      raw.dailyAttempts as Record<string, unknown>,
    )) {
      if (typeof value === "number" && Number.isFinite(value) && value > 0) {
        entries.push([key, Math.trunc(value)]);
      }
    }
    if (entries.length > 0) dailyAttempts = Object.fromEntries(entries);
  }
  const lastLiveAtMs =
    typeof raw.lastLiveAtMs === "number" &&
    Number.isFinite(raw.lastLiveAtMs) &&
    raw.lastLiveAtMs >= 0
      ? Math.trunc(raw.lastLiveAtMs)
      : undefined;
  const dailySite = parseDailySiteProgress(raw.dailySite);
  return {
    phase,
    ...(liveAfterSiteId ? { liveAfterSiteId } : {}),
    ...(liveNotifyAfterRuleId ? { liveNotifyAfterRuleId } : {}),
    ...(liveNotifyActiveRuleId ? { liveNotifyActiveRuleId } : {}),
    ...(liveNotifyAfterUserId ? { liveNotifyAfterUserId } : {}),
    ...(liveNotifyBatchId ? { liveNotifyBatchId } : {}),
    ...(liveNotifyPendingDelivery ? { liveNotifyPendingDelivery } : {}),
    ...(lastLiveAtMs !== undefined ? { lastLiveAtMs } : {}),
    ...(dailyAttempts ? { dailyAttempts } : {}),
    ...(dailySite ? { dailySite } : {}),
  };
}

function serializeCheckpoint(
  checkpoint: InsightTaskCheckpoint,
): Record<string, unknown> {
  return {
    phase: checkpoint.phase,
    ...(checkpoint.liveAfterSiteId
      ? { liveAfterSiteId: checkpoint.liveAfterSiteId }
      : {}),
    ...(checkpoint.liveNotifyAfterRuleId
      ? { liveNotifyAfterRuleId: checkpoint.liveNotifyAfterRuleId }
      : {}),
    ...(checkpoint.liveNotifyActiveRuleId
      ? { liveNotifyActiveRuleId: checkpoint.liveNotifyActiveRuleId }
      : {}),
    ...(checkpoint.liveNotifyActiveRuleId && checkpoint.liveNotifyAfterUserId
      ? { liveNotifyAfterUserId: checkpoint.liveNotifyAfterUserId }
      : {}),
    ...(checkpoint.liveNotifyActiveRuleId && checkpoint.liveNotifyBatchId
      ? { liveNotifyBatchId: checkpoint.liveNotifyBatchId }
      : {}),
    ...(checkpoint.liveNotifyActiveRuleId &&
    checkpoint.liveNotifyPendingDelivery
      ? {
          liveNotifyPendingDelivery: serializePendingNotificationDelivery(
            checkpoint.liveNotifyPendingDelivery,
          ),
        }
      : {}),
    ...(checkpoint.lastLiveAtMs !== undefined
      ? { lastLiveAtMs: checkpoint.lastLiveAtMs }
      : {}),
    ...(checkpoint.dailyAttempts &&
    Object.keys(checkpoint.dailyAttempts).length > 0
      ? { dailyAttempts: checkpoint.dailyAttempts }
      : {}),
    ...(checkpoint.dailySite && checkpoint.dailySite.refreshedDays.length > 0
      ? { dailySite: checkpoint.dailySite }
      : {}),
  };
}

/** Contiguous runs of days in ascending order. */
function contiguousRuns(days: readonly number[]): [number, number][] {
  const runs: [number, number][] = [];
  for (const day of [...new Set(days)].sort((left, right) => left - right)) {
    const last = runs.at(-1);
    if (last && last[1] === day - 1) last[1] = day;
    else runs.push([day, day]);
  }
  return runs;
}

/** The days up to the last one without the ones before a gap. */
function withoutGaps(days: readonly InsightDay[], lastDay: number) {
  let start = days.length;
  while (start > 0 && days[start - 1]!.day === lastDay - (days.length - start))
    start -= 1;
  return days.slice(start);
}

interface RunState {
  historyRows: number;
  readonly shouldStop: () => ScheduledTaskStopReason | null;
  readonly subrequestBudget?: SubrequestBudget;
  readonly remainingSubrequests?: () => number;
  readonly stopForBudget?: () => void;
}
type SiteResult = "done" | "superseded" | "stopped" | "budget";

/**
 * Insights that get the chart they do not have, as far as the days from before
 * they started are still there.
 */
async function addMissingSeries(
  env: Env,
  settings: InsightSettingsRow,
  lastDay: number,
): Promise<InsightRecord[]> {
  const insights = await readInsightsWithoutSeries(env, settings);
  if (insights.length === 0) return [];
  const stored = await readInsightDays(env, {
    siteId: settings.siteId,
    timeZone: settings.timeZone,
    firstDay: lastDay - DAYS_KEPT,
    lastDay,
  });
  return insights.flatMap((insight) => {
    // Days that are missing later on do not matter.
    const end = Math.min(lastDay, insight.lastDay + SERIES_DAYS_AFTER);
    const days = withoutGaps(
      stored.filter(({ day }) => day <= end),
      end,
    );
    const series =
      days.length > 0 && days[0]!.day < insight.startDay
        ? insightSeriesOf(days, insight)
        : undefined;
    return series ? [{ ...insight, series }] : [];
  });
}

/** The days to judge from `from` on, with how fast pages were. */
async function readDaysWithPerf(
  env: Env,
  { siteId, timeZone }: InsightSettingsRow,
  from: number,
  lastDay: number,
): Promise<InsightDay[]> {
  const [days, perf] = await Promise.all([
    readInsightDays(env, {
      siteId,
      timeZone,
      firstDay: from - DAYS_READ,
      lastDay,
    }),
    // Further back than is judged, for the charts.
    readInsightPerf(env, {
      siteId,
      timeZone,
      firstDay: from - PERF_DAYS_READ - PERF_CHART_DAYS,
      lastDay,
    }),
  ]);
  return withoutGaps(days, lastDay).map((day) => {
    const found = perf.get(day.day);
    return found ? { ...day, perf: found } : day;
  });
}

async function analyzeSite(
  env: Env,
  settings: InsightSettingsRow,
  lastDay: number,
  run: RunState,
  options?: {
    readonly alreadyRefreshedDays?: readonly number[];
    readonly onRefreshedDays?: (days: readonly number[]) => void;
  },
): Promise<{ result: SiteResult; days: number; changes: number }> {
  const { siteId, timeZone } = settings;
  const isHistory = settings.pending === "history" || settings.lastDay === null;
  const firstDay =
    (isHistory ? null : settings.firstDay) ??
    (await readFirstInsightDay(env, siteId, timeZone));
  const after = settings.lastDay ?? -1;
  // The first day that can be judged; it may be later than the last one.
  const from =
    firstDay === null
      ? lastDay + 1
      : Math.max(
          firstDay + MIN_REFERRER_DAYS - 1,
          lastDay - (isHistory ? HISTORY_DAYS : MAX_LATE_DAYS) + 1,
          after + 1,
        );

  if (firstDay !== null && firstDay <= lastDay) {
    const range = {
      siteId,
      timeZone,
      firstDay: Math.max(firstDay, Math.min(from, lastDay) - DAYS_BEFORE),
      lastDay,
    };
    const { missing, outdated, hasGoals, goalCallsPerDay } =
      await findMissingInsightDays(env, range);
    let estimatedGoalCalls = goalCallsPerDay;
    let observedPerDay = 2 + (hasGoals ? Math.max(1, estimatedGoalCalls) : 0);
    const refreshedSet = new Set<number>(options?.alreadyRefreshedDays);
    // Visits that ended late still belong to the day before. Skip days that
    // were already proven refreshed and persisted earlier in this same
    // continuation cycle; any day still absent from D1 remains in `missing`.
    const recentTargets = new Set<number>(
      after < lastDay
        ? [after, lastDay - 1, lastDay].filter((day) => day >= range.firstDay)
        : [],
    );
    const recent = [...recentTargets].filter((day) => !refreshedSet.has(day));
    const neededRuns = contiguousRuns([...missing, ...recent]);
    const isLong = missing.length > INSIGHT_DAY_CHUNK;
    const outdatedRuns = contiguousRuns(
      outdated.filter((day) => !missing.includes(day) && !recent.includes(day)),
    );
    const runGroups: readonly {
      readonly runs: readonly [number, number][];
      readonly isRequired: boolean;
    }[] = [
      { runs: neededRuns, isRequired: true },
      { runs: outdatedRuns, isRequired: false },
    ];
    for (const { runs, isRequired } of runGroups) {
      let stoppedOutdated = false;
      for (const [runStart, runEnd] of runs) {
        let cursor = runStart;
        while (cursor <= runEnd) {
          if (run.shouldStop())
            return { result: "stopped", days: 0, changes: 0 };
          if (
            (isLong || !isRequired) &&
            run.historyRows >= MAX_HISTORY_ROWS_PER_DAY
          ) {
            if (isRequired) return { result: "budget", days: 0, changes: 0 };
            // Only goals are missing, which is no reason to wait with the rest.
            stoppedOutdated = true;
            break;
          }
          const maxDays = insightDayChunkSize(
            run.remainingSubrequests?.(),
            hasGoals,
            estimatedGoalCalls,
            observedPerDay,
          );
          if (maxDays < 1) {
            run.stopForBudget?.();
            return { result: "stopped", days: 0, changes: 0 };
          }
          const chunkEnd = Math.min(runEnd, cursor + maxDays - 1);
          let builtDays = chunkEnd - cursor + 1;
          let chunkStopped = false;
          const rows = await buildInsightDays(
            env,
            {
              siteId,
              timeZone,
              firstDay: cursor,
              lastDay: chunkEnd,
            },
            run.subrequestBudget
              ? {
                  shouldStop: run.shouldStop,
                  subrequestBudget: run.subrequestBudget,
                  estimatedPerDay: observedPerDay,
                  onProgress: (progress) => {
                    builtDays = progress.builtDays;
                    chunkStopped = progress.stopped;
                    if (progress.observedPerDay > observedPerDay) {
                      observedPerDay = progress.observedPerDay;
                    }
                    if (hasGoals && progress.observedPerDay > 2) {
                      estimatedGoalCalls = Math.max(
                        estimatedGoalCalls,
                        progress.observedPerDay - 2,
                      );
                    }
                  },
                }
              : undefined,
          );
          if (isLong || !isRequired) run.historyRows += rows;
          if (builtDays > 0) {
            let addedRefreshed = false;
            for (let day = cursor; day < cursor + builtDays; day += 1) {
              if (recentTargets.has(day) && !refreshedSet.has(day)) {
                refreshedSet.add(day);
                addedRefreshed = true;
              }
            }
            if (addedRefreshed) {
              options?.onRefreshedDays?.(
                [...refreshedSet].sort((left, right) => left - right),
              );
            }
          }
          cursor += builtDays;
          if (chunkStopped) {
            if (!run.shouldStop()) run.stopForBudget?.();
            return { result: "stopped", days: 0, changes: 0 };
          }
        }
        if (stoppedOutdated) break;
      }
      if (stoppedOutdated) break;
    }
  }

  if (run.shouldStop()) return { result: "stopped", days: 0, changes: 0 };
  const finishSubrequests =
    settings.pending === "run"
      ? ANALYSIS_FINISH_WITH_CHARTS_SUBREQUESTS
      : ANALYSIS_FINISH_SUBREQUESTS;
  if (
    run.remainingSubrequests &&
    run.remainingSubrequests() < finishSubrequests
  ) {
    run.stopForBudget?.();
    return { result: "stopped", days: 0, changes: 0 };
  }

  const levels = JSON.parse(settings.levels) as InsightLevel[];
  const known = await readRecentInsights(env, siteId, from);
  const before = new Map(
    known.map((insight) => [insight.id, JSON.stringify(insight)]),
  );
  const days =
    from <= lastDay || settings.pending === "run"
      ? await readDaysWithPerf(env, settings, Math.min(from, lastDay), lastDay)
      : [];
  const goals = known.some(({ family }) => family === "goal")
    ? await queryGoalDefinitionsPage(env, siteId, MAX_INSIGHT_GOALS)
    : null;
  const analysis =
    from <= lastDay
      ? analyzeInsightDays({
          days,
          firstDay: from,
          insights: known,
          levels,
          createId: () => crypto.randomUUID(),
          ...(goals && {
            goals: new Map(
              goals.items.map((goal) => [goal.id, goal.semanticFingerprint]),
            ),
          }),
        })
      : { insights: [], levels, changes: [] };
  // Someone who asks for an analysis also gets the charts of insights from
  // before there were any.
  const withCharts =
    settings.pending === "run"
      ? (await addMissingSeries(env, settings, lastDay)).filter(
          ({ id }) => !analysis.insights.some((insight) => insight.id === id),
        )
      : [];
  const isChanged = (insight: InsightRecord) =>
    before.get(insight.id) !== JSON.stringify(insight);
  // Someone who asks for an analysis also gets causes that were not found yet,
  // also when there is no new day to judge.
  const judged = [...analysis.insights, ...withCharts];
  const results =
    settings.pending === "run"
      ? [
          ...judged,
          ...known.filter(({ id }) => !judged.some((each) => each.id === id)),
        ]
      : judged;
  await explainInsights(
    env,
    settings,
    days,
    results.filter(
      (insight) =>
        insight.family !== "performance" &&
        (isChanged(insight) || (settings.pending === "run" && !insight.cause)),
    ),
  );
  const open = new Set(
    analysis.insights
      .filter(({ status }) => status === "open")
      .map(({ id }) => id),
  );
  const isReopened = (id: string) =>
    analysis.insights.find((insight) => insight.id === id)?.handling === null;
  const stored = await storeInsightAnalysis(env, {
    settings,
    firstDay,
    lastDay: Math.max(lastDay, after),
    insights: results.filter(isChanged),
    reopened: known
      .filter(({ id, handling }) => handling && isReopened(id))
      .map(({ id }) => id),
    levels: analysis.levels,
    // Old news is not sent, unless it is still going on.
    changes: analysis.changes.map((change) => ({
      ...change,
      notifiable:
        !isHistory &&
        !change.handled &&
        (change.day === lastDay || open.has(change.insightId)),
    })),
    keepDaysFrom: lastDay - DAYS_KEPT,
  });
  return {
    result: stored ? "done" : "superseded",
    days: Math.max(0, lastDay - from + 1),
    changes: stored ? analysis.changes.length : 0,
  };
}

async function readHistoryRowsToday(env: Env, now: number): Promise<number> {
  const row = await createDatabaseRuntime(env.DB).first<{ total: number }>({
    sql: `SELECT COALESCE(SUM(json_extract(summary_json, '$.historyRows')), 0)
        AS total
      FROM scheduled_task_runs
      WHERE task_key = 'site_insights' AND started_at_ms >= ?`,
    bindings: [now - (now % 86_400_000)],
    tag: "insights.history_rows",
  });
  return row?.total ?? 0;
}

/**
 * Looks at the last hours of all sites, and then
 * analyzes the sites whose time has come, one after the other. A site that was
 * stopped keeps the days it has counted and goes on with the next run.
 */
export async function runInsightTask(
  context: ScheduledTaskContext,
): Promise<ScheduledTaskOutcome> {
  const budget =
    context.subrequestBudget ??
    (context.env.TASK_SUBREQUEST_LIMIT
      ? createSubrequestBudget(resolveSubrequestLimit(context.env))
      : undefined);
  const env = budget ? withSubrequestBudget(context.env, budget) : context.env;
  const { logger } = context;
  let budgetStopped = false;
  const stopReason = (): ScheduledTaskStopReason | null =>
    context.shouldStop?.() ??
    (budgetStopped || budget?.exhausted() ? "subrequest_limit" : null);
  const externalFetch: typeof fetch | undefined = context.externalFetch
    ? budget && !context.subrequestBudget
      ? (...args) => {
          budget.consume(1);
          return context.externalFetch(...args);
        }
      : context.externalFetch
    : undefined;
  const taskContext: ScheduledTaskContext = {
    ...context,
    env,
    ...(externalFetch ? { externalFetch } : {}),
    shouldStop: stopReason,
    ...(budget ? { subrequestBudget: budget } : {}),
  };
  const summary = {
    sitesProcessed: 0,
    days: 0,
    changes: 0,
    failed: 0,
    waiting: 0,
  };
  const initialCheckpoint = parseCheckpoint(context.checkpoint);
  let phase: InsightTaskPhase = initialCheckpoint.phase;
  let liveAfterSiteId = initialCheckpoint.liveAfterSiteId;
  let liveNotifyAfterRuleId = initialCheckpoint.liveNotifyAfterRuleId;
  let liveNotifyActiveRuleId = initialCheckpoint.liveNotifyActiveRuleId;
  let liveNotifyAfterUserId = initialCheckpoint.liveNotifyAfterUserId;
  let liveNotifyBatchId = initialCheckpoint.liveNotifyBatchId;
  let liveNotifyPendingDelivery = initialCheckpoint.liveNotifyPendingDelivery;
  let lastLiveAtMs = initialCheckpoint.lastLiveAtMs;
  let dailySite = initialCheckpoint.dailySite;
  const attempts = new Map<string, number>(
    Object.entries(initialCheckpoint.dailyAttempts ?? {}),
  );
  let run: RunState | undefined;
  let rowsBefore = 0;
  let live = 0;
  let liveFailed = 0;
  let stopped = stopReason();

  // During long daily continuation chains, periodically refresh live checks and
  // live notifications without discarding persisted `dailySite` / `attempts`.
  if (
    !stopped &&
    phase === "daily" &&
    lastLiveAtMs !== undefined &&
    Date.now() - lastLiveAtMs >= LIVE_REFRESH_INTERVAL_MS
  ) {
    phase = "live";
    liveAfterSiteId = undefined;
    liveNotifyAfterRuleId = undefined;
    liveNotifyActiveRuleId = undefined;
    liveNotifyAfterUserId = undefined;
  }

  if (!stopped && phase === "onboarding") {
    try {
      const onboarding = await startInsightsOfNewSites(env, {
        shouldStop: stopReason,
        subrequestBudget: budget,
      });
      if (onboarding.stopped) {
        if (!stopReason()) budgetStopped = true;
      } else {
        phase = "live";
      }
    } catch (error) {
      if (isSubrequestLimitError(error)) {
        budgetStopped = true;
        await logger.warn?.(
          "onboarding_budget_stopped",
          "Paused onboarding new sites after hitting subrequest budget",
          {
            error:
              error instanceof Error ? error.message.slice(0, 500) : "unknown",
          },
        );
      } else {
        throw error;
      }
    }
    stopped = stopReason();
  }

  if (!stopped && phase === "live") {
    try {
      const liveResult = await runLiveInsights(taskContext, {
        afterSiteId: liveAfterSiteId,
      });
      live += liveResult.changes;
      liveFailed += liveResult.failed;
      liveAfterSiteId = liveResult.lastSiteId;
      if (liveResult.done) {
        phase = "live_notify";
        liveAfterSiteId = undefined;
      } else if (!stopReason()) {
        budgetStopped = true;
      }
    } catch (error) {
      if (isSubrequestLimitError(error)) {
        budgetStopped = true;
        await logger.warn?.(
          "live_check_budget_stopped",
          "Paused live insight checks after hitting subrequest budget",
          {
            error:
              error instanceof Error ? error.message.slice(0, 500) : "unknown",
          },
        );
      } else {
        throw error;
      }
    }
    stopped = stopReason();
  }

  if (!stopped && phase === "live_notify") {
    try {
      const notifyResult = await sendLiveInsightsWithProgress(taskContext, {
        afterRuleId: liveNotifyAfterRuleId,
        activeRuleId: liveNotifyActiveRuleId,
        afterUserId: liveNotifyAfterUserId,
        batchId: liveNotifyBatchId,
        pendingDelivery: liveNotifyPendingDelivery,
      });
      liveFailed += notifyResult.failed;
      liveNotifyAfterRuleId = notifyResult.lastRuleId;
      liveNotifyActiveRuleId = notifyResult.activeRuleId;
      liveNotifyAfterUserId = notifyResult.lastUserId;
      liveNotifyBatchId = notifyResult.batchId;
      liveNotifyPendingDelivery = notifyResult.pendingDelivery;
      if (notifyResult.done) {
        lastLiveAtMs = Date.now();
        phase = "daily";
        liveNotifyAfterRuleId = undefined;
        liveNotifyActiveRuleId = undefined;
        liveNotifyAfterUserId = undefined;
        liveNotifyBatchId = undefined;
        liveNotifyPendingDelivery = undefined;
      } else if (!stopReason()) {
        budgetStopped = true;
      }
    } catch (error) {
      if (isSubrequestLimitError(error)) {
        budgetStopped = true;
        await logger.warn?.(
          "live_notify_budget_stopped",
          "Paused live insight notifications after hitting subrequest budget",
          {
            error:
              error instanceof Error ? error.message.slice(0, 500) : "unknown",
          },
        );
      } else {
        throw error;
      }
    }
    stopped = stopReason();
  }

  while (!stopped && phase === "daily") {
    const now = Date.now();
    let enabledSettings: InsightSettingsRow[];
    try {
      // Read again each time: people may have asked for more in the meantime.
      enabledSettings = await readEnabledInsightSettings(env);
    } catch (error) {
      if (isSubrequestLimitError(error)) {
        budgetStopped = true;
        stopped = stopReason();
        await logger.warn?.(
          "settings_read_failed",
          "Could not read enabled insight settings within subrequest budget",
          {
            error:
              error instanceof Error ? error.message.slice(0, 500) : "unknown",
          },
        );
        break;
      }
      throw error;
    }
    const [next] = enabledSettings
      .flatMap((settings) => {
        const day = dueDay(settings, now);
        const tries = attempts.get(settings.siteId) ?? 0;
        return day === null || tries >= 3 ? [] : [{ settings, day, tries }];
      })
      .sort(
        (left, right) =>
          left.tries - right.tries ||
          urgency(left.settings) - urgency(right.settings),
      );
    if (!next) break;
    const { siteId } = next.settings;
    if (!run) {
      try {
        rowsBefore = await readHistoryRowsToday(env, now);
      } catch (error) {
        if (isSubrequestLimitError(error)) {
          budgetStopped = true;
          stopped = stopReason();
          await logger.warn?.(
            "history_rows_read_failed",
            "Could not read insight history row count within subrequest budget",
            {
              error:
                error instanceof Error
                  ? error.message.slice(0, 500)
                  : "unknown",
            },
          );
          break;
        }
        throw error;
      }
      run = {
        historyRows: rowsBefore,
        shouldStop: stopReason,
        ...(budget
          ? {
              subrequestBudget: budget,
              remainingSubrequests: () => budget.remaining(),
              stopForBudget: () => {
                budgetStopped = true;
              },
            }
          : {}),
      };
    }
    const matchingDailySite =
      dailySite &&
      dailySite.siteId === siteId &&
      dailySite.timeZone === next.settings.timeZone &&
      dailySite.lastDay === next.day
        ? dailySite
        : undefined;
    try {
      const { result, days, changes } = await analyzeSite(
        env,
        next.settings,
        next.day,
        run,
        {
          alreadyRefreshedDays: matchingDailySite?.refreshedDays,
          onRefreshedDays: (refreshedDays) => {
            dailySite = {
              siteId,
              timeZone: next.settings.timeZone,
              lastDay: next.day,
              refreshedDays,
            };
          },
        },
      );
      if (result !== "stopped") {
        dailySite = undefined;
        attempts.set(siteId, result === "budget" ? 3 : next.tries + 1);
      }
      if (result === "done") {
        summary.sitesProcessed += 1;
        summary.days += days;
        summary.changes += changes;
      } else if (result === "budget") summary.waiting += 1;
    } catch (error) {
      if (isSubrequestLimitError(error)) {
        budgetStopped = true;
        stopped = stopReason();
        await logger.warn?.(
          "site_budget_stopped",
          "Paused site analysis after hitting subrequest budget",
          {
            siteId,
            error:
              error instanceof Error ? error.message.slice(0, 500) : "unknown",
          },
        );
        break;
      }
      dailySite = undefined;
      attempts.set(siteId, 3);
      summary.failed += 1;
      await logger.error("site_failed", "Insights of a site failed", {
        siteId,
        error: error instanceof Error ? error.message.slice(0, 500) : "unknown",
      });
      try {
        await markInsightFailure(env, next.settings);
      } catch (markError) {
        await logger.warn?.(
          "site_failure_mark_failed",
          "Could not record site insight failure",
          {
            siteId,
            error:
              markError instanceof Error
                ? markError.message.slice(0, 500)
                : "unknown",
          },
        );
      }
    }
    stopped = stopReason();
  }

  const failed = summary.failed + liveFailed;
  const idle =
    !stopped &&
    attempts.size === 0 &&
    live === 0 &&
    initialCheckpoint.phase === "onboarding";
  const nextCheckpoint = stopped
    ? serializeCheckpoint({
        phase,
        ...(phase === "live" && liveAfterSiteId ? { liveAfterSiteId } : {}),
        ...(phase === "live_notify" && liveNotifyAfterRuleId
          ? { liveNotifyAfterRuleId }
          : {}),
        ...(phase === "live_notify" && liveNotifyActiveRuleId
          ? { liveNotifyActiveRuleId }
          : {}),
        ...(phase === "live_notify" &&
        liveNotifyActiveRuleId &&
        liveNotifyAfterUserId
          ? { liveNotifyAfterUserId }
          : {}),
        ...(phase === "live_notify" &&
        liveNotifyActiveRuleId &&
        liveNotifyBatchId
          ? { liveNotifyBatchId }
          : {}),
        ...(phase === "live_notify" &&
        liveNotifyActiveRuleId &&
        liveNotifyPendingDelivery
          ? { liveNotifyPendingDelivery }
          : {}),
        ...(lastLiveAtMs !== undefined ? { lastLiveAtMs } : {}),
        ...(attempts.size > 0
          ? { dailyAttempts: Object.fromEntries(attempts) }
          : {}),
        ...(dailySite ? { dailySite } : {}),
      })
    : undefined;
  return {
    status: failed > 0 ? "partial" : idle ? "skipped" : "success",
    summary: {
      ...summary,
      failed,
      live,
      historyRows: (run?.historyRows ?? 0) - rowsBefore,
    },
    ...(stopped ? { stopped } : {}),
    ...(nextCheckpoint ? { checkpoint: nextCheckpoint } : {}),
  };
}
