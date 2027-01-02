import { AsyncLocalStorage } from "node:async_hooks";

import { isInvocationRouteKey } from "@/lib/edge/analytics-engine/invocation-schema";

import {
  appendErrorDiagnostic,
  captureErrorDiagnostic,
  type ErrorDiagnostics,
  safeErrorLogData,
} from "./error-diagnostics";
import {
  appendSqlSemanticObservation,
  normalizeSqlSemanticObservation,
  type SqlSemanticFieldPolicy,
  type SqlSemanticObservation,
  type SqlSemanticObservationInput,
} from "./semantic";
import {
  type InvocationSnapshot,
  toInvocationSnapshot,
  withSqlSemanticObservations,
} from "./snapshot";

export { safeErrorLogData };

export const OBSERVABILITY_LOG_VERSION = 1 as const;
// One record is emitted for each invocation. Keep this comfortably below the
// Workers log-size limit while preserving the start/end pair for real work.
export const MAX_INVOCATION_LOG_EVENTS = 512;
export const MAX_INVOCATION_LOG_BYTES = 64 * 1024;
// Reserve space for fixed metadata and late-arriving errors.
const MAX_EVENTS_BYTES = 48 * 1024;
const MAX_REGULAR_EVENTS_BYTES = 40 * 1024;
const MAX_SINGLE_EVENT_BYTES = 8 * 1024;
const logEncoder = new TextEncoder();
const encodedSize = (value: unknown) =>
  logEncoder.encode(JSON.stringify(value)).byteLength;
const MAX_LOG_VALUE_LENGTH = 160;
const MAX_ERROR_LOG_VALUE_LENGTH = 4_096;

export type InvocationSource = "worker" | "do";
export type InvocationTrigger = "request" | "alarm" | "scheduled" | "websocket";
export type InvocationLogLevel = "info" | "warn" | "error";
export type InvocationOutcome = "ok" | "error" | "canceled";
export type InvocationCacheState = "HIT" | "MISS" | "BYPASS";
export type InvocationDataSource = "raw" | "rollup" | "mixed";
export type InvocationD1RowsCoverage = "complete" | "partial" | "unavailable";

/** Deliberately typed facts, never inferred from Error.message/stack. */
export type InvocationSafeErrorCode =
  | "d1_operation_failed"
  | "unhandled_request"
  | "do_alarm_failed"
  | "scheduled_failed"
  | "websocket_failed"
  | "websocket_snapshot_failed"
  | "do_flush_visit_batch_failed"
  | "do_flush_visit_failed"
  | "do_flush_custom_event_failed"
  | "query_application_failed"
  | "ae_reader_invalid_query"
  | "ae_reader_auth_failed"
  | "ae_reader_rate_limited"
  | "ae_reader_timeout"
  | "ae_reader_upstream_failed"
  | "ae_reader_invalid_response"
  | "ae_reader_config_failed"
  | "integrations_unhandled_error"
  | "mcp_tool_failed";

export interface InvocationSafeErrorSignal {
  readonly category: "database" | "application" | "infrastructure";
  readonly code: InvocationSafeErrorCode;
  readonly operation: string;
  readonly severity: "error";
}

