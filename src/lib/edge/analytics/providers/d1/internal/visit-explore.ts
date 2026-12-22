import { AGGREGATE_OPERATORS } from "@/lib/analytics/calculation";
import { pinExploreStatisticEdges } from "@/lib/analytics/explore-statistic-values";
import { AnalyticsProviderDomainError } from "@/lib/edge/analytics/application/errors";
import {
  type EventExploreExecution,
  guardEventExploreExecution,
  visitExploreProjectionDenied,
} from "@/lib/edge/analytics/application/event-explore-policy";
import type { TypedQueryProviderResult } from "@/lib/edge/analytics/application/provider-registry";
import {
  analyticsFilterRegistry,
  attachScopedFilterMetadata,
  EMPTY_FILTER_DOCUMENT,
  filterFingerprint,
  prepareScopedQuery,
  scopedFilterMetadata,
} from "@/lib/edge/analytics/contract";
import { comparisonMetricRegistry } from "@/lib/edge/analytics/contract/comparison-metrics";
import {
  orderExploreRows,
  visitExploreColumns,
} from "@/lib/edge/analytics/contract/event-explore-presentation";
import {
  type ExploreResult,
  type ExploreRow,
  ExploreVisitParamsSchema,
  type VisitExploreQuery,
} from "@/lib/edge/analytics/contract/operations/explore";
import { SITE_PK_FROM_SITE_ID_SQL } from "@/lib/edge/sites/identity-sql";
import type { Env } from "@/lib/edge/types";
import { filterDocumentUsesAdvancedExpressions } from "@/lib/filter-contract/filter-types";
import {
  decodePageCursor,
  encodePageCursor,
  InvalidCursorError,
  paginationBinding,
} from "@/lib/pagination";

import {
  buildTimeBuckets,
  buildVisitSourceCte,
  queryD1All,
  timeBucketCase,
  timeBucketTimestamp,
  visitSourceBindings,
} from "./core";
import {
  attachExploreStatistics,
  numericStatisticSql,
  readExploreStatistics,
} from "./explore-statistics";
import { resolveFilterSqlCoverageTime } from "./filter-sql-history";
import { reportSingleVisitSessionSql } from "./report-bounces";
import { scopedDatasetFor } from "./scoped-dataset";

const MAX_VISITS = 20_000,
  MAX_GROUPS = 1_000,
  MAX_VALUE_BYTES = 512,
  MAX_RANGE = 90 * 86_400_000;
const MAX_PAYLOAD_BYTES = 8 * 1024 * 1024,
  MAX_PAYLOAD_NODES = 200_000;
const COLUMNS = {
  pathname: "pathname",
  title: "title",
  hostname: "hostname",
  referrerHost: "referrer_host",
  utmSource: "utm_source",
  utmMedium: "utm_medium",
  utmCampaign: "utm_campaign",
  utmTerm: "utm_term",
  utmContent: "utm_content",
  country: "country",
  region: "region",
  city: "city",
  browser: "browser",
  os: "os",
  deviceType: "device_type",
  visitedAt: "started_at",
} as const;

function invalid(path: string, code: string): never {
  throw new AnalyticsProviderDomainError({
    kind: "invalid-input",
    issues: [{ path, code }],
  });
}
function expensive(): never {
  throw new AnalyticsProviderDomainError({
    kind: "query-cost-exceeded",
    cost: 10_000,
  });
}
function windowFor(t: VisitExploreQuery["time"]) {
  return {
    startMs: t.range.startMs,
    endExclusiveMs: t.range.endExclusiveMs,
    nowMs: t.capturedAtMs,
    timeZone: t.reportingTimeZone,
  };
}
function wireRange(t: VisitExploreQuery["time"]) {
  return {
    from: new Date(t.range.startMs).toISOString(),
    to: new Date(t.range.endExclusiveMs).toISOString(),
    timeZone: t.reportingTimeZone,
  };
}

