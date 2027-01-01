import { DurableObject } from "cloudflare:workers";

import { registerInvocationMetrics } from "@/lib/edge/analytics-engine/invocation-writer";
import { withLoopbackBindings } from "@/lib/edge/events/aggregation/loopback-bindings";
import { instrumentEnv } from "@/lib/edge/observability/bindings";
import {
  createInvocationLogger,
  type InvocationLogger,
  runWithInvocationLogger,
} from "@/lib/edge/observability/logger";
import { initializeE2eClock } from "@/lib/edge/runtime/e2e-clock";
import type { Env } from "@/lib/edge/types";

import {
  claimTask,
  loadScheduleStates,
  nextRegularRunAt,
  registerMissingTasks,
  releaseTask,
  runClaimedTask,
} from "./execution";
import { getScheduledTaskDefinition, type ScheduledTaskKey } from "./registry";
import { failInterruptedRun } from "./runner";
import {
  createSubrequestBudget,
  resolveSubrequestLimit,
  withSubrequestBudget,
} from "./subrequest-budget";

/** Well below the 15 minutes that Cloudflare allows an alarm. */
export const RUN_TIME_LIMIT_MS = 5 * 60_000;
export const RETRY_DELAY_MS = 5 * 60_000;
export const MAX_RETRIES = 2;
/** Maximum immediate continuations before pausing with a delayed continuation. */
export const MAX_CONTINUATIONS = 50;
/** Delay between continuation bursts when a checkpointed task hits MAX_CONTINUATIONS. */
export const CONTINUATION_DELAY_MS = 60_000;
/** Upper bound on delayed continuation bursts so unfinished runs remain bounded. */
export const MAX_DELAYED_CONTINUATIONS = 20;

/** Longer than the claim of a run that ended without giving it back. */
export const CLAIM_RETRY_MS = 60_000;
export const MAX_CLAIM_ATTEMPTS = 15;

const STATE_KEY = "state";

export interface TaskStartInput {
  taskKey: ScheduledTaskKey;
  trigger: "cron" | "manual";
  scheduledTime?: number;
  /** User ID of the administrator who asked for the run. */
  requestedBy?: string;
}

interface TaskJob extends Omit<TaskStartInput, "trigger"> {
  trigger: "cron" | "manual" | "retry";
  /** Repeats or continues an earlier run, so the schedule was already moved. */
  followUp: boolean;
  runAt: number;
  retries: number;
  continuations: number;
  delayedContinuations?: number;
  claimAttempts?: number;
  checkpoint?: Record<string, unknown>;
}

interface ActiveRun {
  job: TaskJob;
  runId: string;
  claimToken: string;
  nextRunAt?: number;
}

interface RunnerState {
  pending?: TaskJob;
  active?: ActiveRun;
  /**
   * Preserved progress when a checkpointed task hits a continuation, retry, or
   * claim-attempt cap without an explicit `stop()`. The next `start()` resumes
   * from this checkpoint instead of restarting from the beginning.
   */
  resumableCheckpoint?: Record<string, unknown>;
}

/**
 * Runs one scheduled task; there is one instance per task key. Cron and
 * administrators only ask for a run: the work happens in the alarm, so it does
 * not depend on the caller and has its own time limit. The claim in D1 still
 * decides who may run, because an older Worker version may be live as well.
 */
export class TaskRunner extends DurableObject<Env> {
  private readonly storage: DurableObjectStorage;
  private readonly doState: DurableObjectState;
  private readonly doEnv: Env;
  /** Only true inside the instance that is doing the work. */
  private running = false;
  private stopRequested = false;

  constructor(state: DurableObjectState, env: Env) {
    super(state, env);
    this.doState = state;
    this.storage = state.storage;
    this.doEnv = env;
  }

  /** False when a run is already in progress or about to start. */
  async start(input: TaskStartInput): Promise<boolean> {
    if (this.running) return false;
    const state = await this.read();
    if (
      state.pending &&
      state.pending.trigger !== "retry" &&
      (await this.storage.getAlarm()) !== null
    )
      return false;
    const { resumableCheckpoint, ...restState } = state;
    const checkpoint = state.pending?.checkpoint ?? resumableCheckpoint;
    await this.storage.put<RunnerState>(STATE_KEY, {
      ...restState,
      pending: {
        ...input,
        followUp: false,
        runAt: Date.now(),
        retries: 0,
        continuations: 0,
        ...(checkpoint ? { checkpoint } : {}),
      },
    });
    await this.storage.setAlarm(Date.now());
    return true;
  }

