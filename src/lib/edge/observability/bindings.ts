import { PREPARE_TAGGED } from "@/lib/db/d1-runtime";
import type { SafeFilterShape } from "@/lib/edge/analytics-engine/filter-shape";
import {
  currentHotspotCollector,
  type HotspotCollector,
} from "@/lib/edge/analytics-engine/hotspot-collector";
import {
  currentQueryFilterShape,
  currentQueryIdentity,
  preparedQueryIdentity,
  type TrustedQueryIdentity,
} from "@/lib/edge/analytics-engine/query-registry";
import { isD1Overload } from "@/lib/edge/runtime/d1-overload";
import type { Env } from "@/lib/edge/types";

import type {
  InvocationD1RowsCoverage,
  InvocationLogData,
  InvocationLogger,
} from "./logger";
import { currentD1OverloadTelemetry, errorLogData } from "./logger";
import { d1PayloadMarkers, recordPayloadReadCost } from "./semantic";
const INSTRUMENTED_ENV = Symbol("insightflare.instrumented-env");
const INVOCATION_LOGGER = Symbol("insightflare.invocation-logger");
const RAW_D1_STATEMENT = new WeakMap<object, D1PreparedStatement>();
const D1_STATEMENT_IDENTITY = new WeakMap<object, TrustedQueryIdentity>();
const D1_STATEMENT_FILTER = new WeakMap<object, SafeFilterShape>();
const D1_PAYLOAD_MARKERS = new WeakMap<object, readonly string[]>();
const D1_META_STATE = new WeakMap<InvocationLogger, D1MetaState>();
type D1Readable = Pick<D1Database, "prepare" | "batch">;
/** The database behind each observed one, and whose observations they are. */
const OBSERVED_D1 = new WeakMap<
  D1Database,
  { readonly database: D1Database; readonly logger: InvocationLogger }
>();
/** Invocations that may read from a replica, with their D1 sessions. */
const REPLICA_SESSIONS = new WeakMap<
  InvocationLogger,
  WeakMap<D1Database, D1Readable>
>();
type D1MetaLike = {
  /** Business mutation count; it is not a resource write-row metric. */
  changes?: unknown;
  rows_read?: unknown;
  rows_written?: unknown;
  timings?: { sql_duration_ms?: unknown };
  total_attempts?: unknown;
  /** Not reported by a local D1. */
  served_by_region?: unknown;
  served_by_primary?: unknown;
};
type D1MetaState = {
  /** Statements whose wrapper promise has settled, including missing batch slots. */
  accounted: number;
  /** Statement results actually returned by D1 (not inferred from batch length). */
  observedResults: number;
  rowsReadAvailable: number;
  rowsWrittenAvailable: number;
  sqlDurationAvailable: number;
  sqlDurationTotalMs: number;
  attemptsAvailable: number;
};

function newD1MetaState(): D1MetaState {
  return {
    accounted: 0,
    observedResults: 0,
    rowsReadAvailable: 0,
    rowsWrittenAvailable: 0,
    sqlDurationAvailable: 0,
    sqlDurationTotalMs: 0,
    attemptsAvailable: 0,
  };
}

function asNonNegativeInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;
}

function asNonNegativeDuration(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : undefined;
}

function statementKind(sql: string): string {
  const keyword = sql
    .trimStart()
    .match(/^([a-z]+)/i)?.[1]
    ?.toLowerCase();
  return keyword || "other";
}

function rowsCoverage(
  available: number,
  accounted: number,
): InvocationD1RowsCoverage {
  if (available === 0) return "unavailable";
  return available === accounted ? "complete" : "partial";
}

