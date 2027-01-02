import { validateAnalyticsEngineConfig } from "@/lib/analytics-engine-config";
import {
  type InvocationAggregate,
  type InvocationDimensions,
  normalizeInvocationView,
} from "@/lib/edge/admin/observability/invocation-metrics-model";
import { buildInvocationStatements } from "@/lib/edge/admin/observability/invocation-metrics-sql";
import { queryInvocationMetrics } from "@/lib/edge/admin/observability/invocation-metrics-transport";
import { analyticsEngineSqlEndpoint } from "@/lib/edge/admin/observability/request-observation-model";
import { isAnalyticsEngineDisabled } from "@/lib/edge/analytics-engine/config";
import {
  localQuestion,
  localStoreFetch,
} from "@/lib/edge/analytics-engine/local-store";
import {
  analyticsEngineReaderToken,
  readAnalyticsEngineReaderConfig,
} from "@/lib/edge/analytics-engine/reader-config";
import { type Env } from "@/lib/edge/types";

import { safeBuildVersion } from "./identity";

const DAY = 86400000;
const MAX_AE_QUERIES = 10;
const MAX_ERROR_SAMPLES = 20;
const MAX_SLOW_SAMPLES = 12;
export type CollectionStatus =
  "ready" | "partial" | "no_data" | "unavailable" | "failed";

export function reportWindow(now: number) {
  const to = Math.floor(now / DAY) * DAY;
  return {
    from: to - DAY,
    to,
    reportDate: new Date(to - DAY).toISOString().slice(0, 10),
  };
}

function numberOrNull(value: unknown): number | null {
  const n =
    typeof value === "number"
      ? value
      : typeof value === "string" && /^\d+(?:\.\d+)?$/.test(value)
        ? Number(value)
        : NaN;
  return Number.isFinite(n) && n >= 0 && n <= Number.MAX_SAFE_INTEGER
    ? n
    : null;
}
const ERROR_CODES = new Set([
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
  "integrations_unhandled_error",
  "mcp_tool_failed",
  "unclassified_logged_error",
]);
const ERROR_OPS = new Set([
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
  "integrations.route",
  "mcp.tool",
]);
export const NON_API_ROUTES = new Set([
  "api.other",
  "page.other",
  "page.dashboard.workspace",
  "page.dashboard.team",
  "page.dashboard.other",
  "page.dashboard.analytics.overview",
  "page.dashboard.analytics.pages",
  "page.dashboard.analytics.referrers",
  "page.dashboard.analytics.campaigns",
  "page.dashboard.analytics.browsers",
  "page.dashboard.analytics.devices",
  "page.dashboard.analytics.geo",
  "page.dashboard.analytics.performance",
  "page.dashboard.analytics.events",
  "page.dashboard.analytics.visitors",
  "page.dashboard.analytics.sessions",
  "server_function.handler",
  "server_function.dashboard.bootstrap",
  "server_function.dashboard.custom",
  "do.ingest",
  "do.snapshot",
  "do.active",
  "do.diagnostic",
  "do.reconcile",
  "do.flush",
  "do.ws",
  "do.other",
  "do.alarm",
  "do.websocket",
  "scheduled.tasks",
]);
export function safeReportRoute(
  route: string,
  registered: ReadonlySet<string>,
) {
  if (NON_API_ROUTES.has(route) || registered.has(route)) return route;
  return "api.other";
}
function dimensions(
  row: InvocationDimensions,
  registered: ReadonlySet<string>,
) {
  return {
    source: row.source,
    trigger: row.trigger,
    routeKey: safeReportRoute(row.routeKey, registered),
    build: safeBuildVersion(row.appVersion),
  };
}
function safeError(row: {
  code: string | null;
  operation: string | null;
  category: string | null;
}) {
  return {
    code: row.code && ERROR_CODES.has(row.code) ? row.code : null,
    operation:
      row.operation && ERROR_OPS.has(row.operation) ? row.operation : null,
    category: row.category,
  };
}
// All input rows pass the existing safe normalizer first. Add only enumerated,
// finite numeric fields; do not forward provider response objects.
function metric(row: InvocationAggregate, raw: Record<string, unknown>) {
  return {
    retainedSamples: row.retainedSamples,
    estimatedInvocations: row.estimatedInvocations,
    maxSampleInterval: row.maxSampleInterval,
    handlerWeight: row.handlerWeight,
    p50: row.p50,
    p95: row.p95,
    p99: row.p99,
    invocationWallMs: row.invocationWallMs,
    workerD1Statements: row.workerD1Statements,
    doFetchCalls: row.doFetchCalls,
    weighted: row.weighted,
    d1RowsWritten: {
      observed: numberOrNull(raw.writeObserved),
      applicable: numberOrNull(raw.writeApplicable),
      complete: numberOrNull(raw.writeComplete),
      partial: numberOrNull(raw.writePartial),
    },
    d1Failures: numberOrNull(raw.d1Failures),
    d1Retries: numberOrNull(raw.d1Retries),
    failureWeight: numberOrNull(raw.failureWeight),
  };
}
function extendAggregate(sql: string) {
  const write = "intDiv(double19,4096) % 4";
  const worker = "blob1 = 'worker' AND double4 > 0";
  return sql.replace(
    " FROM ",
    ", SUM(if(" +
      worker +
      ", _sample_interval,0)) AS writeApplicable, SUM(if(" +
      worker +
      " AND " +
      write +
      " = 2,_sample_interval,0)) AS writeComplete, SUM(if(" +
      worker +
      " AND " +
      write +
      " = 1,_sample_interval,0)) AS writePartial, SUM(if(" +
      worker +
      " AND " +
      write +
      " IN (1,2),double7*_sample_interval,0.0)) AS writeObserved, SUM(if(blob1 = 'worker',double5*_sample_interval,0.0)) AS d1Failures, SUM(if(blob1 = 'worker',double10*_sample_interval,0.0)) AS d1Retries, SUM(if(blob6 = 'failure',_sample_interval,0)) AS failureWeight FROM ",
  );
}