function trustedErrorSignal(
  message: string,
): InvocationSafeErrorSignal | undefined {
  const aeCodes = {
    "ae.reader.invalid_query": ["application", "ae_reader_invalid_query"],
    "ae.reader.auth_failed": ["infrastructure", "ae_reader_auth_failed"],
    "ae.reader.rate_limited": ["infrastructure", "ae_reader_rate_limited"],
    "ae.reader.timeout": ["infrastructure", "ae_reader_timeout"],
    "ae.reader.upstream_failed": [
      "infrastructure",
      "ae_reader_upstream_failed",
    ],
    "ae.reader.invalid_response": ["application", "ae_reader_invalid_response"],
    "ae.reader.config_failed": ["infrastructure", "ae_reader_config_failed"],
  } as const;
  if (Object.hasOwn(aeCodes, message)) {
    const [category, code] = aeCodes[message as keyof typeof aeCodes];
    return { category, code, operation: "ae.reader.sql", severity: "error" };
  }
  const d1 = /^d1\.(all|first|run|raw|exec|batch)\.failed$/.exec(message);
  if (d1)
    return {
      category: "database",
      code: "d1_operation_failed",
      operation: `d1.${d1[1]}`,
      severity: "error",
    };
  if (
    message === "request.unhandled_error" ||
    message === "do.request.unhandled_error"
  ) {
    return {
      category: "application",
      code: "unhandled_request",
      operation: "request",
      severity: "error",
    };
  }
  if (
    message === "do.alarm.failed" ||
    message === "do.alarm.reconcile_failed"
  ) {
    return {
      category: "infrastructure",
      code: "do_alarm_failed",
      operation: "do.alarm",
      severity: "error",
    };
  }
  if (
    message === "scheduled.failed" ||
    message === "scheduled_task.start_failed"
  ) {
    return {
      category: "infrastructure",
      code: "scheduled_failed",
      operation: "scheduled.tasks",
      severity: "error",
    };
  }
  if (message === "do.websocket.error") {
    return {
      category: "application",
      code: "websocket_failed",
      operation: "do.websocket",
      severity: "error",
    };
  }
  // These fixed, code-owned events represent caught internal failures even
  // when the request is deliberately answered with HTTP 101/200/202.
  if (message === "do.websocket.snapshot_failed") {
    return {
      category: "infrastructure",
      code: "websocket_snapshot_failed",
      operation: "do.websocket.initial_snapshot",
      severity: "error",
    };
  }
  if (message === "do.flush.visit_batch_failed") {
    return {
      category: "database",
      code: "do_flush_visit_batch_failed",
      operation: "do.flush.visit_batch",
      severity: "error",
    };
  }
  if (message === "do.flush.visit_failed") {
    return {
      category: "database",
      code: "do_flush_visit_failed",
      operation: "do.flush.visit",
      severity: "error",
    };
  }
  if (message === "do.flush.custom_event_failed") {
    return {
      category: "database",
      code: "do_flush_custom_event_failed",
      operation: "do.flush.custom_event",
      severity: "error",
    };
  }
  if (message === "query.application-operation.failed") {
    return {
      category: "application",
      code: "query_application_failed",
      operation: "query.application",
      severity: "error",
    };
  }
  if (message === "integrations.unhandled_error") {
    return {
      category: "application",
      code: "integrations_unhandled_error",
      operation: "integrations.route",
      severity: "error",
    };
  }
  if (message === "mcp.tool.failed") {
    return {
      category: "application",
      code: "mcp_tool_failed",
      operation: "mcp.tool",
      severity: "error",
    };
  }
  return undefined;
}

export interface InvocationRequest {
  route: string;
  method: string;
  status: number;
  outcome: InvocationOutcome;
}

export interface InvocationPerformance {
  durationMs: number;
  cache?: InvocationCacheState;
  dataSource?: InvocationDataSource;
  d1RowsRead?: number;
  /** Legacy handler-reported value; compare with binding-level total when present. */
  handlerD1RowsRead?: number;
  d1RowsReadAvailable?: boolean;
  d1RowsReadCoverage?: InvocationD1RowsCoverage;
  d1Statements?: number;
  d1RowsWritten?: number;
  d1RowsWrittenCoverage?: InvocationD1RowsCoverage;
  failedStatements?: number;
  flushedVisits?: number;
  flushedCustomEvents?: number;
  d1SqlDurationMs?: number;
  d1TotalAttempts?: number;
  d1Retries?: number;
  /** Count of per-statement D1 results actually returned, never inferred. */
  d1FinishedStatements?: number;
  /** Statements with no result observed (rejection, missing batch slot, etc.). */
  d1UnobservedStatements?: number;
  /** Number of D1 API calls whose promise settled, not a statement count. */
  d1SettledOperations?: number;
  d1SqlDurationCoverage?: InvocationD1RowsCoverage;
  d1AttemptsCoverage?: InvocationD1RowsCoverage;
  doSqlStatements?: number;
  doSqlRowsRead?: number;
  doSqlRowsReadAvailable?: boolean;
  doSqlRowsReadCoverage?: InvocationD1RowsCoverage;
  doSqlRowsWritten?: number;
  doSqlRowsWrittenAvailable?: boolean;
  doSqlRowsWrittenCoverage?: InvocationD1RowsCoverage;
  doAlarmOperations?: number;
  doAlarmGets?: number;
  doAlarmSets?: number;
  doAlarmDeletes?: number;
  /** LogDO-specific measurements, present only for V2 operations. */
  logdoAppends?: number;
  logdoDuplicateSkips?: number;
  logdoCursorLag?: number;
  logdoTailBytes?: number;
  logdoCheckpointBytes?: number;
  logdoHotVisits?: number;
  logdoColdVisits?: number;
  logdoDependencies?: number;
  logdoHotOverflow?: boolean;
  logdoRecoveryWalLines?: number;
  logdoRecoveryWalBytes?: number;
  logdoRecoveryColdBytes?: number;
  logdoReceiptHits?: number;
  logdoFenced?: number;
  logdoOrphanDropped?: number;
  logdoQuarantined?: number;
  kvOperations?: number;
  r2Operations?: number;
  doCalls?: number;
  externalFetches?: number;
  failedExternalFetches?: number;
  webSocketDurationMs?: number;
  /** Measured real waiting in emitWhenComplete; never derived by subtraction. */
  backgroundDrainMs?: number;
  operations?: Record<string, InvocationOperationSummary>;
}

