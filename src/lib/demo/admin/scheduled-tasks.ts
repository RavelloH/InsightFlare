import { fnv1a, mulberry32, sInt } from "@/lib/demo/generators/utils";
import { demoPage } from "@/lib/demo/realtime/pagination";
import {
  getScheduledTaskDefinition,
  SCHEDULED_TASKS,
} from "@/lib/edge/scheduled-tasks/registry";
import {
  DEFAULT_RETENTION_CONFIG,
  normalizeRetentionConfig,
} from "@/lib/retention";
import {
  isDailyTaskTime,
  nextTaskRunAt,
  resolveDefaultTaskSchedule,
  resolveTaskSchedule,
} from "@/lib/scheduled-task-schedule";
import {
  type ScheduledTaskDefinitionInfo,
  type ScheduledTaskRun,
  type ScheduledTaskRunGroup,
  type ScheduledTaskRunLog,
  type ScheduledTasksData,
  type ScheduledTaskStatus,
  type ScheduledTaskSummary,
} from "@/lib/scheduled-tasks";

import { DAY_MS } from "./users";
const DEMO_SCHEDULED_TASK_DEFINITIONS: readonly ScheduledTaskDefinitionInfo[] =
  SCHEDULED_TASKS;
let demoScheduledTaskRetention = { ...DEFAULT_RETENTION_CONFIG };
const demoScheduledTaskEnabled = new Map<string, boolean>();
const demoDailyTimes = new Map<string, string>();
const DEMO_MANUAL_RUN_MS = 6_000;
/** Newest last. */
const demoManualRuns: Array<{
  taskKey: string;
  startedAt: number;
  stoppedAt?: number;
}> = [];
/** Null when the task does not support the action or is in the wrong state. */
export function controlDemoScheduledTask(
  taskKey: unknown,
  action: unknown,
): true | null {
  const task = getScheduledTaskDefinition(String(taskKey));
  if (!task) return null;
  const now = Date.now();
  const active = demoManualRuns.find(
    (run) =>
      run.taskKey === task.key &&
      run.stoppedAt === undefined &&
      now < run.startedAt + DEMO_MANUAL_RUN_MS,
  );
  if (action === "run" && task.manualRun && !active) {
    demoManualRuns.push({ taskKey: task.key, startedAt: now });
    return true;
  }
  if (action === "stop" && task.stoppable && active) {
    active.stoppedAt = now;
    return true;
  }
  return null;
}
export function updateDemoScheduledTasks(input: {
  taskKey?: unknown;
  enabled?: unknown;
  dailyTime?: unknown;
  retention?: Record<string, unknown>;
  retentionDays?: unknown;
}): void {
  if (typeof input.taskKey === "string" && input.enabled !== undefined) {
    const enabled =
      typeof input.enabled === "boolean"
        ? input.enabled
        : Number(input.enabled) !== 0;
    demoScheduledTaskEnabled.set(input.taskKey, enabled);
  }
  const dailyTask = DEMO_SCHEDULED_TASK_DEFINITIONS.find(
    (task) =>
      task.key === input.taskKey && task.internalSchedule.kind === "daily",
  );
  if (dailyTask && input.dailyTime === null)
    demoDailyTimes.delete(dailyTask.key);
  else if (dailyTask && isDailyTaskTime(input.dailyTime))
    demoDailyTimes.set(dailyTask.key, input.dailyTime);
  const retentionPatch = { ...(input.retention ?? {}) };
  if (input.retentionDays !== undefined) {
    retentionPatch.scheduledTaskLogsDays = input.retentionDays;
  }
  if (Object.keys(retentionPatch).length > 0) {
    demoScheduledTaskRetention = normalizeRetentionConfig({
      ...demoScheduledTaskRetention,
      ...retentionPatch,
    });
  }
}
const DEMO_SCHEDULED_TICK_MS = 30 * 60 * 1000;
const DEMO_SCHEDULED_TICKS = 30 * 24 * 2;
function demoScheduledTaskStatus(
  taskKey: string,
  index: number,
): ScheduledTaskStatus {
  if (taskKey === "notification_tick") {
    if (index > 0 && index % 29 === 0) return "failed";
    if (index % 17 === 0) return "partial";
    if (index % 11 === 0) return "skipped";
    return "success";
  }
  if (taskKey === "visit_hourly_rollup") {
    if (index > 0 && index % 37 === 0) return "failed";
    if (index % 23 === 0) return "partial";
    if (index % 19 === 0) return "skipped";
    return "success";
  }
  if (index > 0 && index % 13 === 0) return "partial";
  if (index > 0 && index % 17 === 0) return "skipped";
  return "success";
}
function demoScheduledRuns(now: number): ScheduledTaskRun[] {
  const runs: ScheduledTaskRun[] = [];
  const latestTick =
    Math.floor(now / DEMO_SCHEDULED_TICK_MS) * DEMO_SCHEDULED_TICK_MS;
  const retentionMs = demoScheduledTaskRetention.scheduledTaskLogsDays * DAY_MS;
  let runIndex = 0;

  const pushRun = (input: {
    definition: (typeof DEMO_SCHEDULED_TASK_DEFINITIONS)[number];
    index: number;
    scheduledAt: number;
    startedAt: number;
    status: ScheduledTaskStatus;
    summary: Record<string, unknown>;
    durationMs: number;
  }) => {
    const { definition, index, scheduledAt, startedAt, status, summary } =
      input;
    const durationMs = input.durationMs;
    runs.push({
      id: `demo-run-${String(runIndex++).padStart(5, "0")}`,
      invocationId: `demo-invocation-${String(index).padStart(5, "0")}`,
      taskKey: definition.key,
      taskName: definition.name,
      triggerType: "cron",
      status,
      scheduledAt,
      startedAt,
      finishedAt: startedAt + durationMs,
      durationMs,
      scopeType: "system",
      scopeId: null,
      summary,
      errorName:
        status === "failed"
          ? definition.key === "visit_hourly_rollup"
            ? "D1BatchError"
            : "TaskError"
          : null,
      errorMessage:
        status === "failed"
          ? definition.key === "visit_hourly_rollup"
            ? "D1 batch rejected while updating one site rollup"
            : "Task failed while processing the scheduled workload"
          : status === "partial"
            ? "One subtask failed; remaining work completed"
            : null,
      workerVersion: "demo",
      createdAt: startedAt,
      expiresAt: startedAt + retentionMs,
    });
  };

  for (const [index, manual] of demoManualRuns.entries()) {
    const finishedAt =
      manual.stoppedAt ?? manual.startedAt + DEMO_MANUAL_RUN_MS;
    const running = now < finishedAt;
    runs.push({
      id: `demo-manual-run-${index}`,
      invocationId: `demo-manual-invocation-${index}`,
      taskKey: manual.taskKey,
      taskName: getScheduledTaskDefinition(manual.taskKey)!.name,
      triggerType: "manual",
      status: running
        ? "running"
        : manual.stoppedAt === undefined
          ? "success"
          : "partial",
      scheduledAt: null,
      startedAt: manual.startedAt,
      finishedAt: running ? null : finishedAt,
      durationMs: running ? null : finishedAt - manual.startedAt,
      scopeType: "system",
      scopeId: null,
      summary: manual.stoppedAt === undefined ? {} : { stopped: "requested" },
      errorName: null,
      errorMessage: null,
      workerVersion: "demo",
      createdAt: manual.startedAt,
      expiresAt: manual.startedAt + retentionMs,
    });
  }

  for (let index = 0; index < DEMO_SCHEDULED_TICKS; index += 1) {
    const scheduledAt = latestTick - index * DEMO_SCHEDULED_TICK_MS;
    const tickOffset = sInt(
      mulberry32(fnv1a(`scheduled-tick:${index}:offset`)),
      8_000,
      90_000,
    );
    const upgrade = DEMO_SCHEDULED_TASK_DEFINITIONS.find(
      (task) => task.key === "background_upgrade",
    )!;
    pushRun({
      definition: upgrade,
      index,
      scheduledAt,
      startedAt: scheduledAt + tickOffset,
      status: "skipped",
      durationMs: 2,
      summary: { status: "absent" },
    });
    const events = DEMO_SCHEDULED_TASK_DEFINITIONS.find(
      (task) => task.key === "event_hourly_rollup",
    )!;
    const eventRng = mulberry32(fnv1a(`event-run:${index}`));
    const eventIdle = index > 0 && index % 11 === 0;
    const steps = eventIdle ? 0 : sInt(eventRng, 1, 8),
      published = sInt(eventRng, 0, Math.floor(steps / 2));
    const eventDuration = eventIdle ? 2 : sInt(eventRng, 30, 120);
    pushRun({
      definition: events,
      index,
      scheduledAt,
      startedAt: scheduledAt + tickOffset + 3_000,
      status: eventIdle ? "skipped" : "success",
      durationMs: eventDuration,
      summary: {
        sites: Math.min(steps, 3),
        steps,
        published,
        skipped: 0,
        stale: 0,
        failed: 0,
        loopback: 1,
        calls: steps,
        statements: steps * 6 + 2,
        rowsRead: steps * 120 + 4,
        rowsWritten: steps * 3,
        coordinatorStatements: 2,
        coordinatorRowsRead: 4,
        coordinatorRowsWritten: 0,
        unmeteredStatements: 0,
        unmeteredCalls: 0,
        durationMs: eventDuration,
        maxCallMs: steps ? Math.ceil(eventDuration / steps) : 0,
        budgetExhausted: Number(steps === 8),
      },
    });
    const insights = DEMO_SCHEDULED_TASK_DEFINITIONS.find(
      (task) => task.key === "site_insights",
    )!;
    const insightRng = mulberry32(fnv1a(`insight-run:${index}`));
    // Sites are analyzed in the early morning.
    const analyzed =
      new Date(scheduledAt).getUTCHours() < 6 ? sInt(insightRng, 0, 3) : 0;
    pushRun({
      definition: insights,
      index,
      scheduledAt,
      startedAt: scheduledAt + tickOffset + 1_000,
      status: analyzed ? "success" : "skipped",
      durationMs: analyzed ? analyzed * sInt(insightRng, 400, 900) : 3,
      summary: {
        sitesProcessed: analyzed,
        days: analyzed,
        changes: analyzed ? sInt(insightRng, 0, 2) : 0,
        failed: 0,
        waiting: 0,
        historyRows: 0,
      },
    });
    const notification = DEMO_SCHEDULED_TASK_DEFINITIONS.find(
      (task) => task.key === "notification_tick",
    )!;
    const notificationStatus = demoScheduledTaskStatus(notification.key, index);
    const notificationRng = mulberry32(fnv1a(`notification-run:${index}`));
    const rulesScanned =
      notificationStatus === "skipped" ? 0 : sInt(notificationRng, 3, 12);
    pushRun({
      definition: notification,
      index,
      scheduledAt,
      startedAt: scheduledAt + tickOffset,
      status: notificationStatus,
      durationMs:
        notificationStatus === "skipped"
          ? sInt(notificationRng, 120, 380)
          : sInt(notificationRng, 600, 2_400),
      summary: {
        rulesScanned,
        rulesChecked: rulesScanned,
        rulesTriggered:
          notificationStatus === "skipped" ? 0 : sInt(notificationRng, 0, 4),
        rulesSkipped: notificationStatus === "skipped" ? rulesScanned : 0,
        messagesCreated:
          notificationStatus === "skipped" ? 0 : sInt(notificationRng, 0, 3),
        emailFailed: notificationStatus === "partial" ? 1 : 0,
      },
    });

    if (scheduledAt % (60 * 60 * 1000) === 0) {
      const hourly = DEMO_SCHEDULED_TASK_DEFINITIONS.find(
        (task) => task.key === "visit_hourly_rollup",
      )!;
      const hourlyStatus = demoScheduledTaskStatus(hourly.key, index);
      const hourlyRng = mulberry32(fnv1a(`hourly-run:${index}`));
      const processedSites =
        hourlyStatus === "skipped" ? 0 : sInt(hourlyRng, 7, 12);
      const failedSites =
        hourlyStatus === "failed" ? 3 : hourlyStatus === "partial" ? 1 : 0;
      const hoursAggregated =
        hourlyStatus === "skipped"
          ? 0
          : processedSites * sInt(hourlyRng, 4, 14);
      pushRun({
        definition: hourly,
        index,
        scheduledAt,
        startedAt: scheduledAt + tickOffset + 2_000,
        status: hourlyStatus,
        durationMs:
          hourlyStatus === "skipped"
            ? sInt(hourlyRng, 140, 420)
            : sInt(hourlyRng, 1_300, 7_800),
        summary: {
          cutoffMs: scheduledAt - 12 * 60 * 60 * 1000,
          candidateSites: processedSites + (hourlyStatus === "skipped" ? 0 : 1),
          sitesProcessed: processedSites,
          sitesFailed: failedSites,
          sitesBlockedByOpenVisit: hourlyStatus === "partial" ? 1 : 0,
          hoursAggregated,
          rollupRowsWritten:
            hourlyStatus === "skipped"
              ? 0
              : hoursAggregated - sInt(hourlyRng, 0, 6),
        },
      });
    }

    if (scheduledAt % DAY_MS === 0) {
      const maintenance = DEMO_SCHEDULED_TASK_DEFINITIONS.find(
        (task) => task.key === "database_maintenance",
      )!;
      const maintenanceIndex = Math.floor(
        index / (DAY_MS / DEMO_SCHEDULED_TICK_MS),
      );
      const maintenanceStatus = demoScheduledTaskStatus(
        maintenance.key,
        maintenanceIndex,
      );
      const maintenanceRng = mulberry32(
        fnv1a(`maintenance-run:${maintenanceIndex}`),
      );
      pushRun({
        definition: maintenance,
        index,
        scheduledAt,
        startedAt: scheduledAt + tickOffset + 4_000,
        status: maintenanceStatus,
        durationMs: sInt(maintenanceRng, 900, 3_200),
        summary: {
          logsDeleted:
            maintenanceStatus === "skipped" ? 0 : sInt(maintenanceRng, 12, 80),
          runsDeleted:
            maintenanceStatus === "skipped" ? 0 : sInt(maintenanceRng, 0, 12),
          notificationsDeleted:
            maintenanceStatus === "skipped" ? 0 : sInt(maintenanceRng, 0, 20),
          staleRunsMarkedFailed:
            maintenanceStatus === "partial" ? 1 : sInt(maintenanceRng, 0, 2),
        },
      });
    }
  }
  return runs.sort((left, right) => right.startedAt - left.startedAt);
}
function demoScheduledLogs(run: ScheduledTaskRun): ScheduledTaskRunLog[] {
  if (run.status === "skipped") return [];
  const summary = run.summary as Record<string, number>;
  const base = run.startedAt;
  const finishLog = {
    id: `${run.id}-log-3`,
    runId: run.id,
    taskKey: run.taskKey,
    sequence: 3,
    level: run.status === "failed" ? ("error" as const) : ("info" as const),
    event: run.status === "failed" ? "error" : "finish",
    message:
      run.status === "failed"
        ? (run.errorMessage ?? "Task failed")
        : "Task run finished",
    data: { status: run.status, durationMs: run.durationMs as number },
    createdAt: run.finishedAt as number,
  } satisfies ScheduledTaskRunLog;
  const rows: ScheduledTaskRunLog[] = [
    {
      id: `${run.id}-log-1`,
      runId: run.id,
      taskKey: run.taskKey,
      sequence: 1,
      level: "info",
      event: "start",
      message: "Task run started",
      data: { triggerType: run.triggerType, scheduledAt: run.scheduledAt },
      createdAt: base,
    },
    {
      id: `${run.id}-log-2`,
      runId: run.id,
      taskKey: run.taskKey,
      sequence: 2,
      level: "info",
      event:
        run.taskKey === "notification_tick"
          ? "notification_candidates"
          : run.taskKey === "database_maintenance"
            ? "database_maintenance_finish"
            : run.taskKey === "event_hourly_rollup"
              ? "event_aggregation_completed"
              : run.taskKey === "site_insights"
                ? "sites_analyzed"
                : "aggregation_candidates",
      message:
        run.taskKey === "notification_tick"
          ? "Loaded due notification rules"
          : run.taskKey === "database_maintenance"
            ? "Database maintenance finished"
            : run.taskKey === "event_hourly_rollup"
              ? "Event hourly aggregation completed"
              : run.taskKey === "site_insights"
                ? "Sites analyzed"
                : "Aggregation candidates loaded",
      data:
        run.taskKey === "notification_tick"
          ? { count: summary.rulesScanned ?? 0 }
          : run.taskKey === "database_maintenance"
            ? {
                logsDeleted: summary.logsDeleted,
                runsDeleted: summary.runsDeleted,
                notificationsDeleted: summary.notificationsDeleted,
              }
            : run.taskKey === "event_hourly_rollup" ||
                run.taskKey === "site_insights"
              ? run.summary
              : {
                  candidateSites: summary.candidateSites ?? 0,
                  lagHours: 12,
                  maxHoursPerSite: 168,
                },
      createdAt: base + 120,
    },
  ];
  if (run.finishedAt === null) return rows.slice(0, 1);
  if (
    run.status === "failed" ||
    (run.status === "partial" && run.summary.stopped === undefined)
  ) {
    rows.push({
      id: `${run.id}-log-extra`,
      runId: run.id,
      taskKey: run.taskKey,
      sequence: 3,
      level: run.status === "failed" ? "error" : "warn",
      event:
        run.taskKey === "notification_tick"
          ? "notification_rule_failed"
          : run.taskKey === "database_maintenance"
            ? "database_maintenance_warning"
            : "site_aggregation_failed",
      message: run.errorMessage ?? "A subtask failed",
      data: { error: run.errorMessage ?? "Unknown task failure" },
      createdAt: base + 360,
    });
  }
  rows.push({ ...finishLog, sequence: rows.length + 1 });
  return rows.sort((left, right) => left.sequence - right.sequence);
}
function demoRunGroupKey(run: ScheduledTaskRun): string {
  return run.scheduledAt !== null
    ? `${run.triggerType}:${run.scheduledAt}`
    : run.invocationId;
}
function demoAggregateRunSummary(
  runs: ScheduledTaskRun[],
): Record<string, unknown> {
  const summary: Record<string, unknown> = {};
  for (const run of runs) {
    for (const [key, value] of Object.entries(run.summary)) {
      if (typeof value !== "number" || !Number.isFinite(value)) continue;
      summary[key] = Number(summary[key] ?? 0) + value;
    }
  }
  return summary;
}
function demoSubtaskCount(run: ScheduledTaskRun): number {
  const summary = run.summary;
  const key = Object.prototype.hasOwnProperty.call(summary, "rulesScanned")
    ? "rulesScanned"
    : Object.prototype.hasOwnProperty.call(summary, "candidateSites")
      ? "candidateSites"
      : Object.prototype.hasOwnProperty.call(summary, "sitesProcessed")
        ? "sitesProcessed"
        : null;
  const value = key ? summary[key] : 0;
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}
function demoGroupStatus(runs: ScheduledTaskRun[]): ScheduledTaskStatus {
  if (runs.some((run) => run.status === "failed")) return "failed";
  if (runs.some((run) => run.status === "running")) return "running";
  if (runs.some((run) => run.status === "partial")) return "partial";
  const skipped = runs.filter((run) => run.status === "skipped").length;
  const successful = runs.filter((run) => run.status === "success").length;
  if (skipped > 0 && successful === 0) return "skipped";
  return "success";
}
function demoScheduledRunGroups(
  runs: ScheduledTaskRun[],
): ScheduledTaskRunGroup[] {
  const grouped = new Map<string, ScheduledTaskRun[]>();
  for (const run of runs) {
    const key = demoRunGroupKey(run);
    const groupRuns = grouped.get(key) ?? [];
    groupRuns.push(run);
    grouped.set(key, groupRuns);
  }
  return Array.from(grouped.entries())
    .map(([id, groupRuns]) => {
      const orderedRuns = [...groupRuns].sort(
        (left, right) =>
          left.startedAt - right.startedAt ||
          left.taskKey.localeCompare(right.taskKey),
      );
      const startedAt = Math.min(...orderedRuns.map((run) => run.startedAt));
      const finishedValues = orderedRuns.map((run) => run.finishedAt);
      const finishedAt = finishedValues.some((value) => value === null)
        ? null
        : Math.max(...(finishedValues as number[]));
      return {
        id,
        triggerType: orderedRuns[0]?.triggerType ?? "cron",
        status: demoGroupStatus(orderedRuns),
        scheduledAt: orderedRuns[0]?.scheduledAt ?? null,
        startedAt,
        finishedAt,
        durationMs:
          finishedAt === null ? null : Math.max(0, finishedAt - startedAt),
        taskCount: orderedRuns.length,
        subtaskCount: orderedRuns.reduce(
          (total, run) => total + demoSubtaskCount(run),
          0,
        ),
        successCount: countByStatus(orderedRuns, "success"),
        partialCount: countByStatus(orderedRuns, "partial"),
        failedCount: countByStatus(orderedRuns, "failed"),
        skippedCount: countByStatus(orderedRuns, "skipped"),
        runningCount: countByStatus(orderedRuns, "running"),
        logsCount: orderedRuns.reduce(
          (count, run) => count + demoScheduledLogs(run).length,
          0,
        ),
        summary: demoAggregateRunSummary(orderedRuns),
        runs: orderedRuns,
      };
    })
    .sort((left, right) => right.startedAt - left.startedAt);
}
function countByStatus<T extends { status: ScheduledTaskStatus }>(
  runs: T[],
  status: ScheduledTaskStatus,
) {
  return runs.filter((run) => run.status === status).length;
}
function demoTaskSchedule(
  definition: (typeof DEMO_SCHEDULED_TASK_DEFINITIONS)[number],
) {
  const time = demoDailyTimes.get(definition.key);
  return resolveTaskSchedule(
    definition.internalSchedule,
    time ? { kind: "daily", timezone: "UTC", time } : {},
    0,
  );
}
function demoNextRunAt(
  definition: (typeof DEMO_SCHEDULED_TASK_DEFINITIONS)[number],
  now: number,
): number {
  return (
    nextTaskRunAt(demoTaskSchedule(definition), Math.floor(now / 1000)) * 1000
  );
}
function demoTaskSummary(
  definition: (typeof DEMO_SCHEDULED_TASK_DEFINITIONS)[number],
  runs: ScheduledTaskRun[],
  now: number,
): ScheduledTaskSummary {
  const taskRuns = runs.filter((run) => run.taskKey === definition.key);
  const success30d = countByStatus(taskRuns, "success");
  const durations = taskRuns
    .map((run) => run.durationMs)
    .filter((value): value is number => typeof value === "number");
  const enabled =
    demoScheduledTaskEnabled.get(definition.key) ?? definition.enabled;
  return {
    ...definition,
    scheduleConfig: demoTaskSchedule(definition),
    defaultSchedule: resolveDefaultTaskSchedule(definition.internalSchedule, 0),
    enabled,
    active: taskRuns.some((run) => run.status === "running"),
    manualRun: definition.manualRun === true,
    stoppable: definition.stoppable === true,
    lastRun: taskRuns[0] ?? null,
    runs30d: taskRuns.length,
    success30d,
    partial30d: countByStatus(taskRuns, "partial"),
    failed30d: countByStatus(taskRuns, "failed"),
    skipped30d: countByStatus(taskRuns, "skipped"),
    running: countByStatus(taskRuns, "running"),
    successRate30d: taskRuns.length > 0 ? success30d / taskRuns.length : null,
    nextRunAt: enabled ? demoNextRunAt(definition, now) : null,
    avgDurationMs:
      durations.length > 0
        ? durations.reduce((sum, value) => sum + value, 0) / durations.length
        : null,
  };
}
export function generateDemoScheduledTasks(
  params: Record<string, string | number>,
): ScheduledTasksData {
  const now = Date.now();
  const allRuns = demoScheduledRuns(now);
  const allGroups = demoScheduledRunGroups(allRuns);
  const status = String(params.status || "");
  const filteredRuns = allGroups.filter(
    (run) => !status || run.status === status,
  );
  const runsPage = demoPage(
    filteredRuns,
    params,
    {
      operation: "scheduled-runs",
      status,
      sort: "startedAt:desc,groupId:asc",
    },
    50,
    100,
  );
  const runs = runsPage.items;
  const requestedRunId = String(params.runId || "");
  const selectedRun =
    (requestedRunId
      ? (filteredRuns.find((run) => run.id === requestedRunId) ??
        filteredRuns.find((group) =>
          group.runs.some((run) => run.id === requestedRunId),
        ) ??
        null)
      : runs[0]) ?? null;
  const runs24h = allGroups.filter(
    (run) => run.startedAt >= now - 24 * 60 * 60 * 1000,
  );
  const success24h = countByStatus(runs24h, "success");
  return {
    ok: true,
    generatedAt: now,
    retentionDays: demoScheduledTaskRetention.scheduledTaskLogsDays,
    retention: { ...demoScheduledTaskRetention },
    tasks: DEMO_SCHEDULED_TASK_DEFINITIONS.map((task) =>
      demoTaskSummary(task, allRuns, now),
    ),
    runs: {
      items: runs,
      pagination: runsPage.pagination,
    },
    selectedRun,
    logs: (() => {
      const items = selectedRun
        ? selectedRun.runs.flatMap((run) => demoScheduledLogs(run))
        : [];
      const logPage = demoPage(
        items,
        { ...params, cursor: params.logCursor ?? "" },
        {
          operation: "scheduled-run-logs",
          runId: selectedRun?.id ?? null,
          sort: "runStartedAt:asc,runId:asc,sequence:asc,logId:asc",
        },
        200,
        200,
      );
      return {
        items: logPage.items,
        pagination: logPage.pagination,
      };
    })(),
    health: {
      totalRuns24h: runs24h.length,
      failedRuns24h: countByStatus(runs24h, "failed"),
      partialRuns24h: countByStatus(runs24h, "partial"),
      runningRuns: countByStatus(runs24h, "running"),
      staleRunningRuns: 0,
      successRate24h: runs24h.length > 0 ? success24h / runs24h.length : null,
      lastRunAt: allRuns[0]?.startedAt ?? null,
    },
  };
}