function publishD1State(logger: InvocationLogger, state: D1MetaState): void {
  D1_META_STATE.set(logger, state);
  logger.setPerformance({
    // A settled D1 Promise is not proof that each individual batch statement
    // returned. Never turn missing results or a rejected batch into successes.
    d1FinishedStatements: state.observedResults,
    d1UnobservedStatements: state.accounted - state.observedResults,
    d1SqlDurationCoverage: rowsCoverage(
      state.sqlDurationAvailable,
      state.accounted,
    ),
    d1AttemptsCoverage: rowsCoverage(state.attemptsAvailable, state.accounted),
    d1RowsReadAvailable: state.rowsReadAvailable > 0,
    d1RowsReadCoverage: rowsCoverage(state.rowsReadAvailable, state.accounted),
    d1RowsWrittenCoverage: rowsCoverage(
      state.rowsWrittenAvailable,
      state.accounted,
    ),
    ...(state.sqlDurationAvailable > 0
      ? { d1SqlDurationMs: state.sqlDurationTotalMs }
      : {}),
  });
}

function recordD1Result(logger: InvocationLogger, result: unknown): void {
  const meta = (result as { meta?: D1MetaLike } | null)?.meta;
  const state = D1_META_STATE.get(logger) ?? newD1MetaState();
  state.accounted += 1;
  state.observedResults += 1;

  const sqlDuration = asNonNegativeDuration(meta?.timings?.sql_duration_ms);
  if (sqlDuration !== undefined) {
    const nextTotal = state.sqlDurationTotalMs + sqlDuration;
    // Never expose an overflowing total as a valid measurement.
    if (Number.isFinite(nextTotal)) {
      state.sqlDurationAvailable += 1;
      state.sqlDurationTotalMs = nextTotal;
    }
  }

  const attempts = asNonNegativeInteger(meta?.total_attempts);
  if (attempts !== undefined) {
    state.attemptsAvailable += 1;
    logger.increment("d1TotalAttempts", attempts);
    if (attempts > 1) logger.increment("d1Retries", attempts - 1);
  }

  const rowsRead = asNonNegativeInteger(meta?.rows_read);
  if (rowsRead !== undefined) {
    state.rowsReadAvailable += 1;
    logger.increment("d1RowsRead", rowsRead);
  }

  const rowsWritten = asNonNegativeInteger(meta?.rows_written);
  if (rowsWritten !== undefined) {
    state.rowsWrittenAvailable += 1;
    logger.increment("d1RowsWritten", rowsWritten);
  }

  publishD1State(logger, state);
}

/**
 * Missing slots, malformed batch responses and rejected calls are counted in
 * the metric coverage denominator, but NEVER in observed/finished results.
 */
function markUnobservedD1Results(
  logger: InvocationLogger,
  unobserved: number,
): void {
  if (unobserved <= 0) return;
  const state = D1_META_STATE.get(logger) ?? newD1MetaState();
  state.accounted += unobserved;
  publishD1State(logger, state);
}

/** One database answers a whole batch, so its first result tells which. */
function recordServedBy(
  collector: HotspotCollector | undefined,
  results: readonly unknown[],
  apiWallMs: number,
): void {
  const metas = results.flatMap(
    (result) => (result as { meta?: D1MetaLike } | null)?.meta ?? [],
  );
  collector?.recordServedBy(
    metas[0]?.served_by_region,
    metas[0]?.served_by_primary,
    {
      statements: metas.length,
      apiWallMs,
      sqlEngineMs: metas.reduce(
        (sum, meta) =>
          sum + (asNonNegativeDuration(meta.timings?.sql_duration_ms) ?? 0),
        0,
      ),
    },
  );
}