export type InvocationPerformancePatch = Omit<
  InvocationPerformance,
  "durationMs"
>;

export type InvocationPerformanceCounter =
  | "d1RowsRead"
  | "d1Statements"
  | "d1RowsWritten"
  | "failedStatements"
  | "flushedVisits"
  | "flushedCustomEvents"
  | "d1TotalAttempts"
  | "d1Retries"
  | "d1SettledOperations"
  | "doSqlStatements"
  | "doSqlRowsRead"
  | "doSqlRowsWritten"
  | "doAlarmOperations"
  | "doAlarmGets"
  | "doAlarmSets"
  | "doAlarmDeletes"
  | "logdoAppends"
  | "logdoDuplicateSkips"
  | "logdoReceiptHits"
  | "logdoFenced"
  | "logdoOrphanDropped"
  | "kvOperations"
  | "r2Operations"
  | "doCalls"
  | "externalFetches"
  | "failedExternalFetches";

export type InvocationLogValue = string | number | boolean | null;
export type InvocationLogData = Record<string, InvocationLogValue>;

function errorMessage(value: unknown): string {
  if (value instanceof Error) {
    return value.message || value.name || "Error";
  }
  if (typeof value === "string") return value || "Error";
  try {
    return JSON.stringify(value) || String(value);
  } catch {
    return String(value);
  }
}

/**
 * Preserve actionable error details in invocation logs without attaching
 * query text or request payloads at call sites.
 */
export function errorLogData(error: unknown): InvocationLogData {
  if (!(error instanceof Error)) {
    return {
      errorName: "NonError",
      errorMessage: errorMessage(error),
    };
  }

  const data: InvocationLogData = {
    errorName: error.name || "Error",
    errorMessage: errorMessage(error),
  };
  if (error.stack) data.errorStack = error.stack;

  const details = error as Error & { cause?: unknown; code?: unknown };
  if (details.cause !== undefined) {
    data.errorCause = errorMessage(details.cause);
    const seen = new Set<unknown>([error]);
    let cause: unknown = details.cause;
    for (let depth = 2; depth <= 3; depth++) {
      if (!(cause instanceof Error) || seen.has(cause)) break;
      seen.add(cause);
      cause = Object.getOwnPropertyDescriptor(cause, "cause")?.value;
      if (cause === undefined || seen.has(cause)) break;
      data[`errorCause${depth}`] = errorMessage(cause);
    }
  }
  if (typeof details.code === "string" || typeof details.code === "number") {
    data.errorCode = String(details.code);
  }
  return data;
}

export interface InvocationOperationSummary {
  count: number;
  durationMs: number;
  failed: number;
  d1Statements?: number;
  d1RowsRead?: number;
  d1RowsReadAvailable?: boolean;
  d1DurationMs?: number;
}

export interface InvocationD1OperationMetrics {
  durationMs: number;
  rowsRead?: number;
  rowsReadAvailable: boolean;
}

export interface InvocationDoSqlMetrics {
  rowsRead?: number;
  rowsWritten?: number;
}

export interface InvocationLogEvent {
  timeMs: number;
  level: InvocationLogLevel;
  message: string;
  data?: InvocationLogData;
}

export interface InvocationSpan {
  end(data?: InvocationLogData): void;
  fail(data?: InvocationLogData): void;
}

export interface InvocationLogRecord {
  v: typeof OBSERVABILITY_LOG_VERSION;
  source: InvocationSource;
  trigger: InvocationTrigger;
  traceId?: string;
  /** Server-generated identifier for this failing invocation only. */
  diagnosticId?: string;
  startedAt: string;
  request?: InvocationRequest;
  performance: InvocationPerformance;
  logs: InvocationLogEvent[];
  /** Trusted, fixed-code projection, searchable without expanding logs[]. */
  failure?: InvocationSafeErrorSignal;
  logsTruncated?: true;
  logsDropped?: number;
  logsDroppedBytes?: number;
  logsDroppedErrors?: number;
  operationsTruncated?: true;
}

/** A per-invocation observer. It receives only the immutable safe projection. */
export type InvocationCompletionConsumer = (
  snapshot: InvocationSnapshot,
) => void | Promise<void>;

export interface InvocationCompletionOptions {
  /** Only explicitly authorized consumers receive query candidate site metadata. */
  readonly includeSqlSemantics?: boolean;
  /** Opt-in: only the AE writer needs the bounded error projection. */
  readonly includeErrorDiagnostics?: boolean;
}

