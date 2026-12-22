import { z } from "zod";

import {
  QUERY_REGISTRY,
  QUERY_VARIANTS,
  UNKNOWN_QUERY_ID,
} from "@/lib/edge/analytics-engine/query-registry";
import {
  decodeErrorDiagnostics,
  type SafeErrorDiagnostic,
} from "@/lib/edge/observability/error-diagnostics";

import { safeReportRoute } from "./ae";
import { DO_REPORT_METRICS } from "./do";
import { safeBuildVersion } from "./identity";

const num = z.number().finite().nonnegative().max(Number.MAX_SAFE_INTEGER);
const count = num.int();
const nullable = num.nullable();
const status = z.enum(["ready", "partial", "no_data", "unavailable", "failed"]);
const coverage = z.enum(["complete", "partial", "unavailable"]);
const weighted = z.strictObject({
  applicable: num,
  complete: num,
  partial: num,
  observed: num,
  value: nullable,
  coverage,
  lowerBound: z.boolean(),
});
const weightedMetrics = z.strictObject({
  d1RowsRead: weighted,
  d1SqlEngineMs: weighted,
  d1ApiWallMs: weighted,
  doFetchWallMs: weighted,
  doSqlRowsRead: weighted,
});
const metrics = {
  retainedSamples: count,
  estimatedInvocations: num,
  maxSampleInterval: nullable,
  handlerWeight: num,
  p50: nullable,
  p95: nullable,
  p99: nullable,
  invocationWallMs: num,
  workerD1Statements: num,
  doFetchCalls: num,
  weighted: weightedMetrics,
  d1RowsWritten: z.strictObject({
    observed: nullable,
    applicable: nullable,
    complete: nullable,
    partial: nullable,
  }),
  d1Failures: nullable,
  d1Retries: nullable,
  failureWeight: nullable,
};
const version = z
  .string()
  .refine((value) => value === "unknown" || safeBuildVersion(value) === value);
const queryId = z
  .string()
  .refine((value) => value === UNKNOWN_QUERY_ID || QUERY_REGISTRY.has(value));
const variant = z.enum(QUERY_VARIANTS);
const granularity = z.enum([
  "provider-family",
  "query-operation",
  "sql-template",
  "unknown",
]);
const result = z.enum(["ok", "client_error", "failure", "canceled"]);
const errorCode = z
  .enum([
    "d1_operation_failed",
    "unhandled_request",
    "do_alarm_failed",
    "scheduled_failed",
    "websocket_failed",
    "websocket_snapshot_failed",
    "do_flush_visit_batch_failed",
    "do_flush_visit_failed",
    "do_flush_custom_event_failed",
    "query_application_failed",
    "ae_reader_invalid_query",
    "ae_reader_auth_failed",
    "ae_reader_rate_limited",
    "ae_reader_timeout",
    "ae_reader_upstream_failed",
    "ae_reader_invalid_response",
    "ae_reader_config_failed",
    "unclassified_logged_error",
  ])
  .nullable();
const operation = z
  .enum([
    "d1.all",
    "d1.first",
    "d1.run",
    "d1.raw",
    "d1.exec",
    "d1.batch",
    "request",
    "do.alarm",
    "scheduled.tasks",
    "do.websocket",
    "do.websocket.initial_snapshot",
    "do.flush.visit_batch",
    "do.flush.visit",
    "do.flush.custom_event",
    "query.application",
    "ae.reader.sql",
  ])
  .nullable();
const category = z
  .enum(["database", "application", "infrastructure", "unknown"])
  .nullable();
const errorFields = { code: errorCode, operation, category };
const phase = z.enum([
  "route.handler",
  "page.handler",
  "page.middleware",
  "server_function.handler",
  "dashboard.bootstrap",
  "dashboard.profile",
  "dashboard.team_snapshot",
  "dashboard.ssr.analytics",
  "do.fetch.handler",
  "do.schema_ready",
  "do.maintenance",
  "do.alarm.reconcile",
  "do.websocket.initial_snapshot",
  "d1.all",
  "d1.first",
  "d1.run",
  "d1.raw",
  "d1.exec",
  "d1.batch",
  "do.fetch",
  "background.drain",
  "event_type_context",
  "event_type_detail.overview",
  "event_type_detail.trend",
  "event_type_detail.context_cards",
  "event_type_detail.not_found_report",
  "event_type_detail.download_report",
  "event_type_detail.site_search_report",
]);
const phases = z
  .array(z.strictObject({ id: phase, count, wallMs: num }))
  .max(6);
const queries = z
  .array(
    z.strictObject({
      id: queryId,
      variant,
      granularity,
      count,
      apiWallMs: num,
      sqlEngineMs: num,
      rowsRead: num,
      rowsWritten: num,
      attempts: num,
      failed: z.boolean(),
      coverage: z.strictObject({
        api: coverage,
        engine: coverage,
        rowsRead: coverage,
        rowsWritten: coverage,
        attempts: coverage,
      }),
    }),
  )
  .max(6);
