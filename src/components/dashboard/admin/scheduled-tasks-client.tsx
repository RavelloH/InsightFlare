import { useEffect, useEffectEvent, useMemo, useState } from "react";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@insightflare/ui/alert-dialog";
import { AutoResizer } from "@insightflare/ui/auto-resizer";
import { AutoTransition } from "@insightflare/ui/auto-transition";
import { Badge } from "@insightflare/ui/badge";
import { Button } from "@insightflare/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@insightflare/ui/card";
import { DataTableSwitch } from "@insightflare/ui/data-table-switch";
import { MetricSummaryGrid } from "@insightflare/ui/metric-summary-grid";
import { PageHeading } from "@insightflare/ui/page-heading";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@insightflare/ui/select";
import { Spinner } from "@insightflare/ui/spinner";
import { TableCell, TableHead, TableRow } from "@insightflare/ui/table";
import { TableActionButton } from "@insightflare/ui/table-action-button";
import {
  RiAlarmWarningLine,
  RiCalendarScheduleLine,
  RiCheckboxCircleLine,
  RiCloseLine,
  RiPauseCircleLine,
  RiPlayCircleLine,
  RiRefreshLine,
  RiStopCircleLine,
  RiTimeLine,
} from "@remixicon/react";
import {
  infiniteQueryOptions,
  useInfiniteQuery,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { toast } from "sonner";

import { useDashboardTimeZone } from "@/components/dashboard/shell/dashboard-query-provider";
import { numberFormat, shortDateTimeWithSeconds } from "@/lib/dashboard/format";
import {
  consumeManagementSnapshot,
  type ScheduledTasksInitialData,
} from "@/lib/dashboard/management-data";
import { requestAdminService } from "@/lib/dashboard-api/client/admin-service";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
import type {
  ScheduledTaskRunGroup,
  ScheduledTasksData,
  ScheduledTaskStatus,
} from "@/lib/scheduled-tasks";

import {
  formatDuration,
  formatRate,
  localizedTaskInfo,
  RUN_PAGE_SIZE,
  ScheduledTaskRunLogDrawer,
  ScheduledTaskRunsTable,
  StatusBadge,
} from "./scheduled-tasks/runs";
type TaskRow = ScheduledTasksData["tasks"][number];
interface ScheduledTasksClientProps {
  locale: Locale;
  messages: AppMessages;
  userId: string;
  initialData?: ScheduledTasksInitialData | null;
  deferredData?: Promise<ScheduledTasksInitialData | null> | null;
}
const STATUS_OPTIONS: Array<ScheduledTaskStatus | "all"> = [
  "all",
  "running",
  "success",
  "partial",
  "failed",
  "skipped",
];
/** Most tasks end within seconds; a long one does not need close watching. */
const ACTIVE_TASK_POLL_MS = 3_000;
const LONG_TASK_POLL_MS = 15_000;
const LONG_TASK_AFTER_MS = 30_000;
const INITIAL_RUN_META = {
  limit: RUN_PAGE_SIZE,
  returned: 0,
  hasMore: false,
  nextCursor: null,
};
async function fetchScheduledTasks(params: {
  status?: string;
  runId?: string;
  limit?: number;
  cursor?: string | null;
  logLimit?: number;
  logCursor?: string | null;
  signal?: AbortSignal;
}): Promise<ScheduledTasksData> {
  const query: Record<string, string | number> = {
    limit: params.limit ?? RUN_PAGE_SIZE,
  };
  if (params.cursor) query.cursor = params.cursor;
  if (params.status && params.status !== "all") {
    query.status = params.status;
  }
  if (params.runId) {
    query.runId = params.runId;
  }
  if (params.logLimit) query.logLimit = params.logLimit;
  if (params.logCursor) query.logCursor = params.logCursor;
  return requestAdminService<ScheduledTasksData>("scheduled-tasks", {
    params: query,
    signal: params.signal,
  });
}
function newest(
  left: ScheduledTasksData | null | undefined,
  right: ScheduledTasksData | null | undefined,
): ScheduledTasksData | null {
  if (!left || !right) return left ?? right ?? null;
  return left.generatedAt > right.generatedAt ? left : right;
}
function hasActiveTask(data: ScheduledTasksData | null): boolean {
  return data?.tasks.some((task) => task.active) ?? false;
}
/** True for idle tasks and for those that have been running for a while. */
function isShortRunOver({ active, lastRun }: TaskRow): boolean {
  return (
    !active ||
    (lastRun?.status === "running" &&
      Date.now() - lastRun.startedAt > LONG_TASK_AFTER_MS)
  );
}
function appendUniqueRuns(
  current: ScheduledTaskRunGroup[],
  incoming: readonly ScheduledTaskRunGroup[],
): ScheduledTaskRunGroup[] {
  if (current.length === 0) return [...incoming];
  const seen = new Set(current.map((run) => run.id));
  const nextRuns = incoming.filter((run) => !seen.has(run.id));
  return nextRuns.length > 0 ? [...current, ...nextRuns] : current;
}
export function scheduledTasksQueryOptions(
  userId: string,
  status: string,
  deferred?: Promise<ScheduledTasksInitialData | null> | null,
  retainInFlight = false,
) {
  const key = ["dashboard", "scheduled-tasks", status, userId] as const;
  return infiniteQueryOptions({
    queryKey: key,
    queryFn: async (context): Promise<ScheduledTasksData> => {
      if (status === "all" && context.pageParam === null) {
        const snapshot = await consumeManagementSnapshot(
          context.client,
          key,
          deferred,
        );
        if (snapshot) return snapshot;
      }
      return fetchScheduledTasks({
        status,
        cursor: context.pageParam,
        limit: RUN_PAGE_SIZE,
        signal: retainInFlight ? undefined : context.signal,
      });
    },
    initialPageParam: null as string | null,
    getNextPageParam: (lastPage) =>
      lastPage.runs.pagination.hasMore
        ? lastPage.runs.pagination.nextCursor
        : undefined,
    staleTime: status === "all" ? 30_000 : 0,
  });
}

export function ScheduledTasksClient({
  locale,
  messages,
  userId,
  initialData = null,
  deferredData,
}: ScheduledTasksClientProps) {
  const t = messages.managementPages.scheduledTasks;
  const timeZone = useDashboardTimeZone();
  const [status, setStatus] = useState("all");
  const [selectedRunId, setSelectedRunId] = useState("");
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [updatingTaskKey, setUpdatingTaskKey] = useState<string | null>(null);
  const [disablingTask, setDisablingTask] = useState<TaskRow | null>(null);
  const queryClient = useQueryClient();
  const runsQuery = useInfiniteQuery({
    ...scheduledTasksQueryOptions(userId, status, deferredData),
    initialData:
      initialData && status === "all"
        ? {
            pages: [initialData],
            pageParams: [null],
          }
        : undefined,
    initialDataUpdatedAt: initialData?.fetchedAt,
    enabled: typeof window !== "undefined",
  });
  const runs = useMemo(
    () =>
      runsQuery.data?.pages.reduce<ScheduledTaskRunGroup[]>(
        (current, page) => appendUniqueRuns(current, page.runs.items),
        [],
      ) ?? [],
    [runsQuery.data?.pages],
  );
  const data = runsQuery.data?.pages.at(-1) ?? null;
  // While a task runs, only the task table is refreshed, so the page keeps its
  // place and does not fall back to skeletons every few seconds.
  const activeQueryKey = ["dashboard", "scheduled-tasks-active", userId];
  const { data: activeData } = useQuery({
    queryKey: activeQueryKey,
    queryFn: ({ signal }) => fetchScheduledTasks({ limit: 1, signal }),
    enabled: ({ state }) => hasActiveTask(newest(state.data, data)),
    staleTime: ACTIVE_TASK_POLL_MS,
    refetchInterval: ({ state }) =>
      newest(state.data, data)?.tasks.every(isShortRunOver)
        ? LONG_TASK_POLL_MS
        : ACTIVE_TASK_POLL_MS,
  });
  const latest = newest(activeData, data);
  const tasks = latest?.tasks ?? [];
  // The history and the totals follow once the last task has finished.
  const finishedAt =
    latest && latest === activeData && !hasActiveTask(latest)
      ? latest.generatedAt
      : 0;
  const { refetch: refetchRuns } = runsQuery;
  useEffect(() => {
    if (finishedAt > 0) void refetchRuns();
  }, [finishedAt, refetchRuns]);
  const runsMeta = data?.runs.pagination ?? INITIAL_RUN_META;
  const loadingInitial = runsQuery.isPending;
  const loadingMore = runsQuery.isFetchingNextPage;
  const error = runsQuery.isError && runs.length === 0;
  const appendError = runsQuery.isFetchNextPageError;
  const replacingRows =
    runsQuery.isPending ||
    (runsQuery.isFetching && !runsQuery.isFetchingNextPage);

  const loadNextPage = useEffectEvent(() => {
    if (
      loadingInitial ||
      loadingMore ||
      appendError ||
      !runsQuery.hasNextPage
    ) {
      return;
    }
    void runsQuery.fetchNextPage();
  });

  const detailQuery = useInfiniteQuery({
    queryKey: ["dashboard", "scheduled-task-run", selectedRunId, userId],
    queryFn: ({ pageParam, signal }) =>
      fetchScheduledTasks({
        runId: selectedRunId,
        limit: 1,
        cursor: null,
        logLimit: 200,
        logCursor: pageParam,
        signal,
      }),
    initialPageParam: null as string | null,
    getNextPageParam: (lastPage) =>
      lastPage.logs.pagination.hasMore
        ? lastPage.logs.pagination.nextCursor
        : undefined,
    enabled:
      typeof window !== "undefined" && drawerOpen && Boolean(selectedRunId),
  });
  const selectedRun =
    detailQuery.data?.pages.at(-1)?.selectedRun ??
    runs.find((run) => run.id === selectedRunId) ??
    null;
  const selectedLogs = selectedRun
    ? (detailQuery.data?.pages.flatMap((page) => page.logs.items) ?? [])
    : [];
  const detailLoading = detailQuery.isPending;
  const detailLoadingMore = detailQuery.isFetchingNextPage;
  const loadMoreLogs = useEffectEvent(() => {
    if (detailLoadingMore || !detailQuery.hasNextPage) return;
    void detailQuery.fetchNextPage();
  });

  useEffect(() => {
    if (!runsQuery.isError || runs.length > 0) return;
    const message =
      runsQuery.error instanceof Error ? runsQuery.error.message : t.loadFailed;
    toast.error(message || t.loadFailed);
  }, [
    runs.length,
    runsQuery.error,
    runsQuery.errorUpdatedAt,
    runsQuery.isError,
    t.loadFailed,
  ]);

  useEffect(() => {
    if (!detailQuery.isError) return;
    const message =
      detailQuery.error instanceof Error
        ? detailQuery.error.message
        : t.loadFailed;
    toast.error(message || t.loadFailed);
  }, [
    detailQuery.error,
    detailQuery.errorUpdatedAt,
    detailQuery.isError,
    t.loadFailed,
  ]);

  const resetSelection = () => {
    setSelectedRunId("");
    setDrawerOpen(false);
  };
  async function updateDailyTime(task: TaskRow, dailyTime: string | null) {
    setUpdatingTaskKey(task.key);
    try {
      await requestAdminService<ScheduledTasksData>("scheduled-tasks", {
        method: "PATCH",
        body: { taskKey: task.key, dailyTime },
      });
      await runsQuery.refetch();
      toast.success(t.taskStateSaved);
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : t.taskStateSaveFailed,
      );
    } finally {
      setUpdatingTaskKey(null);
    }
  }
  async function controlTask(task: TaskRow, action: "run" | "stop") {
    setUpdatingTaskKey(task.key);
    try {
      const current = await requestAdminService<ScheduledTasksData>(
        "scheduled-tasks",
        {
          method: "PATCH",
          params: { limit: 1 },
          body: { taskKey: task.key, action },
        },
      );
      queryClient.setQueryData(activeQueryKey, current);
      toast.success(action === "run" ? t.runStarted : t.stopRequested);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : t.actionFailed);
    } finally {
      setUpdatingTaskKey(null);
    }
  }
  function disableWarning(task: TaskRow): string | undefined {
    return t.disableWarnings[task.key as keyof typeof t.disableWarnings];
  }
  async function toggleTask(task: TaskRow) {
    setUpdatingTaskKey(task.key);
    try {
      await requestAdminService<ScheduledTasksData>("scheduled-tasks", {
        method: "PATCH",
        body: { taskKey: task.key, enabled: !task.enabled },
      });
      await runsQuery.refetch();
      toast.success(t.taskStateSaved);
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : t.taskStateSaveFailed,
      );
    } finally {
      setUpdatingTaskKey(null);
    }
  }
  const openRun = (run: ScheduledTaskRunGroup) => {
    setSelectedRunId(run.id);
    setDrawerOpen(true);
  };
  const failedOrPartial =
    (data?.health.failedRuns24h ?? 0) + (data?.health.partialRuns24h ?? 0);

  return (
    <div className="space-y-5">
      <PageHeading
        title={messages.managementNav.scheduledTasks}
        subtitle={t.subtitle}
        actions={
          <>
            <Select
              value={status}
              onValueChange={(value) => {
                setStatus(value);
                resetSelection();
              }}
            >
              <SelectTrigger className="w-36">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {STATUS_OPTIONS.map((option) => (
                  <SelectItem key={option} value={option}>
                    {option === "all" ? t.allStatuses : t.status[option]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Button
              type="button"
              variant="outline"
              className="gap-2"
              disabled={replacingRows}
              onClick={() => void runsQuery.refetch()}
            >
              <span className="inline-flex size-4 shrink-0 items-center justify-center">
                {replacingRows ? <Spinner /> : <RiRefreshLine />}
              </span>
              <AutoResizer
                initial={false}
                animateWidth
                animateHeight={false}
                className="inline-flex shrink-0 items-center"
              >
                <AutoTransition
                  className="inline-block"
                  duration={0.2}
                  type="fade"
                  initial={false}
                  presenceMode="wait"
                  customVariants={{
                    initial: { opacity: 0 },
                    animate: { opacity: 1 },
                    exit: { opacity: 0 },
                  }}
                >
                  <span key={replacingRows ? "loading" : "refresh"}>
                    {replacingRows ? messages.common.loading : t.refresh}
                  </span>
                </AutoTransition>
              </AutoResizer>
            </Button>
          </>
        }
      />

      <MetricSummaryGrid
        items={[
          {
            id: "runs-24h",
            icon: <RiCalendarScheduleLine />,
            label: t.runs24h,
            detailLoadingIndicator: "spinner",
            loading: replacingRows,
            value: data ? numberFormat(locale, data.health.totalRuns24h) : "—",
            detail: data
              ? `${t.retentionPrefix} ${data.retentionDays} ${t.days}`
              : "",
          },
          {
            id: "success-rate-24h",
            icon: <RiCheckboxCircleLine />,
            label: t.successRate24h,
            loading: replacingRows,
            value: formatRate(locale, data?.health.successRate24h ?? null),
            detail: t.successRateDescription,
            detailLoadingIndicator: "none",
            tone:
              data?.health.successRate24h == null
                ? "default"
                : data.health.successRate24h >= 0.95
                  ? "positive"
                  : "warning",
          },
          {
            id: "problem-runs-24h",
            icon: <RiAlarmWarningLine />,
            label: t.problemRuns24h,
            detailLoadingIndicator: "spinner",
            loading: replacingRows,
            value: data ? numberFormat(locale, failedOrPartial) : "—",
            detail: data
              ? `${t.failed}: ${numberFormat(locale, data.health.failedRuns24h)} / ${t.partial}: ${numberFormat(locale, data.health.partialRuns24h)}`
              : "",
            tone: !data
              ? "default"
              : data.health.failedRuns24h > 0
                ? "critical"
                : data.health.partialRuns24h > 0
                  ? "warning"
                  : "positive",
          },
          {
            id: "last-run",
            icon: <RiTimeLine />,
            label: t.lastRun,
            detailLoadingIndicator: "spinner",
            loading: replacingRows,
            value: data?.health.lastRunAt
              ? shortDateTimeWithSeconds(
                  locale,
                  data.health.lastRunAt,
                  timeZone,
                )
              : "--",
            detail: data?.health.staleRunningRuns
              ? `${t.staleRunning}: ${numberFormat(locale, data.health.staleRunningRuns)}`
              : data
                ? t.noStaleRunning
                : "",
            tone: data?.health.staleRunningRuns ? "warning" : "default",
          },
        ]}
      />

      <Card>
        <CardHeader>
          <CardTitle className="inline-flex items-center gap-2">
            <RiCalendarScheduleLine className="size-4" />
            {t.taskListTitle}
          </CardTitle>
          <CardDescription>{t.taskListDescription}</CardDescription>
        </CardHeader>
        <CardContent>
          <DataTableSwitch
            loading={replacingRows}
            hasContent={tasks.length > 0}
            loadingLabel={messages.common.loading}
            emptyLabel={error ? t.loadFailed : t.empty}
            colSpan={10}
            header={
              <TableRow>
                <TableHead>{t.task}</TableHead>
                <TableHead>{t.schedule}</TableHead>
                <TableHead>{t.enabled}</TableHead>
                <TableHead>{t.lastStatus}</TableHead>
                <TableHead className="text-right">{t.runs30d}</TableHead>
                <TableHead className="text-right">{t.successRate30d}</TableHead>
                <TableHead className="text-right">{t.avgDuration}</TableHead>
                <TableHead>{t.lastRun}</TableHead>
                <TableHead>{t.nextRun}</TableHead>
                <TableHead>{t.actions}</TableHead>
              </TableRow>
            }
            rows={tasks.map((task) => {
              const taskInfo = localizedTaskInfo(t, task);
              const defaultTime =
                task.defaultSchedule?.kind === "daily"
                  ? task.defaultSchedule.time
                  : undefined;
              return (
                <TableRow key={task.key}>
                  <TableCell>
                    <div className="min-w-0">
                      <div className="font-medium">{taskInfo.name}</div>
                      <div className="max-w-md truncate text-xs text-muted-foreground">
                        {taskInfo.description}
                      </div>
                    </div>
                  </TableCell>
                  <TableCell className="text-xs text-muted-foreground">
                    <div className="flex flex-col items-start gap-1.5">
                      {!(
                        task.scheduleConfig?.kind === "daily" && defaultTime
                      ) && <span>{taskInfo.schedule}</span>}
                      {task.scheduleConfig?.kind === "daily" && defaultTime && (
                        <Select
                          value={
                            task.scheduleConfig.time === defaultTime
                              ? "default"
                              : task.scheduleConfig.time
                          }
                          onValueChange={(value) =>
                            void updateDailyTime(
                              task,
                              value === "default" ? null : value,
                            )
                          }
                          disabled={updatingTaskKey === task.key || task.active}
                        >
                          <SelectTrigger
                            size="sm"
                            className="w-auto min-w-28 gap-2 font-mono"
                            aria-label={`${taskInfo.name}: ${t.dailyExecutionTime}`}
                          >
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value="default">
                              {t.defaultExecutionTime} · {defaultTime} UTC
                            </SelectItem>
                            {Array.from({ length: 48 }, (_, index) => {
                              const time = `${String(Math.floor(index / 2)).padStart(2, "0")}:${index % 2 ? "30" : "00"}`;
                              return time === defaultTime ? null : (
                                <SelectItem key={time} value={time}>
                                  {time} UTC
                                </SelectItem>
                              );
                            })}
                          </SelectContent>
                        </Select>
                      )}
                    </div>
                  </TableCell>
                  <TableCell>
                    <button
                      type="button"
                      className="cursor-pointer disabled:cursor-wait"
                      disabled={updatingTaskKey === task.key}
                      aria-label={`${taskInfo.name}: ${task.enabled ? t.enabledYes : t.enabledNo}`}
                      onClick={() =>
                        task.enabled && disableWarning(task)
                          ? setDisablingTask(task)
                          : void toggleTask(task)
                      }
                    >
                      <Badge variant={task.enabled ? "secondary" : "outline"}>
                        {updatingTaskKey === task.key
                          ? messages.common.loading
                          : task.enabled
                            ? t.enabledYes
                            : t.enabledNo}
                      </Badge>
                    </button>
                  </TableCell>
                  <TableCell>
                    {task.active ? (
                      <StatusBadge status="running" labels={t.status} />
                    ) : task.lastRun ? (
                      <StatusBadge
                        status={task.lastRun.status}
                        labels={t.status}
                      />
                    ) : (
                      "--"
                    )}
                  </TableCell>
                  <TableCell className="text-right font-mono">
                    {numberFormat(locale, task.runs30d)}
                  </TableCell>
                  <TableCell className="text-right font-mono">
                    {formatRate(locale, task.successRate30d)}
                  </TableCell>
                  <TableCell className="text-right font-mono">
                    {formatDuration(locale, task.avgDurationMs)}
                  </TableCell>
                  <TableCell className="font-mono text-xs">
                    {task.lastRun
                      ? shortDateTimeWithSeconds(
                          locale,
                          task.lastRun.startedAt,
                          timeZone,
                        )
                      : "--"}
                  </TableCell>
                  <TableCell className="font-mono text-xs">
                    {task.enabled && task.nextRunAt
                      ? shortDateTimeWithSeconds(
                          locale,
                          task.nextRunAt,
                          timeZone,
                        )
                      : "--"}
                  </TableCell>
                  <TableCell>
                    <div className="flex gap-2">
                      {task.manualRun && (
                        <TableActionButton
                          label={`${task.active ? t.status.running : t.runNow}: ${taskInfo.name}`}
                          disabled={task.active || updatingTaskKey === task.key}
                          onClick={() => void controlTask(task, "run")}
                          transitionKey={task.active ? "running" : "run"}
                        >
                          {task.active ? (
                            <Spinner className="size-3.5" />
                          ) : (
                            <RiPlayCircleLine className="size-4" />
                          )}
                        </TableActionButton>
                      )}
                      {task.stoppable && task.active && (
                        <TableActionButton
                          label={`${t.stopRun}: ${taskInfo.name}`}
                          disabled={updatingTaskKey === task.key}
                          onClick={() => void controlTask(task, "stop")}
                        >
                          <RiStopCircleLine className="size-4" />
                        </TableActionButton>
                      )}
                    </div>
                  </TableCell>
                </TableRow>
              );
            })}
          />
        </CardContent>
      </Card>

      <section className="space-y-3">
        <div>
          <h2 className="text-sm font-medium">{t.runHistoryTitle}</h2>
          <p className="mt-1 text-xs text-muted-foreground">
            {t.runHistoryDescription}
          </p>
        </div>
        <ScheduledTaskRunsTable
          locale={locale}
          timeZone={timeZone}
          labels={t}
          rows={runs}
          selectedRunId={selectedRunId}
          onOpenRun={openRun}
          loadingRows={replacingRows}
          loadingMore={loadingMore}
          error={error}
          appendError={appendError}
          hasMore={runsMeta.hasMore}
          onLoadMore={loadNextPage}
        />
      </section>

      <AlertDialog
        open={disablingTask !== null}
        onOpenChange={(open) => {
          if (!open) setDisablingTask(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle icon={RiPauseCircleLine}>
              {t.disableTitle}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {disablingTask ? disableWarning(disablingTask) : ""}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>
              <RiCloseLine className="size-4" />
              <span>{messages.teamSelect.cancel}</span>
            </AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={() => {
                if (disablingTask) void toggleTask(disablingTask);
              }}
            >
              <RiPauseCircleLine className="size-4" />
              <span>{t.disable}</span>
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <ScheduledTaskRunLogDrawer
        open={drawerOpen}
        onOpenChange={setDrawerOpen}
        run={selectedRun}
        logs={selectedLogs}
        loading={detailLoading}
        loadingMore={detailLoadingMore}
        hasMore={Boolean(detailQuery.hasNextPage)}
        onLoadMore={loadMoreLogs}
        locale={locale}
        timeZone={timeZone}
        messages={messages}
        labels={t}
      />
    </div>
  );
}