  /** The task finishes its current batch. False when nothing is running. */
  async stop(): Promise<boolean> {
    if (!this.running) return false;
    this.stopRequested = true;
    return true;
  }

  async alarm(): Promise<void> {
    if (this.running) return;
    this.running = true;
    this.stopRequested = false;
    initializeE2eClock(this.doEnv);
    const logger = createInvocationLogger({
      source: "do",
      trigger: "scheduled",
      waitUntil: (work) => this.doState.waitUntil(work),
    });
    registerInvocationMetrics(this.doEnv, logger);
    logger.setRouteKey("scheduled.tasks");
    logger.info("scheduled.started");
    const env = instrumentEnv(
      withLoopbackBindings(this.doEnv, this.doState),
      logger,
    );
    try {
      await runWithInvocationLogger(logger, () => this.runNext(env, logger));
      logger.info("scheduled.completed");
    } catch (error) {
      logger.error("scheduled.failed");
      // Cloudflare repeats the alarm. A run that had started is then reported
      // as interrupted instead of being executed twice.
      throw error;
    } finally {
      this.running = false;
      logger.emit();
    }
  }

  private async read(): Promise<RunnerState> {
    return (await this.storage.get<RunnerState>(STATE_KEY)) ?? {};
  }

  private async schedule(pending: TaskJob | undefined): Promise<void> {
    await this.storage.put<RunnerState>(STATE_KEY, pending ? { pending } : {});
    if (pending) await this.storage.setAlarm(pending.runAt);
  }

  private async preserveResumableCheckpoint(
    checkpoint: Record<string, unknown> | undefined,
  ): Promise<void> {
    if (checkpoint && !this.stopRequested) {
      await this.storage.put<RunnerState>(STATE_KEY, {
        resumableCheckpoint: checkpoint,
      });
      return;
    }
    await this.schedule(undefined);
  }

  private async runNext(env: Env, logger: InvocationLogger): Promise<void> {
    const state = await this.read();
    let job = state.pending;
    const recoveredCalls = state.active ? 2 : 0;
    if (state.active) {
      const retry = await this.recover(env, state.active, logger);
      job ??= retry;
      await this.schedule(job);
    }
    if (!job) return;
    if (job.runAt > Date.now()) {
      await this.storage.setAlarm(job.runAt);
      return;
    }

    const { taskKey, trigger, scheduledTime = 0 } = job;
    // Scope the application soft subrequest guard to `site_insights` so
    // unrelated sibling tasks (maintenance, rollups, notifications) are not
    // throttled by the 50-call soft cap.
    const budget =
      taskKey === "site_insights"
        ? createSubrequestBudget(resolveSubrequestLimit(env))
        : undefined;
    if (budget && recoveredCalls > 0) budget.consume(recoveredCalls);
    const trackedEnv = budget ? withSubrequestBudget(env, budget) : env;
    let states = await loadScheduleStates(trackedEnv);
    if (
      trigger === "manual" &&
      !states.some((item) => item.taskKey === taskKey) &&
      getScheduledTaskDefinition(taskKey)
    ) {
      await registerMissingTasks(trackedEnv, states, undefined, [taskKey]);
      states = await loadScheduleStates(trackedEnv);
    }
    const row = states.find((item) => item.taskKey === taskKey);
    const onSchedule = trigger === "cron" && !job.followUp;
    const claimToken = crypto.randomUUID();
    const allowed = row && (trigger === "manual" || row.enabled !== 0);
    if (
      !allowed ||
      !(await claimTask(
        trackedEnv,
        row,
        claimToken,
        onSchedule ? Math.trunc(scheduledTime / 1000) : undefined,
      ))
    ) {
      logger.warn("scheduled_task.not_claimed");
      // A task that is still due is offered again by the next Cron tick. Other
      // runs exist only here, so they wait until the claim is free.
      const retryClaim =
        allowed && !onSchedule ? this.claimLater(job) : undefined;
      if (retryClaim) {
        await this.schedule(retryClaim);
      } else {
        await this.preserveResumableCheckpoint(job.checkpoint);
      }
      return;
    }

    const active: ActiveRun = {
      job,
      runId: crypto.randomUUID(),
      claimToken,
      ...(onSchedule
        ? { nextRunAt: nextRegularRunAt(row, scheduledTime) }
        : {}),
    };
    await this.storage.put<RunnerState>(STATE_KEY, { active });
    const deadline = Date.now() + RUN_TIME_LIMIT_MS;
    const result = await runClaimedTask(
      trackedEnv,
      {
        taskKey,
        claimToken,
        triggerType: trigger,
        runId: active.runId,
        scheduledTime: job.scheduledTime,
        nextRunAt: active.nextRunAt,
        requestedBy: job.requestedBy,
        ...(budget ? { subrequestBudget: budget } : {}),
        checkpoint: job.checkpoint,
        shouldStop: () => {
          if (this.stopRequested) return "requested";
          if (Date.now() >= deadline) return "time_limit";
          if (budget?.exhausted()) return "subrequest_limit";
          return null;
        },
      },
      logger,
    );
    if (!result.ok) {
      const retry = this.retryOf(job);
      if (retry) await this.schedule(retry);
      else await this.preserveResumableCheckpoint(job.checkpoint);
    } else if (
      result.outcome.stopped === "time_limit" ||
      result.outcome.stopped === "subrequest_limit"
    ) {
      const next = this.continuationOf(job, result.outcome.checkpoint);
      if (next) {
        await this.schedule(next);
      } else if (!this.stopRequested && result.outcome.checkpoint) {
        logger.warn("scheduled_task.continuation_cap_reached");
        await this.preserveResumableCheckpoint(result.outcome.checkpoint);
      } else {
        await this.schedule(undefined);
      }
    } else await this.schedule(undefined);
  }

