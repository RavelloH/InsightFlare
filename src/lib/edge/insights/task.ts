import { createDatabaseRuntime } from "@/lib/db";
import { queryGoalDefinitionsPage } from "@/lib/edge/analytics/providers/d1/internal/goals";
import type {
  ScheduledTaskContext,
  ScheduledTaskOutcome,
} from "@/lib/edge/scheduled-tasks/runner";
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
import { sendLiveInsights } from "@/lib/notifications/edge/notification-task";

import { explainInsights } from "./causes";
import {
  buildInsightDays,
  findMissingInsightDays,
  INSIGHT_DAY_CHUNK,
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

/** Days in a row, at most as many as are counted together. */
function chunksOf(days: readonly number[]): [number, number][] {
  const chunks: [number, number][] = [];
  for (const day of [...new Set(days)].sort((left, right) => left - right)) {
    const last = chunks.at(-1);
    if (
      last &&
      last[1] === day - 1 &&
      last[1] - last[0] + 1 < INSIGHT_DAY_CHUNK
    )
      last[1] = day;
    else chunks.push([day, day]);
  }
  return chunks;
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
    const { missing, outdated } = await findMissingInsightDays(env, range);
    // Visits that ended late still belong to the day before.
    const recent =
      after < lastDay
        ? [after, lastDay - 1, lastDay].filter((day) => day >= range.firstDay)
        : [];
    const needed = chunksOf([...missing, ...recent]);
    const isLong = missing.length > INSIGHT_DAY_CHUNK;
    const required = new Set(needed.map(([day]) => day));
    const chunks = [
      ...needed,
      ...chunksOf(
        outdated.filter(
          (day) => !missing.includes(day) && !recent.includes(day),
        ),
      ),
    ];
    for (const [first, last] of chunks) {
      if (run.shouldStop()) return { result: "stopped", days: 0, changes: 0 };
      const isRequired = required.has(first);
      if (
        (isLong || !isRequired) &&
        run.historyRows >= MAX_HISTORY_ROWS_PER_DAY
      ) {
        if (isRequired) return { result: "budget", days: 0, changes: 0 };
        // Only goals are missing, which is no reason to wait with the rest.
        break;
      }
      const rows = await buildInsightDays(env, {
        siteId,
        timeZone,
        firstDay: first,
        lastDay: last,
      });
      if (isLong || !isRequired) run.historyRows += rows;
    }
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
 * What cannot wait for the analysis comes first, and who asked for it hears
 * about it right away. Failing here must not keep sites from being analyzed.
 */
async function checkLastHours(context: ScheduledTaskContext) {
  const result = { live: 0, liveFailed: 0 };
  try {
    const { changes, failed } = await runLiveInsights(context);
    result.live = changes;
    result.liveFailed = failed;
    result.liveFailed += await sendLiveInsights(context);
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
  const { env, logger } = context;
  const stopReason = () => context.shouldStop?.() ?? null;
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
  if (!stopped) await startInsightsOfNewSites(env);
  const { live, liveFailed } = stopped
    ? { live: 0, liveFailed: 0 }
    : await checkLastHours(context);

  while (!stopped) {
    const now = Date.now();
    // Read again each time: people may have asked for more in the meantime.
    const [next] = (await readEnabledInsightSettings(env))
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
      rowsBefore = await readHistoryRowsToday(env, now);
      run = {
        historyRows: rowsBefore,
        shouldStop: () => stopReason() !== null,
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
      await markInsightFailure(env, next.settings);
    }
    stopped = stopReason();
  }

  const failed = summary.failed + liveFailed;
  const idle = attempts.size === 0 && live === 0;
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