const sampleCoverage = z
  .strictObject({
    query: z.enum(["complete", "partial"]),
    queryGranularity: z.enum([
      "none",
      "partial",
      "sql-template",
      "provider-family",
      "mixed",
    ]),
    templateStatements: count,
    familyStatements: count,
  })
  .nullable();
const limitNames = z.enum([
  "overview",
  "routes",
  "resourceRoutes",
  "failureRoutes",
  "api-hot",
  "sql-engine-fallback",
  "scan",
  "errors",
  "errorSamples",
  "slowSamples",
]);
const aggregateMetric = z.strictObject({ observed: count, sum: num, max: num });
function stable(value: unknown): string {
  if (Array.isArray(value)) return "[" + value.map(stable).join(",") + "]";
  if (value !== null && typeof value === "object")
    return (
      "{" +
      Object.entries(value)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, item]) => JSON.stringify(key) + ":" + stable(item))
        .join(",") +
      "}"
    );
  return JSON.stringify(value) ?? "undefined";
}
/** Re-run the safe error decoder and require exact equality, including nested keys. */
const errorDiagnostic = z.custom<SafeErrorDiagnostic>((value) => {
  const decoded = decodeErrorDiagnostics({
    version: 1,
    diagnosticId: "00000000-0000-4000-8000-000000000000",
    errors: [value],
    dropped: 0,
  });
  return (
    decoded?.errors.length === 1 && stable(decoded.errors[0]) === stable(value)
  );
});
export function performanceReportSchema(registeredRoutes: ReadonlySet<string>) {
  const route = z
    .string()
    .refine((value) => safeReportRoute(value, registeredRoutes) === value);
  const dimensions = {
    source: z.enum(["worker", "do"]),
    trigger: z.enum(["request", "alarm", "scheduled", "websocket"]),
    routeKey: route,
    build: version,
  };
  return z.strictObject({
    schemaVersion: z.literal(1),
    reportDate: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .refine((value) => {
        const time = Date.parse(value + "T00:00:00Z");
        return (
          Number.isFinite(time) &&
          new Date(time).toISOString().slice(0, 10) === value
        );
      }),
    identity: z.strictObject({
      instanceId: z
        .string()
        .regex(
          /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
        ),
      version,
      gitSha: z
        .string()
        .regex(/^[0-9a-f]{40}$/)
        .nullable(),
    }),
    overview: z.strictObject({
      status,
      builds: z.array(z.strictObject({ build: version, ...metrics })).max(100),
    }),
    routes: z.strictObject({
      status,
      items: z.array(z.strictObject({ ...dimensions, ...metrics })).max(100),
    }),
    diagnostics: z.strictObject({
      status,
      hotspots: z
        .array(
          z.strictObject({
            ...dimensions,
            kind: z.enum(["api-hot", "sql-engine-fallback", "scan"]),
            queryId,
            variant: variant.nullable(),
            granularity,
            retainedSamples: count,
            estimatedInvocations: num,
            weightedValue: num,
          }),
        )
        .max(45),
      errors: z
        .array(
          z.strictObject({
            ...dimensions,
            ...errorFields,
            resultClass: result,
            retainedSamples: count,
            estimatedInvocations: num,
            maxSampleInterval: nullable,
          }),
        )
        .max(100),
      errorSamples: z
        .array(z.strictObject({ ...dimensions, diagnostic: errorDiagnostic }))
        .max(20),
      slowSamples: z
        .array(
          z.strictObject({
            ...dimensions,
            ...errorFields,
            resultClass: result,
            invocationWallMs: num,
            handlerWallMs: nullable,
            httpStatus: z.number().int().min(100).max(599).nullable(),
            sampleInterval: num,
            dominantPhase: phase.nullable(),
            phases,
            queries,
            coverage: sampleCoverage,
          }),
        )
        .max(12),
      limited: z.array(limitNames).max(10),
    }),
    durableObjects: z.strictObject({
      status,
      coverage: z.strictObject({
        requested: count.max(20),
        observed: count.max(20),
        failed: count.max(20),
        complete: count.max(20),
      }),
      engines: z.strictObject({ v1: count.max(20), v2: count.max(20) }),
      metrics: z.partialRecord(z.enum(DO_REPORT_METRICS), aggregateMetric),
    }),
    scheduledTasks: z.strictObject({
      status,
      items: z
        .array(
          z.strictObject({
            taskKey: z.enum([
              "notification_tick",
              "visit_hourly_rollup",
              "database_maintenance",
            ]),
            status: z.enum(["success", "partial", "failed", "skipped"]),
            runs: count,
            durationSum: nullable,
            durationMax: nullable,
          }),
        )
        .max(12),
    }),
    truncated: z.boolean(),
  });
}