  /** The instance that ran this was ended by a deployment, limit or crash. */
  private async recover(
    env: Env,
    active: ActiveRun,
    logger: InvocationLogger,
  ): Promise<TaskJob | undefined> {
    logger.warn("scheduled_task.interrupted");
    await failInterruptedRun(env, active.runId);
    await releaseTask(env, {
      taskKey: active.job.taskKey,
      claimToken: active.claimToken,
      ranAt: active.job.scheduledTime ?? active.job.runAt,
      error: "The task run was interrupted",
      nextRunAt: active.nextRunAt,
    });
    return this.retryOf(active.job);
  }

  private claimLater(job: TaskJob): TaskJob | undefined {
    const claimAttempts = (job.claimAttempts ?? 0) + 1;
    return claimAttempts < MAX_CLAIM_ATTEMPTS
      ? { ...job, claimAttempts, runAt: Date.now() + CLAIM_RETRY_MS }
      : undefined;
  }

  private retryOf(job: TaskJob): TaskJob | undefined {
    if (
      this.stopRequested ||
      job.trigger === "manual" ||
      job.retries >= MAX_RETRIES ||
      !getScheduledTaskDefinition(job.taskKey)?.retryable
    )
      return undefined;
    return {
      ...job,
      trigger: "retry",
      followUp: true,
      runAt: Date.now() + RETRY_DELAY_MS,
      retries: job.retries + 1,
      claimAttempts: 0,
    };
  }

  private continuationOf(
    job: TaskJob,
    checkpoint?: Record<string, unknown>,
  ): TaskJob | undefined {
    if (this.stopRequested) return undefined;
    const { checkpoint: _previous, ...rest } = job;
    if (job.continuations < MAX_CONTINUATIONS) {
      return {
        ...rest,
        followUp: true,
        runAt: Date.now(),
        continuations: job.continuations + 1,
        claimAttempts: 0,
        ...(checkpoint ? { checkpoint } : {}),
      };
    }
    const delayed = job.delayedContinuations ?? 0;
    if (!checkpoint || delayed >= MAX_DELAYED_CONTINUATIONS) return undefined;
    return {
      ...rest,
      followUp: true,
      runAt: Date.now() + CONTINUATION_DELAY_MS,
      continuations: 0,
      delayedContinuations: delayed + 1,
      claimAttempts: 0,
      checkpoint,
    };
  }
}

export function hasTaskRunnerBinding<T extends Pick<Env, "TASK_RUNNER_DO">>(
  env: T,
): env is T & Required<Pick<Env, "TASK_RUNNER_DO">> {
  return Boolean(env.TASK_RUNNER_DO);
}

export function taskRunner(
  env: Pick<Env, "TASK_RUNNER_DO">,
  taskKey: ScheduledTaskKey,
) {
  if (!hasTaskRunnerBinding(env))
    throw new Error("The TASK_RUNNER_DO binding is missing");
  return env.TASK_RUNNER_DO.get(env.TASK_RUNNER_DO.idFromName(taskKey));
}