export interface CreateInvocationLoggerOptions {
  /** Explicit, best-effort lifetime extension, never a durable queue. */
  waitUntil?: (work: Promise<unknown>) => void;
  source: InvocationSource;
  trigger: InvocationTrigger;
  traceId?: string;
  startedAt?: string;
  now?: () => number;
  maxEvents?: number;
}

function defaultNow(): number {
  return globalThis.performance?.now() ?? Date.now();
}

function toTimeMs(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.round(value));
}

function toCounterValue(value: number): number | null {
  if (!Number.isFinite(value) || value <= 0) return null;
  return Math.trunc(value);
}

function rowsCoverage(
  available: number,
  completed: number,
): InvocationD1RowsCoverage {
  if (available === 0) return "unavailable";
  return available === completed ? "complete" : "partial";
}

function resolveMaxEvents(value: number | undefined): number {
  if (value === undefined) return MAX_INVOCATION_LOG_EVENTS;
  if (!Number.isInteger(value) || value < 1) return MAX_INVOCATION_LOG_EVENTS;
  return Math.min(value, MAX_INVOCATION_LOG_EVENTS);
}

function consoleFor(record: InvocationLogRecord): typeof console.log {
  if (record.request?.status !== undefined && record.request.status >= 500) {
    return console.error;
  }
  if (record.failure || record.logs.some((event) => event.level === "error")) {
    return console.error;
  }
  if (record.request?.status !== undefined && record.request.status >= 400) {
    return console.warn;
  }
  if (record.logs.some((event) => event.level === "warn")) {
    return console.warn;
  }
  return console.log;
}

export interface InvocationLogger {
  info(message: string, data?: InvocationLogData): void;
  warn(message: string, data?: InvocationLogData): void;
  error(message: string, data?: InvocationLogData): void;
  startSpan(operation: string, data?: InvocationLogData): InvocationSpan;
  measure<T>(
    operation: string,
    action: () => Promise<T>,
    data?: InvocationLogData,
  ): Promise<T>;
  track<T>(promise: Promise<T>): Promise<T>;
  setTraceId(traceId: string | undefined): void;
  setRequest(request: InvocationRequest): void;
  /** Route template from a trusted router, or a fixed lifecycle key. Never a raw URL. */
  setRouteKey(routeKey: string): void;
  setPerformance(performance: InvocationPerformancePatch): void;
  increment(counter: InvocationPerformanceCounter, amount?: number): void;
  recordD1Operation(
    operation: string,
    metrics: InvocationD1OperationMetrics,
  ): void;
  recordDoSqlOperation(metrics: InvocationDoSqlMetrics): void;
  /** Read-only safe projection: no trace, log data, raw paths or identity. */
  snapshot(options?: InvocationCompletionOptions): InvocationSnapshot;
  /** Trusted query caller: report only a verified executed indexable predicate. */
  recordSqlSemanticObservation(
    input: SqlSemanticObservationInput,
    policy: SqlSemanticFieldPolicy,
  ): boolean;
  /** Register only before emission. Does not observe other invocations. */
  onComplete(
    consumer: InvocationCompletionConsumer,
    options?: InvocationCompletionOptions,
  ): () => void;
  build(): InvocationLogRecord;
  emit(): InvocationLogRecord;
  emitWhenComplete(): Promise<InvocationLogRecord>;
}

export type D1OverloadTelemetryMode = "normal" | "retry" | "ignore";
export type D1OverloadTelemetryResolution = "retried" | "failed";

export interface D1OverloadTelemetryScope {
  readonly mode: D1OverloadTelemetryMode;
  readonly onRetryableOverload?: (
    resolve: (outcome: D1OverloadTelemetryResolution) => void,
  ) => void;
}

const DEFAULT_D1_OVERLOAD_TELEMETRY: D1OverloadTelemetryScope = Object.freeze({
  mode: "normal",
});

const invocationLoggerContext = new AsyncLocalStorage<
  InvocationLogger | undefined
>();
const d1OperationContext = new AsyncLocalStorage<string | undefined>();
const d1OverloadTelemetryContext = new AsyncLocalStorage<
  D1OverloadTelemetryScope | undefined
>();

function outsideInvocationContext<T>(action: () => T): T {
  return invocationLoggerContext.run(undefined, () =>
    d1OperationContext.run(undefined, () =>
      d1OverloadTelemetryContext.run(undefined, action),
    ),
  );
}

export function runWithInvocationLogger<T>(
  logger: InvocationLogger,
  action: () => T,
): T {
  return invocationLoggerContext.run(logger, action);
}