export async function collectAePerformance(
  env: Env,
  now: number,
  fetchImpl: typeof fetch,
) {
  const empty = {
    status: "unavailable" as CollectionStatus,
    overview: [] as Array<ReturnType<typeof metric> & { build: string }>,
    routes: [] as Array<
      ReturnType<typeof dimensions> & ReturnType<typeof metric>
    >,
    hotspots: [] as Array<Record<string, unknown>>,
    errors: [] as Array<Record<string, unknown>>,
    errorSamples: [] as Array<Record<string, unknown>>,
    slowSamples: [] as Array<Record<string, unknown>>,
    limited: [] as string[],
  };
  if (isAnalyticsEngineDisabled(env) || !env.INVOCATION_METRICS) return empty;
  let config, token, apiUrl;
  try {
    config = await readAnalyticsEngineReaderConfig(env);
    apiUrl = analyticsEngineSqlEndpoint(env);
    if (!apiUrl || !config.configured || validateAnalyticsEngineConfig(config))
      return empty;
    token = await analyticsEngineReaderToken(env, config);
    if (!token) return { ...empty, status: "failed" as const };
  } catch {
    return { ...empty, status: "failed" as const };
  }
  const { apiApp } = await import("@/lib/hono/app");
  const registered = new Set(
    apiApp.routes
      .filter((route) => route.path !== "*" && route.path.startsWith("/"))
      .map((route) => "api:" + route.path),
  );
  const { from, to } = reportWindow(now);
  const params = (view: string, limit: number) =>
    new URLSearchParams({
      view,
      from: String(from),
      to: String(to),
      limit: String(limit),
      interval: "day",
      timeZone: "UTC",
    });
  const build = (view: string, limit: number) =>
    buildInvocationStatements(params(view, limit), now)?.statements ?? [];
  const localFetch = localStoreFetch(env);
  // The questions have the same window and no other filter.
  const localQuery = localFetch
    ? buildInvocationStatements(params("overview", 100), now)?.query
    : null;
  const baseOverview = build("overview", 100).find(
    (x) => x.name === "summary",
  )!;
  const baseRoute = build("routes", 100)[0]!;
  const error = build("errors", 100)[0]!;
  const sample = build("samples", 100)[0]!;
  // Reuse production SQL builders, but keep the reporting window and limits fixed.
  const overviewSql = extendAggregate(
    baseOverview.sql
      .replace("SELECT ", "SELECT blob10 AS appVersion, ")
      .replace(
        " LIMIT 1 FORMAT",
        " GROUP BY blob10 ORDER BY estimatedInvocations DESC LIMIT 100 FORMAT",
      ),
  );
  const routeSql = extendAggregate(baseRoute.sql);
  const jobs = [
    { key: "overview", sql: overviewSql, limit: 100 },
    { key: "routes", sql: routeSql, limit: 100 },
    {
      key: "resourceRoutes",
      sql: routeSql.replace(
        "ORDER BY estimatedInvocations DESC",
        "ORDER BY d1RowsReadObserved DESC",
      ),
      limit: 100,
    },
    {
      key: "failureRoutes",
      sql: routeSql.replace(
        "ORDER BY estimatedInvocations DESC",
        "ORDER BY failureWeight DESC",
      ),
      limit: 100,
    },
    ...build("hotspots", 15)
      .filter((x) => x.name !== "summary")
      .map((x) => ({ key: x.name, sql: x.sql, limit: x.limit })),
    { key: "errors", sql: error.sql, limit: 100 },
    {
      key: "errorSamples",
      sql: sample.sql.replace(
        " ORDER BY timestampSeconds DESC",
        " AND (blob6 = 'failure' OR blob12 != '') ORDER BY timestampSeconds DESC",
      ),
      limit: 100,
    },
    {
      key: "slowSamples",
      sql: sample.sql.replace(
        "ORDER BY timestampSeconds DESC",
        "ORDER BY invocationWallMs DESC",
      ),
      limit: 100,
    },
  ].slice(0, MAX_AE_QUERIES);
  const deadline = AbortSignal.timeout(20000);
  const results = new Map<string, Record<string, unknown>[]>();
  let failed = 0;
  for (let i = 0; i < jobs.length; i += 2) {
    if (deadline.aborted) {
      failed += jobs.length - i;
      empty.limited.push(...jobs.slice(i).map((job) => job.key));
      break;
    }
    await Promise.all(
      jobs.slice(i, i + 2).map(async (job) => {
        try {
          const result = await queryInvocationMetrics({
            apiUrl,
            accountId: config.accountId,
            token,
            sql: localQuery
              ? localQuestion("invocations", job.key, {
                  query: localQuery,
                  limit: job.limit,
                })
              : job.sql,
            limit: job.limit,
            fetchImpl: localFetch ?? fetchImpl,
            signal: deadline,
          });
          if (!result.ok) {
            failed++;
            empty.limited.push(job.key);
            return;
          }
          if (result.rows.length >= job.limit) empty.limited.push(job.key);
          results.set(job.key, result.rows);
        } catch {
          failed++;
          empty.limited.push(job.key);
        }
      }),
    );
  }
  const guard = (key: string, run: () => void) => {
    try {
      run();
    } catch {
      failed++;
      empty.limited.push(key);
    }
  };
  for (const raw of results.get("overview") ?? [])
    guard("overview", () => {
      const value = normalizeInvocationView("overview", { summary: [raw] }).data
        .summary;
      if (value && value.retainedSamples > 0)
        empty.overview.push({
          ...metric(value, raw),
          build: safeBuildVersion(raw.appVersion),
        });
    });
  const routeKeys = new Set<string>();
  // Round robin keeps scarce failure / cost routes from being crowded out.
  const routeGroups = ["failureRoutes", "resourceRoutes", "routes"].map(
    (key) => results.get(key) ?? [],
  );
  for (let i = 0; i < 100 && empty.routes.length < 100; i++)
    for (const group of routeGroups) {
      const raw = group[i];
      if (!raw || empty.routes.length >= 100) continue;
      guard("routes", () => {
        const row = normalizeInvocationView("routes", { routes: [raw] }).data
          .routes[0]!;
        const dim = dimensions(row, registered);
        // Unknown routes cannot safely be merged after percentile aggregation.
        if (dim.routeKey !== row.routeKey) return;
        const key = JSON.stringify(dim);
        if (routeKeys.has(key)) return;
        routeKeys.add(key);
        empty.routes.push({ ...dim, ...metric(row, raw) });
      });
    }
  for (const kind of ["api-hot", "sql-engine-fallback", "scan"] as const)
    for (const raw of results.get(kind) ?? [])
      guard(kind, () => {
        const row = normalizeInvocationView("hotspots", { [kind]: [raw] }).data
          .hotspots[kind]?.[0];
        if (!row) return;
        const dim = dimensions(row, registered);
        if (dim.routeKey !== row.routeKey) return;
        empty.hotspots.push({
          ...dim,
          kind,
          queryId: row.queryId,
          variant: row.variant,
          granularity: row.granularity,
          retainedSamples: row.retainedSamples,
          estimatedInvocations: row.estimatedInvocations,
          weightedValue: row.weightedValue,
        });
      });
  for (const raw of results.get("errors") ?? [])
    guard("errors", () => {
      const row = normalizeInvocationView("errors", { errors: [raw] }).data
        .errors[0]!;
      const dim = dimensions(row, registered);
      if (dim.routeKey !== row.routeKey) return;
      empty.errors.push({
        ...dim,
        ...safeError(row),
        resultClass: row.resultClass,
        retainedSamples: row.retainedSamples,
        estimatedInvocations: row.estimatedInvocations,
        maxSampleInterval: row.maxSampleInterval,
      });
    });
  const fingerprints = new Set<string>();
  for (const raw of results.get("errorSamples") ?? [])
    guard("errorSamples", () => {
      const row = normalizeInvocationView("samples", { samples: [raw] }).data
        .samples[0]!;
      const dim = dimensions(row, registered);
      if (dim.routeKey !== row.routeKey) return;
      for (const item of row.details?.errorDiagnostics?.errors ?? []) {
        const key = JSON.stringify([dim, item.fingerprint]);
        if (
          fingerprints.has(key) ||
          empty.errorSamples.length >= MAX_ERROR_SAMPLES
        )
          continue;
        fingerprints.add(key);
        empty.errorSamples.push({ ...dim, diagnostic: item });
      }
    });
  const slowRoutes = new Set<string>();
  for (const raw of results.get("slowSamples") ?? [])
    guard("slowSamples", () => {
      const row = normalizeInvocationView("samples", { samples: [raw] }).data
        .samples[0]!;
      const dim = dimensions(row, registered);
      if (
        dim.routeKey !== row.routeKey ||
        empty.slowSamples.length >= MAX_SLOW_SAMPLES
      )
        return;
      const key = JSON.stringify(dim);
      if (slowRoutes.has(key)) return;
      slowRoutes.add(key);
      empty.slowSamples.push({
        ...dim,
        ...safeError(row),
        resultClass: row.resultClass,
        invocationWallMs: row.invocationWallMs,
        handlerWallMs: row.handlerWallMs,
        httpStatus: row.httpStatus,
        sampleInterval: row.sampleInterval,
        dominantPhase: row.dominantPhase,
        phases: row.details?.phases ?? [],
        queries: row.details?.queries ?? [],
        coverage: row.details?.coverage ?? null,
      });
    });
  const hasData =
    empty.overview.length +
      empty.routes.length +
      empty.errors.length +
      empty.hotspots.length +
      empty.errorSamples.length +
      empty.slowSamples.length >
    0;
  empty.status = hasData
    ? failed || empty.limited.length
      ? "partial"
      : "ready"
    : failed
      ? "failed"
      : "no_data";
  empty.limited = [...new Set(empty.limited)];
  return empty;
}