async function guardRange(
  env: Env,
  siteId: string,
  input: VisitExploreQuery,
  readsEventFacts: boolean,
  guard: () => void,
) {
  const range = input.time.readRange ?? input.time.range;
  const width = range.endExclusiveMs - range.startMs,
    reportWidth = input.time.range.endExclusiveMs - input.time.range.startMs;
  if (
    (input.time.fullHistory && !input.time.readRange) ||
    width <= 0 ||
    width > MAX_RANGE ||
    reportWidth <= 0 ||
    reportWidth > MAX_RANGE
  )
    expensive();
  const args = [siteId, range.startMs, range.endExclusiveMs, MAX_VISITS + 1];
  const [visits] = await queryD1All<{ n: number }>(
    env,
    `
    SELECT count(*) AS n FROM (SELECT 1 FROM visits
    WHERE site_pk=${SITE_PK_FROM_SITE_ID_SQL} AND started_at>=? AND started_at<? LIMIT ?)
  `,
    args,
  );
  guard();
  if (!visits || visits.n > MAX_VISITS) expensive();
  if (readsEventFacts) {
    const [events] = await queryD1All<{
      n: number;
      nodes: number;
      bytes: number;
    }>(
      env,
      `
      SELECT count(*) AS n,coalesce(sum(node_count),0) AS nodes,coalesce(sum(payload_bytes),0) AS bytes
      FROM (SELECT node_count,payload_bytes FROM events
      WHERE site_pk=${SITE_PK_FROM_SITE_ID_SQL} AND occurred_at>=? AND occurred_at<? LIMIT ?)
    `,
      args,
    );
    guard();
    if (
      !events ||
      events.n > MAX_VISITS ||
      events.nodes > MAX_PAYLOAD_NODES ||
      events.bytes > MAX_PAYLOAD_BYTES
    )
      expensive();
  }
}
function numeric(v: unknown, integer = false): number | null {
  if (v == null) return null;
  if (
    typeof v !== "number" ||
    !Number.isFinite(v) ||
    Math.abs(v) > Number.MAX_SAFE_INTEGER ||
    (integer && !Number.isSafeInteger(v))
  )
    invalid("measures", "unsafe_measure_value");
  return Object.is(v, -0) ? 0 : v;
}
async function readRows(
  env: Env,
  siteId: string,
  input: VisitExploreQuery,
  guard: () => void,
): Promise<ExploreRow[]> {
  const filters = input.filters ?? EMPTY_FILTER_DOCUMENT;
  const w = windowFor(input.time);
  const width = w.endExclusiveMs - w.startMs;
  if (
    (input.interval === "minute" && width > MAX_GROUPS * 60_000) ||
    (input.interval === "hour" && width > MAX_GROUPS * 3_600_000)
  )
    expensive();
  const buckets = input.interval
    ? buildTimeBuckets(w, input.interval)
    : undefined;
  if (buckets && (!buckets.length || buckets.length > MAX_GROUPS)) expensive();
  const dataset = scopedDatasetFor(siteId, w, filters, undefined, {
    inlineVisitEvidence: true,
    visitReportOnly: true,
  });
  if (!dataset && filters.root)
    invalid("filters", "scoped_dataset_metadata_required");
  await guardRange(
    env,
    siteId,
    input,
    dataset?.visitReadsEventFacts ?? Boolean(filters.root),
    guard,
  );

  const dims = input.dimensions ?? [];
  const dimSql = dims.map(({ field }, i) => {
    const ident = COLUMNS[field.field];
    const value =
      field.field === "visitedAt" && buckets
        ? timeBucketCase(buckets, `q.${ident}`, { compactUniform: true }).sql
        : `q.${ident}`;
    return { sql: `${value} AS d${i}`, alias: `d${i}` };
  });
  const wantBounces = input.measures.some(
    (m) =>
      m.operation === "metric" &&
      (m.metric === "bounces" || m.metric === "bounceRate"),
  );
  const bounceCte = wantBounces
    ? `, bounce_sessions AS MATERIALIZED (
    SELECT q.session_id FROM qualified q
    WHERE trim(coalesce(q.session_id,''))<>''
    GROUP BY q.session_id HAVING ${reportSingleVisitSessionSql("q.session_id")}
  )`
    : "";
  const bounceSQL = wantBounces
    ? "count(DISTINCT CASE WHEN bs.session_id IS NOT NULL THEN f.session_id END)"
    : "0";
  const validDuration =
    "CASE WHEN typeof(q.duration_ms) IN ('integer','real') AND q.duration_ms>=0 THEN q.duration_ms END";
  const measures = input.measures.flatMap((m, i) => {
    if (m.operation === "metric") return [];
    if (m.operation === "count_distinct")
      return [`COUNT(DISTINCT f.${COLUMNS[m.field.field]}) AS m${i}`];
    const expr =
      m.operation === "sum"
        ? "CASE WHEN COUNT(explore_duration)>0 THEN TOTAL(explore_duration) END"
        : `${AGGREGATE_OPERATORS[m.operation]}(explore_duration)`;
    return [`${expr} AS m${i}`];
  });
  const dimLimits = dimSql
    .filter((_, i) => dims[i]?.field.field !== "visitedAt")
    .map((d) => `MAX(length(CAST(${d.alias} AS BLOB))) AS bytes_${d.alias}`);
  const bindings = dataset
    ? dataset.bindings.map((b) => b.value)
    : visitSourceBindings(siteId, w);
  const brush = input.factBrush;
  const ctes = `WITH ${dataset?.ctes ?? buildVisitSourceCte()},
qualified AS MATERIALIZED (
 SELECT q.*, ${validDuration} AS explore_duration${dimSql.length ? ", " + dimSql.map((d) => d.sql).join(", ") : ""}
 FROM ${dataset?.visitRelation ?? "visit_source"} q
 ${brush ? "WHERE q.started_at >= ? AND q.started_at < ?" : ""} LIMIT ${MAX_VISITS + 1}
)${bounceCte}`;
  const aggregateFields = [
    ...dimSql.map((d) => d.alias),
    ...dimLimits,
    ...measures,
    "count(*) AS views",
    "count(DISTINCT CASE WHEN trim(coalesce(f.session_id,''))<>'' THEN f.session_id END) AS sessions",
    "count(DISTINCT CASE WHEN trim(coalesce(f.visitor_id,''))<>'' THEN f.visitor_id END) AS visitors",
    bounceSQL + " AS bounces",
    "TOTAL(explore_duration) AS totalDurationMs",
    "count(explore_duration) AS durationViews",
    "(SELECT count(*) FROM qualified) AS candidate_count",
  ];
  const names = dimSql.map((d) => d.alias);
  const aggregateSql = `SELECT ${aggregateFields.join(",")} FROM qualified f ${wantBounces ? "LEFT JOIN bounce_sessions bs ON bs.session_id=f.session_id" : ""}
    ${names.length ? "GROUP BY " + names.join(", ") : ""} LIMIT ${MAX_GROUPS + 1}`;
  const allBindings = [
    ...bindings,
    ...(brush ? [brush.fromMs, brush.toMs] : []),
    ...(wantBounces ? visitSourceBindings(siteId, w) : []),
  ];
  const decode = (
    raw: unknown,
    i: number,
  ): ExploreRow["dimensions"][string] => {
    if (raw == null) return { kind: "null" };
    if (
      dims[i]?.field.field === "visitedAt" &&
      buckets &&
      typeof raw === "number"
    )
      return { kind: "value", value: timeBucketTimestamp(buckets, raw) };
    if (typeof raw === "string") return { kind: "value", value: raw };
    return invalid("dimensions", "invalid_dimension_value");
  };
  const statistics = input.statistics ?? [];
  const sqlValue = numericStatisticSql("explore_duration");
  const result = statistics.length
    ? await readExploreStatistics(
        env,
        {
          ctes,
          aggregateSql,
          aggregateColumns: aggregateFields.map(
            (field) => / AS (\w+)$/i.exec(field)?.[1] ?? field,
          ),
          dimensions: names,
          groupBy: names,
          from: "qualified",
          chronological: "started_at,visit_id",
          values: statistics.map((stat): [string, string?] =>
            stat.operation === "weighted_avg" ||
            stat.operation === "histogram_2d"
              ? [sqlValue, sqlValue]
              : [sqlValue],
          ),
          onGroup: (values) => JSON.stringify(values.map(decode)),
        },
        allBindings,
        statistics,
        guard,
      )
    : undefined;
  const data =
    result?.aggregates ??
    (await queryD1All<Record<string, unknown>>(
      env,
      `${ctes} ${aggregateSql}`,
      allBindings,
    ));
  guard();
  if (
    data.length > MAX_GROUPS ||
    data.some(
      (r) =>
        Number(r.candidate_count) > MAX_VISITS ||
        dimSql.some((d) => Number(r["bytes_" + d.alias]) > MAX_VALUE_BYTES),
    )
  )
    expensive();
  return data.map((r) => {
    const dimensions: Record<string, ExploreRow["dimensions"][string]> =
      Object.create(null);
    dims.forEach((d, index) => {
      dimensions[d.id] = decode(r["d" + index], index);
    });
    const count = (name: string) => numeric(r[name], true) ?? 0;
    const metrics = {
      views: count("views"),
      sessions: count("sessions"),
      visitors: count("visitors"),
      bounces: count("bounces"),
      totalDurationMs: count("totalDurationMs"),
      durationViews: count("durationViews"),
      events: 0,
    };
    const output: Record<string, number | null> = Object.create(null);
    input.measures.forEach((m, i) => {
      output[m.id] =
        m.operation === "metric"
          ? numeric(comparisonMetricRegistry[m.metric].project(metrics))
          : numeric(r["m" + i], m.operation === "count_distinct");
    });
    return attachExploreStatistics(
      {
        key: JSON.stringify(dims.map((d) => dimensions[d.id])),
        dimensions,
        measures: output,
      },
      result?.byKey,
    );
  });
}
async function referenceInput(
  env: Env,
  siteId: string,
  input: VisitExploreQuery,
  time: VisitExploreQuery["time"],
): Promise<VisitExploreQuery> {
  const side = prepareScopedQuery("explore", {
    ...input,
    time,
    factBrush: undefined,
    comparison: undefined,
    page: undefined,
  });
  if (
    !side.filters?.root ||
    !filterDocumentUsesAdvancedExpressions(side.filters)
  )
    return side;
  const meta = scopedFilterMetadata(side.filters);
  if (!meta) invalid("filters", "scoped_dataset_metadata_required");
  const [site] = await queryD1All<{ createdAtSeconds: number }>(
    env,
    "SELECT created_at AS createdAtSeconds FROM sites WHERE id = ?",
    [siteId],
  );
  const coverage = new Map<string, number>();
  if (site && Number.isSafeInteger(site.createdAtSeconds))
    coverage.set(siteId, site.createdAtSeconds * 1000);
  const resolved = resolveFilterSqlCoverageTime(meta.time, [siteId], coverage);
  return {
    ...side,
    time: resolved,
    filters: attachScopedFilterMetadata(side.filters, {
      ...meta,
      time: resolved,
    }),
  };
}