export function currentInvocationLogger(): InvocationLogger | undefined {
  return invocationLoggerContext.getStore();
}

export function runWithD1Operation<T>(operation: string, action: () => T): T {
  return d1OperationContext.run(operation, action);
}

export function currentD1Operation(): string | undefined {
  return d1OperationContext.getStore();
}

export function runWithD1OverloadTelemetry<T>(
  policy: D1OverloadTelemetryMode | D1OverloadTelemetryScope,
  action: () => T,
): T {
  const scope = typeof policy === "string" ? { mode: policy } : policy;
  return d1OverloadTelemetryContext.run(scope, action);
}

export function currentD1OverloadTelemetry(): D1OverloadTelemetryScope {
  return d1OverloadTelemetryContext.getStore() ?? DEFAULT_D1_OVERLOAD_TELEMETRY;
}

export async function measureCurrentExternalFetch(
  operation: string,
  action: () => Promise<Response>,
): Promise<Response> {
  const logger = currentInvocationLogger();
  if (!logger) return action();
  const span = logger.startSpan(operation);
  logger.increment("externalFetches");
  try {
    const response = await action();
    if (response.status >= 500) logger.increment("failedExternalFetches");
    span.end({ status: response.status });
    return response;
  } catch (error) {
    logger.increment("failedExternalFetches");
    span.fail(errorLogData(error));
    throw error;
  }
}

