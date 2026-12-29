import { createDatabaseRuntime } from "@/lib/db";
import type {
  ScheduledTaskContext,
  ScheduledTaskOutcome,
  ScheduledTaskStopReason,
} from "@/lib/edge/scheduled-tasks/runner";
import {
  createSubrequestBudget,
  resolveSubrequestLimit,
  withSubrequestBudget,
} from "@/lib/edge/scheduled-tasks/subrequest-budget";
import type { Env } from "@/lib/edge/types";
import { dueInsightDay, insightDayAt } from "@/lib/insights/calendar";
import type { InsightDay } from "@/lib/insights/day-summary";
import { type InsightLevel, MIN_INSIGHT_DAYS } from "@/lib/insights/detect";
import {
  analyzeInsightDays,
  type InsightRecord,
  insightSeriesOf,
  SERIES_DAYS_AFTER,
} from "@/lib/insights/lifecycle";
import { sendLiveInsights } from "@/lib/notifications/edge/notification-task";

import {
  buildInsightDays,
  findMissingInsightDays,
  INSIGHT_DAY_CHUNK,
  insightDayChunkSize,
  readFirstInsightDay,
  readInsightDays,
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

/** Subrequests needed after day chunks to read recent insights, read days, and store results. */
const ANALYSIS_FINISH_SUBREQUESTS = 4;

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
  readonly shouldStop: () => boolean;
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

async function analyzeSite(
  env: Env,
  settings: InsightSettingsRow,
  lastDay: number,
  run: RunState,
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
          firstDay + MIN_INSIGHT_DAYS - 1,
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
    const { missing, outdated, hasGoals } = await findMissingInsightDays(
      env,
      range,
    );
    // Visits that ended late still belong to the day before.
    const recent =
      after < lastDay
        ? [after, lastDay - 1, lastDay].filter((day) => day >= range.firstDay)
        : [];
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
          );
          if (maxDays < 1) {
            run.stopForBudget?.();
            return { result: "stopped", days: 0, changes: 0 };
          }
          const chunkEnd = Math.min(runEnd, cursor + maxDays - 1);
          const rows = await buildInsightDays(env, {
            siteId,
            timeZone,
            firstDay: cursor,
            lastDay: chunkEnd,
          });
          if (isLong || !isRequired) run.historyRows += rows;
          cursor = chunkEnd + 1;
        }
        if (stoppedOutdated) break;
      }
      if (stoppedOutdated) break;
    }
  }

  if (run.shouldStop()) return { result: "stopped", days: 0, changes: 0 };
  if (
    run.remainingSubrequests &&
    run.remainingSubrequests() < ANALYSIS_FINISH_SUBREQUESTS
  ) {
    run.stopForBudget?.();
    return { result: "stopped", days: 0, changes: 0 };
  }

  const levels = JSON.parse(settings.levels) as InsightLevel[];
  const known = await readRecentInsights(env, siteId, from);
  const before = new Map(
    known.map((insight) => [insight.id, JSON.stringify(insight)]),
  );
  const analysis =
    from <= lastDay
      ? analyzeInsightDays({
          days: withoutGaps(
            await readInsightDays(env, {
              siteId,
              timeZone,
              firstDay: from - DAYS_READ,
              lastDay,
            }),
            lastDay,
          ),
          firstDay: from,
          insights: known,
          levels,
          createId: () => crypto.randomUUID(),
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
    insights: [...analysis.insights, ...withCharts].filter(
      (insight) => before.get(insight.id) !== JSON.stringify(insight),
    ),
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
 * What cannot wait for the analysis comes first, and who asked for it hears
 * about it right away. Failing here must not keep sites from being analyzed.
 */
async function checkLastHours(context: ScheduledTaskContext) {
  const result = { live: 0, liveFailed: 0 };
  try {
    const { changes, failed } = await runLiveInsights(context);
    result.live = changes;
    result.liveFailed = failed;
    if (!context.shouldStop?.()) {
      result.liveFailed += await sendLiveInsights(context);
    }
  } catch (error) {
    result.liveFailed += 1;
    await context.logger.error(
      "live_check_failed",
      "The last hours could not be checked",
      {
        error: error instanceof Error ? error.message.slice(0, 500) : "unknown",
      },
    );
  }
  return result;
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
  const attempts = new Map<string, number>();
  let run: RunState | undefined;
  let rowsBefore = 0;
  let stopped = stopReason();
  if (!stopped) {
    try {
      const onboarding = await startInsightsOfNewSites(env, {
        shouldStop: stopReason,
        subrequestBudget: budget,
      });
      if (onboarding.stopped && !stopReason()) budgetStopped = true;
    } catch (error) {
      summary.failed += 1;
      await logger.warn?.(
        "onboarding_failed",
        "Could not start insights for new sites",
        {
          error:
            error instanceof Error ? error.message.slice(0, 500) : "unknown",
        },
      );
    }
    stopped = stopReason();
  }
  const { live, liveFailed } = stopped
    ? { live: 0, liveFailed: 0 }
    : await checkLastHours(taskContext);
  if (!stopped) stopped = stopReason();

  while (!stopped) {
    const now = Date.now();
    let enabledSettings: InsightSettingsRow[];
    try {
      // Read again each time: people may have asked for more in the meantime.
      enabledSettings = await readEnabledInsightSettings(env);
    } catch (error) {
      summary.failed += 1;
      await logger.warn?.(
        "settings_read_failed",
        "Could not read enabled insight settings",
        {
          error:
            error instanceof Error ? error.message.slice(0, 500) : "unknown",
        },
      );
      break;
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
        summary.failed += 1;
        await logger.warn?.(
          "history_rows_read_failed",
          "Could not read insight history row count",
          {
            error:
              error instanceof Error ? error.message.slice(0, 500) : "unknown",
          },
        );
        break;
      }
      run = {
        historyRows: rowsBefore,
        shouldStop: () => stopReason() !== null,
        ...(budget
          ? {
              remainingSubrequests: () => budget.remaining(),
              stopForBudget: () => {
                budgetStopped = true;
              },
            }
          : {}),
      };
    }
    try {
      const { result, days, changes } = await analyzeSite(
        env,
        next.settings,
        next.day,
        run,
      );
      attempts.set(siteId, result === "budget" ? 3 : next.tries + 1);
      if (result === "done") {
        summary.sitesProcessed += 1;
        summary.days += days;
        summary.changes += changes;
      } else if (result === "budget") summary.waiting += 1;
    } catch (error) {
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
  const idle = !stopped && attempts.size === 0 && live === 0;
  return {
    status: failed > 0 ? "partial" : idle ? "skipped" : "success",
    summary: {
      ...summary,
      failed,
      live,
      historyRows: (run?.historyRows ?? 0) - rowsBefore,
    },
    ...(stopped ? { stopped } : {}),
  };
}