export async function queryVisitExploreFromD1(
  env: Env,
  siteId: string,
  input: VisitExploreQuery,
  execution: EventExploreExecution,
): Promise<TypedQueryProviderResult<ExploreResult>> {
  const guard = () => guardEventExploreExecution(execution);
  guard();
  if (
    input.context.subject.kind !== "site" ||
    input.context.subject.siteId !== siteId ||
    !input.context.policy.allowedOperations.has("explore")
  )
    throw new AnalyticsProviderDomainError({
      kind: "capability-denied",
      capability: "explore",
    });
  const normalized = ExploreVisitParamsSchema.safeParse({
    source: input.source,
    grain: input.grain,
    dimensions: input.dimensions,
    measures: input.measures,
    statistics: input.statistics,
    interval: input.interval,
    sort: input.sort,
    page: input.page,
    ...(input.comparison
      ? {
          comparison: {
            referenceTimeRange: wireRange(input.comparison.referenceTime),
          },
        }
      : {}),
  });
  if (!normalized.success)
    throw new AnalyticsProviderDomainError({
      kind: "invalid-input",
      issues: normalized.error.issues.map((i) => ({
        path: i.path.join("."),
        code: "invalid_visit_query",
      })),
    });
  const denied = visitExploreProjectionDenied(input.context, input);
  if (denied)
    throw new AnalyticsProviderDomainError({
      kind: "capability-denied",
      capability: denied,
    });
  const limit = input.page?.limit ?? 50;
  if (input.page?.cursor && !input.authorizationFingerprint)
    throw new InvalidCursorError("visit-explore");
  const binding = await paginationBinding([
    "visit-explore-v1",
    siteId,
    input.context.subject,
    input.authorizationFingerprint,
    input.context.policy.audience,
    input.context.policy.revision,
    [...input.context.policy.allowedOperations].sort(),
    [...input.context.policy.allowedDetails].sort(),
    [...input.context.policy.allowedFilters].sort(),
    input.time.range,
    input.time.reportingTimeZone,
    input.time.capturedAtMs,
    input.time.readRange,
    input.time.filterRange,
    input.time.fullHistory,
    input.scopePreference,
    input.scopePlan?.scope,
    filterFingerprint(
      input.filters ?? EMPTY_FILTER_DOCUMENT,
      analyticsFilterRegistry,
    ),
    input.grain,
    input.dimensions,
    input.measures,
    ...(input.statistics?.length ? [input.statistics] : []),
    input.interval,
    input.sort,
    input.comparison,
    ...(input.factBrush ? [input.factBrush] : []),
  ]);
  const cursor = await decodePageCursor(
    env,
    binding,
    input.page?.cursor,
    "visit-explore",
    (v) =>
      typeof v === "object" &&
      v !== null &&
      "key" in v &&
      typeof v.key === "string" &&
      Object.keys(v).length === 1
        ? { key: v.key }
        : null,
  );
  guard();
  const columns = visitExploreColumns(input);
  const rows = orderExploreRows(
    await readRows(env, siteId, input, guard),
    columns,
    input.sort,
  );
  const start = cursor ? rows.findIndex((r) => r.key === cursor.key) + 1 : 0;
  if (cursor && !start) throw new InvalidCursorError("visit-explore");
  const page = rows.slice(start, start + limit);
  const hasMore = start + page.length < rows.length;
  if (hasMore && input.comparison) expensive();
  if (hasMore && !input.authorizationFingerprint)
    invalid("page", "authorization_fingerprint_required");
  let comparison: ExploreResult["comparison"];
  if (input.comparison) {
    const ref = await referenceInput(
      env,
      siteId,
      input,
      input.comparison.referenceTime,
    );
    guard();
    const refRows = orderExploreRows(
      await readRows(
        env,
        siteId,
        {
          ...ref,
          statistics: pinExploreStatisticEdges(ref.statistics, rows),
        },
        guard,
      ),
      columns,
      input.sort,
    );
    if (refRows.length > limit) expensive();
    comparison = {
      referenceTime: input.comparison.referenceTime,
      rows: refRows,
    };
  }
  const nextCursor =
    hasMore && page.length
      ? await encodePageCursor(env, binding, { key: page.at(-1)!.key })
      : null;
  guard();
  return {
    source: "raw",
    value: {
      source: "visit",
      columns,
      rows: page,
      pagination: { limit, returned: page.length, hasMore, nextCursor },
      ...(comparison ? { comparison } : {}),
    },
  };
}