export function createInvocationLogger(
  options: CreateInvocationLoggerOptions,
): InvocationLogger {
  const now = options.now ?? defaultNow;
  const startedAt = options.startedAt ?? new Date().toISOString();
  const startedAtMs = now();
  const maxEvents = resolveMaxEvents(options.maxEvents);
  const events: InvocationLogEvent[] = [];
  const eventSizes: number[] = [];
  let eventBytes = 0;
  let regularBytes = 0;
  let logsDropped = 0;
  let logsDroppedBytes = 0;
  let logsDroppedErrors = 0;
  let traceId = options.traceId;
  let request: InvocationRequest | undefined;
  let routeKey: string | undefined;
  const safeErrors: InvocationSafeErrorSignal[] = [];
  let errorDiagnostics: ErrorDiagnostics | undefined;
  function ensureErrorDiagnostics(): ErrorDiagnostics {
    return (errorDiagnostics ??= {
      version: 1,
      diagnosticId: crypto.randomUUID(),
      errors: [],
      dropped: 0,
    });
  }
  let performance: InvocationPerformancePatch = {};
  let doSqlCompleted = 0;
  let doSqlRowsReadAvailable = 0;
  let doSqlRowsWrittenAvailable = 0;
  let logsTruncated = false;
  let emitted: InvocationLogRecord | undefined;
  const consumers = new Set<{
    callback: InvocationCompletionConsumer;
    includeSqlSemantics: boolean;
    includeErrorDiagnostics: boolean;
  }>();
  const sqlObservations = new Map<string, SqlSemanticObservation>();
  const background = new Set<Promise<unknown>>();

  function sanitizeData(
    data: InvocationLogData | undefined,
  ): InvocationLogData | undefined {
    if (!data) return undefined;
    const entries: Array<[string, InvocationLogValue]> = [];
    for (const [key, value] of Object.entries(data)) {
      if (entries.length >= 12) break;
      if (key.length === 0 || key.length > 64) continue;
      if (typeof value === "number" && !Number.isFinite(value)) continue;
      if (typeof value !== "string") {
        entries.push([key, value]);
        continue;
      }
      const maxLength = key.startsWith("error")
        ? MAX_ERROR_LOG_VALUE_LENGTH
        : MAX_LOG_VALUE_LENGTH;
      entries.push([
        key,
        value.length > maxLength
          ? `${value.slice(0, maxLength - 14)}...[truncated]`
          : value,
      ]);
    }
    return entries.length > 0 ? Object.fromEntries(entries) : undefined;
  }

  function dropEvent(index: number): void {
    const [removed] = events.splice(index, 1);
    const [bytes] = eventSizes.splice(index, 1);
    eventBytes -= bytes;
    if (removed.level !== "error") regularBytes -= bytes;
    if (removed.level === "error") logsDroppedErrors++;
    logsDropped++;
    logsDroppedBytes += bytes;
    logsTruncated = true;
  }

  function record(
    level: InvocationLogLevel,
    message: string,
    data?: InvocationLogData,
  ): void {
    if (emitted) return;
    // Extract trusted signals before checking event quotas, so AE never loses
    // a critical classification merely because ordinary logs filled the buffer.
    if (level === "error") {
      const signal = trustedErrorSignal(message);
      // Capture before log quotas. A diagnostic failure must never change the
      // invocation's outcome, even if the platform cannot generate an ID.
      try {
        appendErrorDiagnostic(
          ensureErrorDiagnostics(),
          captureErrorDiagnostic(signal, data),
        );
      } catch {
        // Best effort.
      }
      if (signal && !safeErrors.some((item) => item.code === signal.code)) {
        if (safeErrors.length >= 3) safeErrors.shift();
        safeErrors.push(Object.freeze(signal));
      }
    }
    const safeData = sanitizeData(data);
    const event: InvocationLogEvent = {
      timeMs: toTimeMs(now() - startedAtMs),
      level,
      message: message.slice(0, MAX_LOG_VALUE_LENGTH),
      ...(safeData ? { data: safeData } : {}),
    };
    // Bound even a deliberately oversized multi-field error event.
    while (encodedSize(event) > MAX_SINGLE_EVENT_BYTES && event.data) {
      const keys = Object.keys(event.data);
      if (keys.length === 0) {
        delete event.data;
        break;
      }
      event.data = Object.fromEntries(Object.entries(event.data).slice(0, -1));
    }
    const bytes = encodedSize(event);
    if (
      level !== "error" &&
      (events.length >= maxEvents ||
        regularBytes + bytes > MAX_REGULAR_EVENTS_BYTES ||
        eventBytes + bytes > MAX_EVENTS_BYTES)
    ) {
      logsDropped++;
      logsDroppedBytes += bytes;
      logsTruncated = true;
      return;
    }
    if (level === "error") {
      while (
        events.length >= maxEvents ||
        eventBytes + bytes > MAX_EVENTS_BYTES
      ) {
        // Preserve recent errors first; evict info then warnings then old errors.
        const info = events.findIndex((item) => item.level === "info");
        const warning = events.findIndex((item) => item.level === "warn");
        dropEvent(info >= 0 ? info : warning >= 0 ? warning : 0);
      }
    }
    events.push(event);
    eventSizes.push(bytes);
    eventBytes += bytes;
    if (level !== "error") regularBytes += bytes;
  }

  function addOperation(
    operation: string,
    durationMs: number,
    failed: boolean,
  ): void {
    const prior = performance.operations?.[operation] ?? {
      count: 0,
      durationMs: 0,
      failed: 0,
    };
    performance = {
      ...performance,
      operations: {
        ...performance.operations,
        [operation]: {
          ...prior,
          count: prior.count + 1,
          durationMs: prior.durationMs + durationMs,
          failed: prior.failed + (failed ? 1 : 0),
        },
      },
    };
  }

  function startSpan(
    operation: string,
    data?: InvocationLogData,
  ): InvocationSpan {
    if (emitted) return { end() {}, fail() {} };
    const startedAtSpan = now();
    let completed = false;
    record("info", `${operation}.started`, data);
    const finish = (failed: boolean, result?: InvocationLogData) => {
      if (completed || emitted) return;
      completed = true;
      const durationMs = toTimeMs(now() - startedAtSpan);
      addOperation(operation, durationMs, failed);
      record(
        failed ? "error" : "info",
        `${operation}.${failed ? "failed" : "completed"}`,
        {
          ...result,
          durationMs,
        },
      );
    };
    return {
      end: (result) => finish(false, result),
      fail: (result) => finish(true, result),
    };
  }

  function build(): InvocationLogRecord {
    if (
      (request?.status ?? 0) >= 500 ||
      (performance.failedStatements ?? 0) > 0
    ) {
      try {
        ensureErrorDiagnostics();
      } catch {
        // Best effort.
      }
    }
    const record: InvocationLogRecord = {
      v: OBSERVABILITY_LOG_VERSION,
      source: options.source,
      trigger: options.trigger,
      ...(traceId ? { traceId } : {}),
      ...(errorDiagnostics
        ? { diagnosticId: errorDiagnostics.diagnosticId }
        : {}),
      startedAt,
      ...(request ? { request: { ...request } } : {}),
      performance: {
        durationMs: toTimeMs(now() - startedAtMs),
        ...performance,
        ...(performance.operations
          ? { operations: { ...performance.operations } }
          : {}),
      },
      logs: events.map((event) => ({ ...event })),
      ...(safeErrors.length ? { failure: { ...safeErrors[0]! } } : {}),
      ...(logsTruncated ? { logsTruncated: true as const } : {}),
      ...(logsDropped ? { logsDropped } : {}),
      ...(logsDroppedBytes ? { logsDroppedBytes } : {}),
      ...(logsTruncated ? { logsDroppedErrors } : {}),
    };
    // The Worker logging platform has its own invocation-wide limit. Enforce
    // our smaller budget over the final JSON, not just over stored events.
    let extraDropped = 0;
    let extraBytes = 0;
    let extraErrors = 0;
    while (
      encodedSize(record) > MAX_INVOCATION_LOG_BYTES &&
      record.logs.length
    ) {
      const info = record.logs.findIndex((item) => item.level === "info");
      const warning = record.logs.findIndex((item) => item.level === "warn");
      const [removed] = record.logs.splice(
        info >= 0 ? info : warning >= 0 ? warning : 0,
        1,
      );
      extraDropped++;
      extraBytes += encodedSize(removed);
      if (removed.level === "error") extraErrors++;
      record.logsTruncated = true;
      record.logsDropped = logsDropped + extraDropped;
      record.logsDroppedBytes = logsDroppedBytes + extraBytes;
      record.logsDroppedErrors = logsDroppedErrors + extraErrors;
    }
    // A pathological number of distinct operation names must not make the
    // remaining non-event metadata exceed the same serialization budget.
    let operations = record.performance.operations;
    if (operations && encodedSize(record) > MAX_INVOCATION_LOG_BYTES) {
      const names = Object.keys(operations);
      while (names.length && encodedSize(record) > MAX_INVOCATION_LOG_BYTES) {
        operations = Object.fromEntries(
          Object.entries(operations).slice(0, -1),
        );
        record.performance.operations = operations;
        names.pop();
        record.operationsTruncated = true;
      }
    }
    return record;
  }

  return {
    info(message, data) {
      record("info", message, data);
    },
    warn(message, data) {
      record("warn", message, data);
    },
    error(message, data) {
      record("error", message, data);
    },
    startSpan,
    async measure(operation, action, data) {
      const span = startSpan(operation, data);
      try {
        const result = await action();
        span.end();
        return result;
      } catch (error) {
        span.fail(errorLogData(error));
        throw error;
      }
    },
    track(promise) {
      if (emitted) return promise;
      background.add(promise);
      void promise.then(
        () => background.delete(promise),
        () => background.delete(promise),
      );
      return promise;
    },
    setTraceId(nextTraceId) {
      if (emitted) return;
      traceId = nextTraceId;
    },
    setRequest(nextRequest) {
      if (emitted) return;
      request = { ...nextRequest };
    },
    setRouteKey(nextRouteKey) {
      if (emitted) return;
      // Callers supply only matched templates or fixed entrypoint keys.
      if (isInvocationRouteKey(nextRouteKey)) routeKey = nextRouteKey;
    },
    setPerformance(nextPerformance) {
      if (emitted) return;
      performance = { ...performance, ...nextPerformance };
    },
    increment(counter, amount = 1) {
      if (emitted) return;
      const incrementBy = toCounterValue(amount);
      if (incrementBy === null) return;
      performance = {
        ...performance,
        [counter]: (performance[counter] ?? 0) + incrementBy,
      };
    },
    recordD1Operation(operation, metrics) {
      if (emitted) return;
      const prior = performance.operations?.[operation] ?? {
        count: 0,
        durationMs: 0,
        failed: 0,
      };
      const durationMs = toTimeMs(metrics.durationMs);
      const rowsRead = toCounterValue(metrics.rowsRead ?? 0);
      const rowsReadAvailable =
        prior.d1RowsReadAvailable !== false && metrics.rowsReadAvailable;
      performance = {
        ...performance,
        operations: {
          ...performance.operations,
          [operation]: {
            ...prior,
            d1Statements: (prior.d1Statements ?? 0) + 1,
            d1DurationMs: (prior.d1DurationMs ?? 0) + durationMs,
            ...(rowsRead !== null
              ? { d1RowsRead: (prior.d1RowsRead ?? 0) + rowsRead }
              : {}),
            d1RowsReadAvailable: rowsReadAvailable,
          },
        },
      };
    },
    recordDoSqlOperation(metrics) {
      if (emitted) return;
      doSqlCompleted += 1;
      const rowsRead = toCounterValue(metrics.rowsRead ?? 0);
      const rowsWritten = toCounterValue(metrics.rowsWritten ?? 0);
      if (metrics.rowsRead !== undefined) {
        doSqlRowsReadAvailable += 1;
      }
      if (metrics.rowsWritten !== undefined) {
        doSqlRowsWrittenAvailable += 1;
      }
      performance = {
        ...performance,
        ...(rowsRead !== null
          ? { doSqlRowsRead: (performance.doSqlRowsRead ?? 0) + rowsRead }
          : {}),
        ...(rowsWritten !== null
          ? {
              doSqlRowsWritten:
                (performance.doSqlRowsWritten ?? 0) + rowsWritten,
            }
          : {}),
        doSqlRowsReadAvailable: doSqlRowsReadAvailable > 0,
        doSqlRowsWrittenAvailable: doSqlRowsWrittenAvailable > 0,
        doSqlRowsReadCoverage: rowsCoverage(
          doSqlRowsReadAvailable,
          doSqlCompleted,
        ),
        doSqlRowsWrittenCoverage: rowsCoverage(
          doSqlRowsWrittenAvailable,
          doSqlCompleted,
        ),
      };
    },
    snapshot(completionOptions) {
      const base = toInvocationSnapshot(emitted ?? build(), {
        routeKey,
        safeErrors,
        ...(completionOptions?.includeErrorDiagnostics
          ? { errorDiagnostics }
          : {}),
      });
      return completionOptions?.includeSqlSemantics
        ? withSqlSemanticObservations(base, [...sqlObservations.values()])
        : base;
    },
    recordSqlSemanticObservation(input, policy) {
      if (
        emitted ||
        performance.cache === "HIT" ||
        !input ||
        typeof input !== "object"
      )
        return false;
      // A resolved D1 result is different from an attempted/missing batch slot.
      // For rejected calls only the API operation is known to have settled;
      // the trusted query caller still owns proof of predicate execution.
      // Conservative: an incomplete batch may hide which predicate ran.
      // Do not issue successful candidate demand while any result is unknown.
      if (
        input.execution === "succeeded" &&
        (!(performance.d1FinishedStatements ?? 0) ||
          (performance.d1UnobservedStatements ?? 0) > 0)
      )
        return false;
      if (
        input.execution === "failed" &&
        (!(performance.failedStatements ?? 0) ||
          !(performance.d1SettledOperations ?? 0))
      )
        return false;
      const normalized = normalizeSqlSemanticObservation(input, policy);
      return normalized
        ? appendSqlSemanticObservation(sqlObservations, normalized)
        : false;
    },
    onComplete(consumer, completionOptions) {
      if (emitted) return () => {};
      const registration = {
        callback: consumer,
        includeSqlSemantics: completionOptions?.includeSqlSemantics === true,
        includeErrorDiagnostics:
          completionOptions?.includeErrorDiagnostics === true,
      };
      consumers.add(registration);
      return () => {
        consumers.delete(registration);
      };
    },
    build,
    emit() {
      if (emitted) return emitted;
      emitted = build();
      consoleFor(emitted)(emitted);
      if (consumers.size > 0) {
        const snapshot = toInvocationSnapshot(emitted, {
          routeKey,
          safeErrors,
        });
        const listeners = [...consumers];
        const diagnosticSnapshot = listeners.some(
          (listener) => listener.includeErrorDiagnostics,
        )
          ? toInvocationSnapshot(emitted, {
              routeKey,
              safeErrors,
              errorDiagnostics,
            })
          : snapshot;
        const observations = listeners.some(
          (listener) => listener.includeSqlSemantics,
        )
          ? [...sqlObservations.values()]
          : [];
        const semanticSnapshot = listeners.some(
          (listener) => listener.includeSqlSemantics,
        )
          ? withSqlSemanticObservations(snapshot, observations)
          : undefined;
        const diagnosticSemanticSnapshot = listeners.some(
          (listener) =>
            listener.includeSqlSemantics && listener.includeErrorDiagnostics,
        )
          ? withSqlSemanticObservations(diagnosticSnapshot, observations)
          : undefined;
        consumers.clear();
        // A listener never runs inside the original logging scope. Each
        // asynchronous failure is swallowed independently of other listeners.
        const completion = Promise.allSettled(
          listeners.map((listener) =>
            Promise.resolve().then(() =>
              outsideInvocationContext(() =>
                listener.callback(
                  listener.includeErrorDiagnostics
                    ? listener.includeSqlSemantics
                      ? diagnosticSemanticSnapshot!
                      : diagnosticSnapshot
                    : listener.includeSqlSemantics
                      ? semanticSnapshot!
                      : snapshot,
                ),
              ),
            ),
          ),
        ).then(() => {});
        try {
          options.waitUntil?.(completion);
        } catch {
          // A rejected lifetime extension cannot change a business result.
        }
      }
      return emitted;
    },
    async emitWhenComplete() {
      const drainStarted = now();
      // Background tasks are registered by the request handler before its
      // middleware unwinds. Capture all of them in this invocation record.
      while (background.size > 0) {
        await Promise.allSettled([...background]);
      }
      if (!emitted)
        performance = {
          ...performance,
          backgroundDrainMs: Math.max(0, now() - drainStarted),
        };
      return this.emit();
    },
  };
}