async function measureD1<T>(
  logger: InvocationLogger,
  operation: string,
  data: InvocationLogData,
  statementCount: number,
  action: () => Promise<T>,
  resultIsBatch = false,
  batchIdentities: readonly TrustedQueryIdentity[] = [],
  identityOverride?: TrustedQueryIdentity,
  filterOverride?: SafeFilterShape,
  batchFilters: readonly (SafeFilterShape | undefined)[] = [],
  payloadMarkers?: readonly string[],
  batchPayloadMarkers?: readonly (readonly string[] | undefined)[],
): Promise<T> {
  const collector = currentHotspotCollector(logger);
  const started = globalThis.performance?.now() ?? Date.now();
  const identity = identityOverride ?? currentQueryIdentity();
  const filter = filterOverride ?? currentQueryFilterShape();
  const span = logger.startSpan(operation, data);
  logger.increment("d1Statements", statementCount);
  try {
    const result = await action();
    if (resultIsBatch) {
      const wallMs = (globalThis.performance?.now() ?? Date.now()) - started;
      collector?.recordBatchApiWall(wallMs);
      if (Array.isArray(result)) {
        const slots = Math.min(statementCount, result.length);
        let observed = 0;
        for (let index = 0; index < slots; index += 1) {
          if (!(index in result) || result[index] == null) continue;
          recordPayloadReadCost(batchPayloadMarkers?.[index], result[index]);
          recordD1Result(logger, result[index]);
          const meta = (result[index] as { meta?: D1MetaLike } | null)?.meta;
          collector?.record({
            identity: batchIdentities[index] ?? identity,
            batchSharedWall: true,
            ...(asNonNegativeInteger(meta?.rows_read) !== undefined
              ? { rowsRead: meta!.rows_read as number }
              : {}),
            ...(asNonNegativeInteger(meta?.rows_written) !== undefined
              ? { rowsWritten: meta!.rows_written as number }
              : {}),
            ...(asNonNegativeDuration(meta?.timings?.sql_duration_ms) !==
            undefined
              ? { sqlEngineMs: meta!.timings!.sql_duration_ms as number }
              : {}),
            ...(asNonNegativeInteger(meta?.total_attempts) !== undefined
              ? { attempts: meta!.total_attempts as number }
              : {}),
            ...((batchFilters[index] ?? filter)
              ? { filter: batchFilters[index] ?? filter }
              : {}),
          });
          observed += 1;
        }
        for (let index = 0; index < statementCount; index++) {
          if (index < slots && index in result && result[index] != null)
            continue;
          collector?.record({
            identity: batchIdentities[index] ?? identity,
            batchSharedWall: true,
            ...((batchFilters[index] ?? filter)
              ? { filter: batchFilters[index] ?? filter }
              : {}),
          });
        }
        markUnobservedD1Results(logger, statementCount - observed);
        recordServedBy(collector, result, wallMs);
      } else {
        for (let i = 0; i < statementCount; i++)
          collector?.record({
            identity: batchIdentities[i] ?? identity,
            batchSharedWall: true,
            ...((batchFilters[i] ?? filter)
              ? { filter: batchFilters[i] ?? filter }
              : {}),
          });
        markUnobservedD1Results(logger, statementCount);
      }
    } else if (result != null) {
      recordPayloadReadCost(payloadMarkers, result);
      recordD1Result(logger, result);
      const meta = (result as { meta?: D1MetaLike } | null)?.meta;
      const apiWallMs = (globalThis.performance?.now() ?? Date.now()) - started;
      recordServedBy(collector, [result], apiWallMs);
      collector?.record({
        identity,
        apiWallMs,
        ...(asNonNegativeInteger(meta?.rows_read) !== undefined
          ? { rowsRead: meta!.rows_read as number }
          : {}),
        ...(asNonNegativeInteger(meta?.rows_written) !== undefined
          ? { rowsWritten: meta!.rows_written as number }
          : {}),
        ...(asNonNegativeDuration(meta?.timings?.sql_duration_ms) !== undefined
          ? { sqlEngineMs: meta!.timings!.sql_duration_ms as number }
          : {}),
        ...(asNonNegativeInteger(meta?.total_attempts) !== undefined
          ? { attempts: meta!.total_attempts as number }
          : {}),
        ...(filter ? { filter } : {}),
      });
    } else {
      collector?.record({
        identity,
        apiWallMs: (globalThis.performance?.now() ?? Date.now()) - started,
        ...(filter ? { filter } : {}),
      });
      markUnobservedD1Results(logger, statementCount);
    }
    // One D1 API call settled; this is not the count of executed statements.
    logger.increment("d1SettledOperations");
    span.end({ statementCount });
    return result;
  } catch (error) {
    const elapsedMs = (globalThis.performance?.now() ?? Date.now()) - started;
    const recordHotspot = (failed: boolean) => {
      if (resultIsBatch) {
        collector?.recordBatchApiWall(elapsedMs);
        for (let i = 0; i < statementCount; i++)
          collector?.record({
            identity: batchIdentities[i] ?? identity,
            ...(failed ? { failed: true } : {}),
            batchSharedWall: true,
            ...((batchFilters[i] ?? filter)
              ? { filter: batchFilters[i] ?? filter }
              : {}),
          });
      } else {
        collector?.record({
          identity,
          ...(failed ? { failed: true } : {}),
          apiWallMs: elapsedMs,
          ...(filter ? { filter } : {}),
        });
      }
    };
    const recordTerminalFailure = () => {
      recordHotspot(true);
      markUnobservedD1Results(logger, statementCount);
      logger.increment("d1SettledOperations");
      logger.increment("failedStatements", statementCount);
      span.fail({
        statementCount,
        // A rejected batch does not identify which statement failed.
        ...(!resultIsBatch
          ? { queryId: identity.id, variant: identity.variant }
          : {}),
        ...errorLogData(error),
      });
    };
    const recordSuppressedOverload = (mode: "retry" | "ignore") => {
      recordHotspot(false);
      markUnobservedD1Results(logger, statementCount);
      logger.increment("d1SettledOperations");
      if (mode === "retry") {
        logger.increment("d1Retries", statementCount);
      }
      const suffix = mode === "retry" ? "overload_retried" : "overload_ignored";
      logger.warn(`${operation}.${suffix}`, {
        statementCount,
        ...(!resultIsBatch
          ? { queryId: identity.id, variant: identity.variant }
          : {}),
      });
      span.end({ statementCount, overload: mode });
    };

    const overloadScope = currentD1OverloadTelemetry();
    if (overloadScope.mode !== "normal" && isD1Overload(error)) {
      if (overloadScope.mode === "retry" && overloadScope.onRetryableOverload) {
        let resolved = false;
        overloadScope.onRetryableOverload((outcome) => {
          if (resolved) return;
          resolved = true;
          if (outcome === "retried") {
            recordSuppressedOverload("retry");
          } else {
            recordTerminalFailure();
          }
        });
        throw error;
      }
      recordSuppressedOverload(overloadScope.mode);
      throw error;
    }

    recordTerminalFailure();
    throw error;
  }
}
function wrapD1Statement(
  statement: D1PreparedStatement,
  logger: InvocationLogger,
  kind: string,
  bindingCount = 0,
  trustedIdentity: TrustedQueryIdentity = currentQueryIdentity(),
  trustedFilter: SafeFilterShape | undefined = currentQueryFilterShape(),
  payloadMarkers?: readonly string[],
): D1PreparedStatement {
  const proxy = new Proxy(statement, {
    get(target, property, receiver) {
      if (property === "bind") {
        return (...values: unknown[]) =>
          wrapD1Statement(
            target.bind(...values),
            logger,
            kind,
            values.length,
            trustedIdentity,
            trustedFilter,
            payloadMarkers,
          );
      }
      if (
        property === "all" ||
        property === "run" ||
        property === "first" ||
        property === "raw"
      ) {
        return (...args: unknown[]) =>
          measureD1(
            logger,
            `d1.${String(property)}`,
            { statementKind: kind, bindingCount },
            1,
            () =>
              (target[property] as (...values: unknown[]) => Promise<unknown>)(
                ...args,
              ),
            false,
            [],
            trustedIdentity,
            trustedFilter,
            [],
            payloadMarkers,
          );
      }
      const value = Reflect.get(target, property, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  RAW_D1_STATEMENT.set(proxy, statement);
  D1_STATEMENT_IDENTITY.set(proxy, trustedIdentity);
  if (trustedFilter) D1_STATEMENT_FILTER.set(proxy, trustedFilter);
  if (payloadMarkers) D1_PAYLOAD_MARKERS.set(proxy, payloadMarkers);
  return proxy;
}
function unwrapD1Statement(
  statement: D1PreparedStatement,
): D1PreparedStatement {
  return RAW_D1_STATEMENT.get(statement) ?? statement;
}
function wrapD1Database<T extends D1Database | D1DatabaseSession>(
  database: T,
  logger: InvocationLogger,
): T {
  if (!database || typeof database !== "object") {
    return database;
  }
  return new Proxy(database, {
    get(target, property, receiver) {
      if (property === "prepare" || property === PREPARE_TAGGED) {
        return (sql: string, tag?: string) => {
          const kind = statementKind(sql);
          return wrapD1Statement(
            target.prepare(sql),
            logger,
            kind,
            0,
            property === PREPARE_TAGGED
              ? preparedQueryIdentity(tag)
              : undefined,
            undefined,
            kind === "select" || kind === "with"
              ? d1PayloadMarkers(sql)
              : undefined,
          );
        };
      }
      if (property === "batch") {
        return <T>(statements: D1PreparedStatement[]) =>
          measureD1(
            logger,
            "d1.batch",
            { statementCount: statements.length },
            statements.length,
            () => target.batch<T>(statements.map(unwrapD1Statement)),
            true,
            statements.map(
              (item) =>
                D1_STATEMENT_IDENTITY.get(item) ?? currentQueryIdentity(),
            ),
            undefined,
            undefined,
            statements.map((item) => D1_STATEMENT_FILTER.get(item)),
            undefined,
            statements.map((item) => D1_PAYLOAD_MARKERS.get(item)),
          );
      }
      if (property === "exec" && "exec" in target) {
        return (sql: string) =>
          measureD1(
            logger,
            "d1.exec",
            { statementKind: statementKind(sql) },
            1,
            () => target.exec(sql),
          );
      }
      const value = Reflect.get(target, property, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
/**
 * Lets the analytics reads of this invocation go to a D1 replica. Only the
 * entry points of a request call it: collection, scheduled tasks and Durable
 * Objects keep reading what they have just written.
 */
export function allowReplicaReads(logger: InvocationLogger): void {
  if (!REPLICA_SESSIONS.has(logger))
    REPLICA_SESSIONS.set(logger, new WeakMap());
}
/**
 * Takes that back for the rest of the invocation, for a request that acts on
 * what it counts: a message it sends cannot be corrected later.
 */
export function keepReadsOnPrimary(env: Pick<Env, "DB">): void {
  const observed = OBSERVED_D1.get(env.DB);
  if (observed) REPLICA_SESSIONS.delete(observed.logger);
}
function openReplicaSession(
  env: Pick<Env, "DB">,
  start: D1SessionConstraint,
  replace: boolean,
): D1Readable | undefined {
  const observed = OBSERVED_D1.get(env.DB);
  const sessions = observed && REPLICA_SESSIONS.get(observed.logger);
  if (!sessions || typeof observed.database.withSession !== "function")
    return undefined;
  const current = replace ? undefined : sessions.get(observed.database);
  if (current) return current;
  const session = wrapD1Database(
    observed.database.withSession(start),
    observed.logger,
  );
  sessions.set(observed.database, session);
  return session;
}
/** The binding itself, which outlives the observation of one invocation. */
export function underlyingDatabase(env: Pick<Env, "DB">): D1Database {
  return OBSERVED_D1.get(env.DB)?.database ?? env.DB;
}
/**
 * The database to read recorded facts from: visits, events and what is
 * aggregated from them. With read replication on, D1 answers from the nearest
 * copy, which can be some seconds behind; `env.DB` always asks the primary.
 *
 * An invocation has one session per database, so none of its reads sees an
 * older state than the one before it. A read that needs what an earlier one
 * found, like the hours that are aggregated already, relies on that.
 */
export function replicaDatabase(env: Pick<Env, "DB">): D1Readable {
  // Starting at the primary would cost every request the round trip that
  // replicas are there to save.
  return openReplicaSession(env, "first-unconstrained", false) ?? env.DB;
}
/**
 * The next read of this invocation asks the primary, and a replica answers the
 * ones after it only once it is as recent. For facts that are joined with what
 * the browser has already seen live.
 */
export function catchUpReplicaReads(env: Pick<Env, "DB">): void {
  openReplicaSession(env, "first-primary", true);
}
function wrapAsyncBinding<T extends object>(
  binding: T,
  logger: InvocationLogger,
  resource: "kv" | "r2",
): T {
  return new Proxy(binding, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver);
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        const operation = `${resource}.${String(property)}`;
        const span = logger.startSpan(operation);
        logger.increment(resource === "kv" ? "kvOperations" : "r2Operations");
        try {
          const result = value.apply(target, args);
          if (!(result instanceof Promise)) {
            span.end();
            return result;
          }
          return result.then(
            (resolved) => {
              span.end();
              return resolved;
            },
            (error) => {
              span.fail(errorLogData(error));
              throw error;
            },
          );
        } catch (error) {
          span.fail(errorLogData(error));
          throw error;
        }
      };
    },
  });
}
function wrapDurableObjectNamespace(
  namespace: DurableObjectNamespace,
  logger: InvocationLogger,
): DurableObjectNamespace {
  if (!namespace || typeof namespace !== "object") {
    return namespace;
  }
  return new Proxy(namespace, {
    get(target, property, receiver) {
      if (property !== "get") {
        const value = Reflect.get(target, property, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      }
      return (...args: Parameters<DurableObjectNamespace["get"]>) => {
        const stub = target.get(...args);
        return new Proxy(stub, {
          get(stubTarget, stubProperty, stubReceiver) {
            const value = Reflect.get(stubTarget, stubProperty, stubReceiver);
            if (stubProperty !== "fetch" || typeof value !== "function") {
              return typeof value === "function"
                ? value.bind(stubTarget)
                : value;
            }
            return (...fetchArgs: Parameters<DurableObjectStub["fetch"]>) => {
              const span = logger.startSpan("do.fetch");
              logger.increment("doCalls");
              try {
                return value.apply(stubTarget, fetchArgs).then(
                  (response: Response) => {
                    span.end({ status: response.status });
                    return response;
                  },
                  (error: unknown) => {
                    span.fail(errorLogData(error));
                    throw error;
                  },
                );
              } catch (error) {
                // A synchronous fetch failure must also close the measured span.
                span.fail(errorLogData(error));
                throw error;
              }
            };
          },
        });
      };
    },
  }) as DurableObjectNamespace;
}
/**
 * Binds request-scoped instrumentation without mutating Cloudflare bindings.
 * The proxy is installed only on the Hono context or server request context.
 */
export function instrumentEnv(env: Env, logger: InvocationLogger): Env {
  if ((env as Env & { [INSTRUMENTED_ENV]?: boolean })[INSTRUMENTED_ENV]) {
    return env;
  }
  // Preserve binding identity inside this invocation without sharing wrappers
  // between loggers or reusing a wrapper after the underlying binding changes.
  let rawDb: D1Database | undefined;
  let observedDb: D1Database | undefined;
  return new Proxy(env, {
    get(target, property, receiver) {
      if (property === INSTRUMENTED_ENV) return true;
      if (property === INVOCATION_LOGGER) return logger;
      if (property === "DB") {
        const database = target.DB;
        if (!database || typeof database !== "object") {
          rawDb = undefined;
          observedDb = undefined;
          return database;
        }
        if (!observedDb || rawDb !== database) {
          observedDb = wrapD1Database(database, logger);
          OBSERVED_D1.set(observedDb, { database, logger });
          rawDb = database;
        }
        return observedDb;
      }
      if (property === "INGEST_DO") {
        const namespace = target.INGEST_DO;
        if (!namespace || typeof namespace !== "object") {
          return namespace;
        }
        return wrapDurableObjectNamespace(namespace, logger);
      }
      if (property === "SITE_SETTINGS_KV" && target.SITE_SETTINGS_KV) {
        return wrapAsyncBinding(target.SITE_SETTINGS_KV, logger, "kv");
      }
      if (property === "ARCHIVE_BUCKET" && target.ARCHIVE_BUCKET) {
        return wrapAsyncBinding(target.ARCHIVE_BUCKET, logger, "r2");
      }
      return Reflect.get(target, property, receiver);
    },
  }) as Env;
}
export function getInvocationLogger(env: Env): InvocationLogger | undefined {
  return (env as Env & { [INVOCATION_LOGGER]?: InvocationLogger })[
    INVOCATION_LOGGER
  ];
}
export async function measureExternalFetch(
  logger: InvocationLogger | undefined,
  operation: string,
  action: () => Promise<Response>,
): Promise<Response> {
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
