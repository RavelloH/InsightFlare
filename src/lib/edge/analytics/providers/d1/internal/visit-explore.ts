import {
  AGGREGATE_OPERATORS,
  calculateArithmetic,
  RAW_VISIT_SITE_METRIC_RECIPES,
  type RawVisitPartitionMetric,
} from "@/lib/analytics/calculation";
import {
  RawObservedVisitHours,
  RawVisitSiteMetricPartitions,
} from "@/lib/analytics/dataset";
import { pinExploreStatisticEdges } from "@/lib/analytics/explore-statistic-values";
import { D1_MAX_SQL_UTF8_BYTES } from "@/lib/db";
import { AnalyticsProviderDomainError } from "@/lib/edge/analytics/application/errors";
import {
  EVENT_EXPLORE_DEADLINE_MS,
  type EventExploreExecution,
  guardEventExploreExecution,
  visitExploreProjectionDenied,
} from "@/lib/edge/analytics/application/event-explore-policy";
import type { TypedQueryProviderResult } from "@/lib/edge/analytics/application/provider-registry";
import {
  analyticsFilterRegistry,
  attachScopedFilterMetadata,
  buildCalendarBucketPlan,
  createCalendarUtcOffsetReader,
  EMPTY_FILTER_DOCUMENT,
  filterFingerprint,
  prepareScopedQuery,
  scopedFilterMetadata,
} from "@/lib/edge/analytics/contract";
import { comparisonMetricRegistry } from "@/lib/edge/analytics/contract/comparison-metrics";
import {
  entityExploreColumns,
  orderExploreRows,
  presentScopedSiteRank,
  visitExploreColumns,
} from "@/lib/edge/analytics/contract/event-explore-presentation";
import {
  canRankScopedSites,
  type EntityExploreQuery,
  type ExploreResult,
  type ExploreRow,
  ExploreVisitParamsSchema,
  isEntityExplore,
  type SCOPED_VISIT_DISTINCT_METRICS,
  scopedVisitDistinctSemanticType,
  type VisitExploreQuery,
} from "@/lib/edge/analytics/contract/operations/explore";
import type {
  ComparisonMetricKey,
  ComparisonRawMetrics,
  TeamId,
} from "@/lib/edge/analytics/contract/types";
import {
  matchesPrivateScopedExploreSubject,
  matchesScopedApiExploreSubject,
  type SemanticSubjectDomain,
} from "@/lib/edge/analytics/engine/semantic/subject";
import {
  SITE_PK_FROM_SITE_ID_SQL,
  sitePksFromSiteIdsSql,
} from "@/lib/edge/sites/identity-sql";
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
  buildVisitSourceCteForSites,
  completeScopedHourlyGrid,
  observedVisitWindowCte,
  queryD1All,
  type QueryWindow,
  type TimeBucket,
  timeBucketCase,
  timeBucketTimestamp,
  visitSourceBindings,
  visitSourceBindingsForSites,
} from "./core";
import {
  attachExploreStatistics,
  numericStatisticSql,
  readExploreStatistics,
} from "./explore-statistics";
import { resolveFilterSqlCoverageTime } from "./filter-sql-history";
import { reportSingleVisitSessionSql } from "./report-bounces";
import { scopedDatasetFor } from "./scoped-dataset";
import {
  createTeamExploreFactStatementBudget,
  privateCanvasFactBudget,
  type PrivateCanvasFactExecution,
  scopedDatasetsForSites,
  siteIdChunks,
  type TeamExploreFactStatementBudget,
} from "./team";

export const MAX_VISITS = 20_000,
  MAX_GROUPS = 1_000,
  MAX_VALUE_BYTES = 512;
const MAX_RANGE = 90 * 86_400_000;
export const MAX_PAYLOAD_BYTES = 8 * 1024 * 1024,
  MAX_PAYLOAD_NODES = 200_000;
export const VALID_VISIT_DURATION =
  "CASE WHEN typeof(q.duration_ms) IN ('integer','real') AND q.duration_ms>=0 THEN q.duration_ms END";

const COLUMNS = {
  site: "site_id",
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

export function invalid(path: string, code: string): never {
  throw new AnalyticsProviderDomainError({
    kind: "invalid-input",
    issues: [{ path, code }],
  });
}
export function expensive(): never {
  throw new AnalyticsProviderDomainError({
    kind: "query-cost-exceeded",
    cost: 10_000,
  });
}
export function windowFor(t: VisitExploreQuery["time"]) {
  return {
    startMs: t.range.startMs,
    endExclusiveMs: t.range.endExclusiveMs,
    nowMs: t.capturedAtMs,
    timeZone: t.reportingTimeZone,
  };
}
export function wireRange(t: VisitExploreQuery["time"]) {
  return {
    from: new Date(t.range.startMs).toISOString(),
    to: new Date(t.range.endExclusiveMs).toISOString(),
    timeZone: t.reportingTimeZone,
  };
}

export function boundedReadRange(input: Pick<VisitExploreQuery, "time">) {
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
  return range;
}
async function guardRange(
  env: Env,
  siteId: string,
  input: VisitExploreQuery,
  readsEventFacts: boolean,
  guard: () => void,
) {
  const range = boundedReadRange(input);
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
export function numeric(v: unknown, integer = false): number | null {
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
interface VisitGroupPlanOptions {
  readonly canonicalSiteKey?: boolean;
  readonly currentRawTeam?: TeamId;
  readonly proveObservedLowerBound?: true;
  readonly timeBuckets?: TimeBucket[];
}

function visitGroupPlan(
  input: VisitExploreQuery,
  w: QueryWindow,
  options?: VisitGroupPlanOptions,
) {
  const width = w.endExclusiveMs - w.startMs;
  if (
    (input.interval === "minute" && width > MAX_GROUPS * 60_000) ||
    (input.interval === "hour" && width > MAX_GROUPS * 3_600_000)
  )
    expensive();
  const buckets = input.interval
    ? (options?.timeBuckets ?? buildTimeBuckets(w, input.interval))
    : undefined;
  if (buckets && (!buckets.length || buckets.length > MAX_GROUPS)) expensive();
  const dims = input.dimensions ?? [];
  const dimSql = dims.map(({ field }, i) => {
    const ident = COLUMNS[field.field];
    const value =
      field.field === "visitedAt" && buckets
        ? timeBucketCase(buckets, `q.${ident}`, { compactUniform: true }).sql
        : field.field === "site" && options?.canonicalSiteKey
          ? // The legacy denormalized Visit.site_id is not the site authority.
            "(SELECT si.site_id FROM site_identities si WHERE si.site_pk = q.site_pk)"
          : `q.${ident}`;
    return { sql: `${value} AS d${i}`, alias: `d${i}` };
  });
  const dimLimits = dimSql
    .filter((_, i) => dims[i]?.field.field !== "visitedAt")
    .map((d) => `MAX(length(CAST(${d.alias} AS BLOB))) AS bytes_${d.alias}`);
  const decode = (
    raw: unknown,
    i: number,
  ): ExploreRow["dimensions"][string] => {
    if (raw == null) return { kind: "null" };
    if (
      dims[i]?.field.field === "visitedAt" &&
      buckets &&
      typeof raw === "number"
    ) {
      if (options?.timeBuckets && !buckets[raw])
        invalid("dimensions", "invalid_time_bucket");
      return { kind: "value", value: timeBucketTimestamp(buckets, raw) };
    }
    if (typeof raw === "string") return { kind: "value", value: raw };
    return invalid("dimensions", "invalid_dimension_value");
  };
  return { dims, dimSql, dimLimits, decode };
}

async function readRows(
  env: Env,
  siteId: string,
  input: VisitExploreQuery,
  guard: () => void,
): Promise<ExploreRow[]> {
  const filters = input.filters ?? EMPTY_FILTER_DOCUMENT;
  const w = windowFor(input.time);
  const { dims, dimSql, dimLimits, decode } = visitGroupPlan(input, w);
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
  const measures = input.measures.flatMap((m, i) => {
    if (m.operation === "metric") return [];
    if (m.operation === "count_present")
      return "count(explore_duration) AS m" + i;
    if (m.operation === "count_distinct")
      return [`COUNT(DISTINCT f.${COLUMNS[m.field.field]}) AS m${i}`];
    const expr =
      m.operation === "sum"
        ? "CASE WHEN COUNT(explore_duration)>0 THEN TOTAL(explore_duration) END"
        : `${AGGREGATE_OPERATORS[m.operation]}(explore_duration)`;
    return [`${expr} AS m${i}`];
  });
  const bindings = dataset
    ? dataset.bindings.map((b) => b.value)
    : visitSourceBindings(siteId, w);
  const brush = input.factBrush;
  const ctes = `WITH ${dataset?.ctes ?? buildVisitSourceCte()},
qualified AS MATERIALIZED (
 SELECT q.*, ${VALID_VISIT_DURATION} AS explore_duration${dimSql.length ? ", " + dimSql.map((d) => d.sql).join(", ") : ""}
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
          : numeric(
              r["m" + i],
              m.operation === "count_distinct" ||
                m.operation === "count_present",
            );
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

const TEAM_VISIT_ATOM_SQL = {
  views: "count(*)",
  sessions:
    "count(DISTINCT CASE WHEN trim(coalesce(f.session_id,''))<>'' THEN json_array(f.site_pk,f.session_id) END)",
  bounces:
    "count(DISTINCT CASE WHEN bs.session_id IS NOT NULL THEN json_array(f.site_pk,f.session_id) END)",
  visitors:
    "count(DISTINCT CASE WHEN trim(coalesce(f.visitor_id,''))<>'' THEN json_array(f.site_pk,f.visitor_id) END)",
  totalDurationMs: "TOTAL(f.explore_duration)",
  durationViews: "count(f.explore_duration)",
} as const satisfies Record<
  keyof typeof SCOPED_VISIT_DISTINCT_METRICS,
  string
> &
  Record<string, string>;

type TeamVisitAtom = keyof typeof TEAM_VISIT_ATOM_SQL;
type TeamVisitAtoms = {
  -readonly [K in keyof Pick<ComparisonRawMetrics, TeamVisitAtom>]: number;
};

const teamVisitAtomNames = Object.keys(TEAM_VISIT_ATOM_SQL) as TeamVisitAtom[];
const supportedTeamVisitMetrics: ReadonlySet<ComparisonMetricKey> = new Set([
  ...teamVisitAtomNames,
  "bounceRate",
  "avgDurationMs",
  "viewsPerSession",
]);

function teamVisitAtomsFor(input: VisitExploreQuery): TeamVisitAtom[] {
  const raw = new Set<TeamVisitAtom>();
  function addMetric(key: ComparisonMetricKey) {
    if (Object.hasOwn(TEAM_VISIT_ATOM_SQL, key)) {
      raw.add(key as TeamVisitAtom);
      return;
    }
    const { dependencies } = comparisonMetricRegistry[key];
    if (!dependencies.length)
      invalid("measures", "unsupported_cross_site_visit_measure");
    for (const dependency of dependencies) addMetric(dependency);
  }
  for (const measure of input.measures) {
    if (measure.operation === "metric") addMetric(measure.metric);
    else if (measure.operation === "avg") {
      raw.add("totalDurationMs");
      raw.add("durationViews");
    }
  }
  return teamVisitAtomNames.filter((key) => raw.has(key));
}

/** Resolve only the set captured by the server-side query context. Never
 * accept a second site list from a transport or apply per-site fallbacks. */
export async function queryAuthorizedVisitExploreFromD1(
  env: Env,
  input: VisitExploreQuery,
  execution: EventExploreExecution,
  pairedSide?: PrivateVisitComparisonSide,
  scopedRequest?: PrivateCanvasFactExecution,
): Promise<TypedQueryProviderResult<ExploreResult>> {
  const guard = () => guardEventExploreExecution(execution);
  guard();
  const subject = input.context.subject;
  if (
    subject.kind !== "team" ||
    !input.context.policy.allowedOperations.has("explore")
  )
    throw new AnalyticsProviderDomainError({
      kind: "capability-denied",
      capability: "explore",
    });

  const siteIds = [...new Set(subject.authorizedSiteIds)].sort();
  const checked = {
    ...input,
    context: {
      ...input.context,
      subject: { ...subject, authorizedSiteIds: siteIds },
    },
  };
  validateVisitExplore(checked);
  if (scopedRequest && checked.time.capturedAtMs !== scopedRequest.capturedAtMs)
    invalid("timeRange", "unsupported_private_visit_alignment");
  const authority = checked.authorizationFingerprint;
  if (pairedSide && (!authority || !isPrivatePairedVisitScalar(checked)))
    invalid("comparison", "unsupported_private_visit_comparison");
  const unsupported = checked.measures.findIndex(
    (m) => m.operation === "metric" && !supportedTeamVisitMetrics.has(m.metric),
  );
  if (unsupported >= 0)
    invalid(`measures.${unsupported}`, "unsupported_cross_site_visit_measure");

  return presentVisitExplore(
    env,
    ["visit-explore-team-v1", subject.teamId],
    siteIds,
    checked,
    guard,
    {
      prepare: (current, reference) => {
        if (pairedSide && authority)
          return pairedSide({
            teamId: subject.teamId,
            siteIds,
            authority,
            prepare: (budget) => {
              guard();
              const plan = planTeamVisitAggregates(siteIds, current, budget);
              return (side) => readTeamVisitAggregates(env, side, plan, guard);
            },
          });
        const prepare = (
          budget: TeamExploreFactStatementBudget,
        ): VisitExploreReader => {
          const currentPlan = planTeamVisitAggregates(siteIds, current, budget);
          const referencePlan = reference
            ? planTeamVisitAggregates(siteIds, reference, budget)
            : undefined;
          return (side) =>
            readTeamVisitAggregates(
              env,
              side,
              side.time === reference?.time ? referencePlan : currentPlan,
              guard,
            );
        };
        return scopedRequest
          ? privateCanvasFactBudget(scopedRequest).planAtomically(prepare)
          : prepare(createTeamExploreFactStatementBudget());
      },
    },
  );
}

function validateRawVisitScalar(input: VisitExploreQuery) {
  const [measure] = input.measures;
  if (
    input.grain !== "visit" ||
    input.measures.length !== 1 ||
    measure?.operation !== "metric" ||
    (measure.metric !== "views" &&
      !scopedVisitDistinctSemanticType(measure.metric)) ||
    input.dimensions?.length ||
    input.statistics?.length ||
    input.filters?.root ||
    input.interval ||
    input.sort ||
    input.page ||
    input.comparison ||
    input.factBrush ||
    (input.scopePreference !== undefined && input.scopePreference !== "auto")
  )
    invalid("query", "unsupported_scoped_explore");
  validateVisitExplore(input);
  // Reject unsupported time equally for a populated and an empty grant.
  boundedReadRange(input);
}

/** Admit a raw Visit scalar through the exact provider plan without reading
 * any facts. Distinct metrics count in-window (site, local ID) pairs only. */
export function inspectRawVisitScalar(input: VisitExploreQuery): number {
  validateRawVisitScalar(input);
  const { subject } = input.context;
  if (subject.kind === "site") return 2;
  const plan = planTeamVisitAggregates(
    subject.authorizedSiteIds,
    input,
    createTeamExploreFactStatementBudget(),
  );
  return (plan?.shards.length ?? 0) * 2;
}

type ScopedAlignmentInput = {
  // The private host builds this from the verified grant and canonical query,
  // not from stored graph IDs or request JSON.
  readonly key: string;
  readonly subject: SemanticSubjectDomain;
  readonly query: VisitExploreQuery;
};

type ScopedAlignmentRead = () => Promise<ExploreRow[]>;

const scopedAlignmentReads = new WeakMap<
  PrivateCanvasFactExecution,
  Map<string, ScopedAlignmentRead>
>();

/** This internal proof shares the ordinary 24-statement D1 meter across
 * staged graphs over one execution object. Reserve both sides atomically
 * before dispatch. Even cancelled/failed reads cannot regain that budget. */
export function preparePrivateVisitAlignment(
  env: Env,
  sides: readonly [ScopedAlignmentInput, ScopedAlignmentInput?],
  execution: PrivateCanvasFactExecution,
) {
  const live = sides.filter((side) => side !== undefined);
  const guard = () => guardEventExploreExecution(execution);
  guard();
  const { teamId } = sides[0].subject;
  if (
    !teamId ||
    live.some(
      ({ subject, query }) =>
        subject.teamId !== teamId ||
        !subject.siteIds.length ||
        !matchesPrivateScopedExploreSubject(query.context, subject) ||
        !query.context.policy.allowedOperations.has("explore"),
    )
  )
    throw new AnalyticsProviderDomainError({
      kind: "capability-denied",
      capability: "explore",
    });
  if (
    !canRankScopedSites(
      new Set(live.flatMap(({ subject }) => subject.siteIds)).size,
    )
  )
    expensive();
  const current = sides[0].query.time;
  function physicalQuery(query: VisitExploreQuery): VisitExploreQuery {
    const {
      page,
      scopePlan,
      authorizationFingerprint: _fingerprint,
      ...physical
    } = query;
    if (
      page?.cursor ||
      (scopePlan &&
        (scopePlan.scope !== "event" ||
          scopePlan.mode !== "observation" ||
          scopePlan.membership.kind !== "observation" ||
          scopePlan.membership.expression !== null ||
          scopePlan.requiredSources.size > 0 ||
          scopePlan.requiresRawSource)) ||
      query.time.fullHistory ||
      query.time.readRange ||
      query.time.filterRange ||
      query.time.filterRangeEmpty ||
      query.time.range.startMs !== current.range.startMs ||
      query.time.range.endExclusiveMs !== current.range.endExclusiveMs ||
      query.time.reportingTimeZone !== current.reportingTimeZone ||
      query.time.capturedAtMs !== current.capturedAtMs ||
      query.time.capturedAtMs !== execution.capturedAtMs
    )
      invalid("query", "unsupported_private_visit_alignment");
    validateRawVisitScalar(physical);
    const [measure] = query.measures;
    if (measure?.operation !== "metric" || measure.metric !== "views")
      invalid("query", "unsupported_private_visit_alignment");
    return {
      ...physical,
      filters: EMPTY_FILTER_DOCUMENT,
      measures: [{ ...measure, id: "views" }],
    };
  }
  // Validate both even if their exact physical keys have already settled.
  const physical = live.map((side) => ({
    side,
    query: physicalQuery(side.query),
  }));
  const budget = privateCanvasFactBudget(execution);
  let reads = scopedAlignmentReads.get(execution);
  if (!reads) {
    reads = new Map();
    scopedAlignmentReads.set(execution, reads);
  }
  const admitted = reads;
  const pending = new Map<string, ScopedAlignmentRead>();
  let plannedFactStatements = 0;
  const stagingBudget: TeamExploreFactStatementBudget = {
    get maxShards() {
      return budget.maxShards - plannedFactStatements / 2;
    },
    reserve(statements) {
      // The validated, unfiltered raw Views plan uses exactly two per shard.
      plannedFactStatements += statements;
    },
  };
  function prepare(
    { key, subject }: ScopedAlignmentInput,
    query: VisitExploreQuery,
  ) {
    const existing = admitted.get(key) ?? pending.get(key);
    if (existing) return existing;
    const plan = planTeamVisitAggregates(
      subject.siteIds,
      query,
      stagingBudget,
      {
        currentRawTeam: teamId,
      },
    );
    let outcome: ReturnType<ScopedAlignmentRead> | undefined;
    const read: ScopedAlignmentRead = () => {
      guard();
      // The physical permit belongs to the logical Request, not to an
      // individual card's scheduler subscription or deadline.
      return (outcome ??= (async () => {
        const rows = await readTeamVisitAggregates(env, query, plan, guard);
        const [row] = rows;
        const value = row?.measures.views;
        if (
          rows.length !== 1 ||
          row?.key !== "[]" ||
          Object.keys(row.dimensions).length !== 0 ||
          typeof value !== "number" ||
          !Number.isSafeInteger(value) ||
          value < 0
        )
          throw new AnalyticsProviderDomainError({
            kind: "data-unavailable",
            retryable: false,
          });
        return rows;
      })());
    };
    pending.set(key, read);
    return read;
  }
  const prepared = physical.map(({ side, query }) => prepare(side, query));
  budget.reserve(plannedFactStatements);
  for (const [key, read] of pending) admitted.set(key, read);
  return {
    queriesAdmitted: pending.size,
    plannedFactStatements,
    read(index: 0 | 1, subscriber: EventExploreExecution) {
      const side = sides[index];
      const permit = prepared[index];
      if (!side || !permit)
        invalid("query", "unsupported_private_visit_alignment");
      const check = () => {
        guard();
        guardEventExploreExecution(subscriber);
      };
      check();
      const id = side.query.measures[0]!.id;
      return presentVisitExplore(
        env,
        [
          live.length === 1
            ? "visit-explore-team-v1"
            : "private-visit-alignment-v1",
          teamId,
        ],
        side.subject.siteIds,
        side.query,
        check,
        async () => {
          const rows = await permit();
          check();
          return rows.map((row) => ({
            ...row,
            measures: { [id]: row.measures.views! },
          }));
        },
      );
    },
  };
}

function guardScopedApiVisitGroup(
  snapshot: SemanticSubjectDomain,
  input: VisitExploreQuery,
  execution: EventExploreExecution,
  grouping: "site" | "hour",
) {
  const guard = () => guardEventExploreExecution(execution);
  guard();
  if (
    !matchesScopedApiExploreSubject(input.context, snapshot) ||
    !input.authorizationFingerprint
  )
    throw new AnalyticsProviderDomainError({
      kind: "capability-denied",
      capability: "explore",
    });
  const [measure] = input.measures;
  const [dimension] = input.dimensions ?? [];
  if (
    input.source !== "visit" ||
    input.grain !== "visit" ||
    input.measures.length !== 1 ||
    measure?.operation !== "metric" ||
    measure.metric !== "views" ||
    input.dimensions?.length !== 1 ||
    !dimension ||
    (grouping === "site"
      ? dimension.field.field !== "site" ||
        input.sort?.id !== measure.id ||
        input.sort?.direction !== "desc" ||
        input.interval !== undefined
      : dimension.field.field !== "visitedAt" ||
        input.sort !== undefined ||
        input.interval !== "hour") ||
    input.statistics?.length ||
    input.page ||
    input.comparison ||
    input.factBrush ||
    input.filters?.root ||
    input.scopePlan ||
    input.time.fullHistory ||
    input.time.readRange ||
    input.time.filterRange ||
    input.scopePreference !== "auto"
  )
    invalid("query", "unsupported_scoped_visit_group");
  validateVisitExplore(input);
  return { guard, measureId: measure.id, dimensionId: dimension.id };
}

/** Use the exact set reducer and canonical opaque site dimension. */
export function prepareScopedApiVisitSiteRanking(
  env: Env,
  snapshot: SemanticSubjectDomain,
  input: VisitExploreQuery,
  execution: EventExploreExecution,
) {
  const { guard, measureId, dimensionId } = guardScopedApiVisitGroup(
    snapshot,
    input,
    execution,
    "site",
  );
  if (!canRankScopedSites(snapshot.siteIds.length)) expensive();
  const plan = planTeamVisitAggregates(
    snapshot.siteIds,
    input,
    createTeamExploreFactStatementBudget(),
    { canonicalSiteKey: true },
  );
  guard();
  return {
    plannedFactStatements: (plan?.shards.length ?? 0) * 2,
    execute: async () => {
      guard();
      const result = await readTeamVisitAggregates(env, input, plan, guard);
      guard();
      const rows = presentScopedSiteRank(
        result,
        snapshot.siteIds,
        dimensionId,
        measureId,
      );
      if (!rows)
        throw new AnalyticsProviderDomainError({
          kind: "data-unavailable",
          retryable: false,
        });
      return rows.map(({ siteId, value }) => ({ siteId, views: value }));
    },
  };
}

function completeVisitHourlyGrid(input: VisitExploreQuery): TimeBucket[] {
  boundedReadRange(input);
  return completeScopedHourlyGrid(input.time);
}

/** Plan the complete calendar once, then reuse its exact UTC boundaries
 * in the canonical Visit set reducer. No filling gaps or paging the series. */
export function prepareScopedApiVisitHourly(
  env: Env,
  snapshot: SemanticSubjectDomain,
  input: VisitExploreQuery,
  execution: EventExploreExecution,
) {
  const { guard, measureId, dimensionId } = guardScopedApiVisitGroup(
    snapshot,
    input,
    execution,
    "hour",
  );
  const timeBuckets = completeVisitHourlyGrid(input);
  const plan = planTeamVisitAggregates(
    snapshot.siteIds,
    input,
    createTeamExploreFactStatementBudget(),
    { timeBuckets },
  );
  guard();
  const byStart = new Map<number, TimeBucket>(
    timeBuckets.map((bucket) => [bucket.startMs, bucket]),
  );
  return {
    possibleBuckets: timeBuckets.length,
    plannedFactStatements: (plan?.shards.length ?? 0) * 2,
    execute: async () => {
      guard();
      if (!plan) return null;
      const result = await readTeamVisitAggregates(env, input, plan, guard);
      guard();
      return decodeVisitHourlyRows(
        result,
        byStart,
        measureId,
        dimensionId,
        input.time.reportingTimeZone,
      ).map(({ startMs, endExclusiveMs, utcOffsetSeconds, views }) => ({
        bucketStart: new Date(startMs).toISOString(),
        bucketEndExclusive: new Date(endExclusiveMs).toISOString(),
        utcOffsetSeconds,
        views,
      }));
    },
  };
}

function decodeVisitHourlyRows(
  result: readonly ExploreRow[],
  byStart: ReadonlyMap<number, TimeBucket>,
  measureId: string,
  dimensionId: string,
  timeZone: VisitExploreQuery["time"]["reportingTimeZone"],
) {
  const offsetAt = createCalendarUtcOffsetReader(timeZone);
  const seen = new Set<number>();
  return result
    .map((row) => {
      const key = row.dimensions[dimensionId];
      const views = row.measures[measureId];
      const bucket =
        key?.kind === "value" && typeof key.value === "number"
          ? byStart.get(key.value)
          : undefined;
      if (
        !bucket ||
        seen.has(bucket.startMs) ||
        typeof views !== "number" ||
        !Number.isSafeInteger(views) ||
        views < 1
      )
        return unavailableObservedVisitWindow();
      seen.add(bucket.startMs);
      return {
        startMs: bucket.startMs,
        endExclusiveMs: bucket.endExclusiveMs,
        utcOffsetSeconds: offsetAt(bucket.startMs),
        views,
      };
    })
    .sort((a, b) => a.startMs - b.startMs);
}

function unavailableObservedVisitWindow(): never {
  throw new AnalyticsProviderDomainError({
    kind: "data-unavailable",
    retryable: false,
  });
}

/** Whole-window D1 stored observations only at this read, not proof of site
 * activity, ingestion delivery/timeliness, or pre-reset historical coverage. */
export async function readRawObservedVisitHoursFromD1(
  env: Env,
  snapshot: SemanticSubjectDomain,
  request: Pick<
    VisitExploreQuery,
    "context" | "time" | "authorizationFingerprint"
  >,
  datasetId: string,
  execution: EventExploreExecution = {},
  sharedExecution?: PrivateCanvasFactExecution,
): Promise<RawObservedVisitHours> {
  const now = execution.now ?? Date.now;
  const bounded = {
    ...execution,
    now,
    deadlineMs: Math.min(
      execution.deadlineMs ?? Infinity,
      now() + EVENT_EXPLORE_DEADLINE_MS,
    ),
  };
  const guard = () => guardEventExploreExecution(bounded);
  guard();
  if (
    sharedExecution &&
    sharedExecution.capturedAtMs !== request.time.capturedAtMs
  )
    invalid("timeRange", "observation_capture_mismatch");
  const { context, time, authorizationFingerprint } = request;
  const { teamId } = snapshot;
  if (
    !teamId ||
    !matchesPrivateScopedExploreSubject(context, snapshot) ||
    !context.policy.allowedOperations.has("explore") ||
    !authorizationFingerprint
  )
    denyChangedVisitPartitionScope();
  if (
    Object.keys(request).some(
      (key) => !["context", "time", "authorizationFingerprint"].includes(key),
    ) ||
    time.fullHistory ||
    time.readRange ||
    time.filterRange ||
    time.filterRangeEmpty ||
    time.paginationBinding ||
    !Number.isSafeInteger(time.range.startMs) ||
    !Number.isSafeInteger(time.range.endExclusiveMs) ||
    !Number.isSafeInteger(time.capturedAtMs) ||
    time.range.startMs < 1000 ||
    time.range.endExclusiveMs > time.capturedAtMs ||
    time.capturedAtMs > now() ||
    time.range.endExclusiveMs - time.range.startMs >
      (context.policy.limits.maxRangeMs ?? Infinity)
  )
    invalid("timeRange", "unsupported_covered_observation_window");
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(datasetId))
    invalid("query", "unsupported_observation_dataset_id");
  const siteIds = [...snapshot.siteIds];
  if (siteIds.length === 0) unavailableObservedVisitWindow();
  if (siteIds.length > 50) expensive();
  const current = {
    range: {
      startMs: time.range.startMs,
      endExclusiveMs: time.range.endExclusiveMs,
    },
    capturedAtMs: time.capturedAtMs,
    reportingTimeZone: time.reportingTimeZone,
  };
  const input = {
    context,
    time: current,
    authorizationFingerprint,
    source: "visit",
    grain: "visit",
    interval: "hour",
    scopePreference: "auto",
    dimensions: [
      { id: "bucketStart", field: { kind: "visit", field: "visitedAt" } },
    ],
    measures: [{ id: "views", operation: "metric", metric: "views" }],
  } satisfies VisitExploreQuery;
  validateVisitExplore(input);
  const timeBuckets = completeVisitHourlyGrid(input);
  const prepare = (budget: TeamExploreFactStatementBudget) => {
    const planned = planTeamVisitAggregates(siteIds, input, budget, {
      timeBuckets,
      currentRawTeam: teamId,
      proveObservedLowerBound: true,
    });
    if (!planned || planned.shards.length !== 1) expensive();
    return planned;
  };
  const plan = sharedExecution
    ? privateCanvasFactBudget(sharedExecution).planAtomically(prepare)
    : prepare(createTeamExploreFactStatementBudget());
  const [grant] = await queryD1All<{ authorized: number; covered: number }>(
    env,
    `WITH ${observedVisitWindowCte(siteIds.length)} SELECT authorized,covered FROM observed_visit_window`,
    [...siteIds, teamId, Math.floor(current.range.startMs / 1000)],
  );
  guard();
  if (grant?.authorized !== siteIds.length) denyChangedVisitPartitionScope();
  if (grant?.covered !== siteIds.length) unavailableObservedVisitWindow();
  const rows = await readTeamVisitAggregates(env, input, plan, guard);
  guard();
  const byStart = new Map<number, TimeBucket>(
    timeBuckets.map((b) => [b.startMs, b]),
  );
  const observed = decodeVisitHourlyRows(
    rows,
    byStart,
    "views",
    "bucketStart",
    current.reportingTimeZone,
  );
  const offsetAt = createCalendarUtcOffsetReader(current.reportingTimeZone);
  // An unavailable target calendar must not change the original hourly result.
  function completeLocalDays() {
    try {
      const { buckets, truncated } = buildCalendarBucketPlan({
        range: current.range,
        reportingTimeZone: current.reportingTimeZone,
        granularity: "day",
        maxBuckets: timeBuckets.length,
      });
      if (
        truncated ||
        buckets[0]?.startMs !== current.range.startMs ||
        buckets.at(-1)?.endExclusiveMs !== current.range.endExclusiveMs
      )
        return undefined;
      return buckets.map(({ startMs, endExclusiveMs }) => ({
        startMs,
        endExclusiveMs,
        utcOffsetSeconds: offsetAt(startMs),
      }));
    } catch (error) {
      if (error instanceof RangeError) return undefined;
      throw error;
    }
  }
  return (
    RawObservedVisitHours.fromCoveredCurrentRaw(
      datasetId,
      {
        fromMs: current.range.startMs,
        toMs: current.range.endExclusiveMs,
        timeZone: current.reportingTimeZone,
      },
      timeBuckets.map(({ startMs, endExclusiveMs }) => ({
        startMs,
        endExclusiveMs,
        utcOffsetSeconds: offsetAt(startMs),
      })),
      observed,
      completeLocalDays(),
    ) ?? unavailableObservedVisitWindow()
  );
}

function denyChangedVisitPartitionScope(): never {
  throw new AnalyticsProviderDomainError({
    kind: "not-found",
    resource: "site",
  });
}

/** Internal exact source for one current-window raw Query→DAG proof. Callers
 * cannot inject selectors, qualification, time evidence, or fallback modes. */
export async function readRawVisitSiteMetricPartitionsFromD1(
  env: Env,
  snapshot: SemanticSubjectDomain,
  request: Pick<
    VisitExploreQuery,
    "context" | "time" | "authorizationFingerprint"
  >,
  datasetId: string,
  metric: RawVisitPartitionMetric,
  execution: EventExploreExecution = {},
): Promise<RawVisitSiteMetricPartitions> {
  const now = execution.now ?? Date.now;
  const bounded = {
    ...execution,
    now,
    deadlineMs: Math.min(
      execution.deadlineMs ?? Infinity,
      now() + EVENT_EXPLORE_DEADLINE_MS,
    ),
  };
  const guard = () => guardEventExploreExecution(bounded);
  guard();
  const { context, time, authorizationFingerprint } = request;
  const { teamId } = snapshot;
  if (
    !teamId ||
    !matchesPrivateScopedExploreSubject(context, snapshot) ||
    !context.policy.allowedOperations.has("explore") ||
    !authorizationFingerprint
  )
    denyChangedVisitPartitionScope();
  if (
    Object.keys(request).some(
      (key) =>
        key !== "context" &&
        key !== "time" &&
        key !== "authorizationFingerprint",
    )
  )
    invalid("query", "unsupported_visit_site_partition_shape");
  if (
    time.fullHistory ||
    time.readRange ||
    time.filterRange ||
    time.filterRangeEmpty ||
    time.paginationBinding ||
    !Number.isSafeInteger(time.range.startMs) ||
    !Number.isSafeInteger(time.range.endExclusiveMs) ||
    !Number.isSafeInteger(time.capturedAtMs) ||
    time.range.endExclusiveMs - time.range.startMs >
      (context.policy.limits.maxRangeMs ?? Infinity)
  )
    invalid("timeRange", "unsupported_visit_site_partition_window");
  if (snapshot.siteIds.length > MAX_GROUPS) expensive();
  // Pin the admitted site/range values before any asynchronous provider call.
  const siteIds = [...snapshot.siteIds];
  const current = {
    range: {
      startMs: time.range.startMs,
      endExclusiveMs: time.range.endExclusiveMs,
    },
    reportingTimeZone: time.reportingTimeZone,
    capturedAtMs: time.capturedAtMs,
  };

  if (
    metric !== "durationSampleStatistics" &&
    !Object.hasOwn(RAW_VISIT_SITE_METRIC_RECIPES, metric)
  )
    invalid("query", "unsupported_visit_site_partition_metric");
  const durationStatistics = metric === "durationSampleStatistics";
  const atoms = durationStatistics
    ? (["totalDurationMs", "durationViews"] as const)
    : RAW_VISIT_SITE_METRIC_RECIPES[metric].atoms;
  const [primaryKey, denominatorKey] = atoms;
  const input = {
    context,
    time: current,
    authorizationFingerprint,
    source: "visit",
    grain: "visit",
    scopePreference: "auto",
    dimensions: [{ id: "site", field: { kind: "visit", field: "site" } }],
    measures: atoms.map((atom) => ({
      id: atom,
      operation: "metric" as const,
      metric: atom,
    })),
  } satisfies VisitExploreQuery;
  validateVisitExplore(input);
  boundedReadRange(input);
  const plan = planTeamVisitAggregates(
    siteIds,
    input,
    createTeamExploreFactStatementBudget(),
    { canonicalSiteKey: true, currentRawTeam: teamId },
  );

  const verifyLiveSites = async () => {
    guard();
    for (const { siteIds: shard } of plan?.shards ?? []) {
      guard();
      // Read only this bounded snapshot's live canonical membership, not the
      // whole team's site directory. Both native fact SQL paths carry the
      // same tenant predicate in case membership changes after this probe.
      const [grant] = await queryD1All<{ n: number }>(
        env,
        `SELECT count(*) AS n FROM ${sitePksFromSiteIdsSql(shard.length, "team")}`,
        [...shard, teamId],
      );
      guard();
      if (grant?.n !== shard.length) denyChangedVisitPartitionScope();
    }
  };
  await verifyLiveSites();
  const extrema = new Map<string, RawDurationExtrema>();
  const rows = await readTeamVisitAggregates(
    env,
    input,
    plan,
    guard,
    durationStatistics
      ? (siteId, range) => {
          extrema.set(siteId, range);
        }
      : undefined,
  );
  await verifyLiveSites();
  const unavailable = () => {
    throw new AnalyticsProviderDomainError({
      kind: "data-unavailable",
      retryable: false,
    });
  };
  const partitions = rows.map(({ dimensions, measures }) => {
    const site = dimensions.site;
    const primary = measures[primaryKey];
    if (
      site?.kind !== "value" ||
      typeof site.value !== "string" ||
      typeof primary !== "number"
    )
      return unavailable();
    if (denominatorKey === undefined)
      return { siteId: site.value, count: primary };
    const denominator = measures[denominatorKey];
    if (typeof denominator !== "number") return unavailable();
    if (durationStatistics) {
      const range = extrema.get(site.value);
      if (!range) return unavailable();
      return {
        siteId: site.value,
        durations: {
          sumMs: primary,
          validCount: denominator,
          ...range,
        },
      };
    }
    return { siteId: site.value, numerator: primary, denominator };
  });
  return (
    RawVisitSiteMetricPartitions.fromCompleteCurrentRaw(
      metric,
      datasetId,
      {
        fromMs: current.range.startMs,
        toMs: current.range.endExclusiveMs,
        timeZone: current.reportingTimeZone,
      },
      siteIds,
      partitions,
    ) ?? unavailable()
  );
}

function planTeamVisitAggregates(
  siteIds: readonly string[],
  input: VisitExploreQuery,
  budget: TeamExploreFactStatementBudget,
  options?: VisitGroupPlanOptions,
) {
  // An explicitly authorized empty team needs no retained-history coverage
  // or fact scan. Input and scope validation still run before this reader.
  if (!siteIds.length) return undefined;
  const range = boundedReadRange(input);

  const filters = input.filters ?? EMPTY_FILTER_DOCUMENT;
  const metadata = scopedFilterMetadata(filters);
  const usesScopedDataset = Boolean(
    filters.root ||
    metadata?.plan.mode === "entity" ||
    (input.scopePreference &&
      input.scopePreference !== "auto" &&
      input.scopePreference !== "event"),
  );
  if (usesScopedDataset && !metadata)
    invalid("filters", "scoped_dataset_metadata_required");
  if (options?.currentRawTeam && usesScopedDataset)
    invalid("filters", "unsupported_visit_site_partition_filters");

  const w = windowFor(input.time);
  const dimensions = visitGroupPlan(input, w, options);
  const brush = input.factBrush;
  const atoms = teamVisitAtomsFor(input);
  const reservedBindings =
    (brush ? 2 : 0) +
    (atoms.includes("bounces") ? 2 : 0) +
    (options?.currentRawTeam ? 1 : 0) +
    (options?.proveObservedLowerBound ? 1 : 0);
  let shards;
  try {
    shards = usesScopedDataset
      ? scopedDatasetsForSites(siteIds, w, filters, reservedBindings, {
          visitReportOnly: true,
          maxShards: budget.maxShards,
        })
      : siteIdChunks(siteIds, reservedBindings, budget.maxShards).map(
          (chunk) => ({
            siteIds: chunk,
            dataset: null,
          }),
        );
  } catch (error) {
    if (
      error instanceof Error &&
      error.message === "team_dashboard_filter_binding_limit"
    )
      expensive();
    throw error;
  }
  if (shards.length > 1) {
    // A distinct value or an order statistic has no additive per-shard state.
    // Refuse it instead of adding overlapping values or averaging quantiles.
    const distinct = input.measures.findIndex(
      (m) => m.operation === "count_distinct",
    );
    if (distinct >= 0)
      invalid(`measures.${distinct}`, "unsupported_sharded_visit_measure");
    if (input.statistics?.length)
      invalid("statistics", "unsupported_sharded_visit_statistic");
  }
  budget.reserve(
    shards.reduce(
      (total, { dataset }) => total + (dataset?.visitReadsEventFacts ? 3 : 2),
      0,
    ),
  );
  return {
    range,
    w,
    dimensions,
    brush,
    shards,
    atoms,
    currentRawTeam: options?.currentRawTeam,
    proveObservedLowerBound: options?.proveObservedLowerBound,
  };
}

type RawDurationExtrema = {
  readonly minMs: number | null;
  readonly maxMs: number | null;
};

async function readTeamVisitAggregates(
  env: Env,
  input: VisitExploreQuery,
  plan: ReturnType<typeof planTeamVisitAggregates>,
  guard: () => void,
  captureDurationExtrema?: (
    siteId: string,
    extrema: RawDurationExtrema,
  ) => void,
): Promise<ExploreRow[]> {
  if (!plan) return [];
  const {
    range,
    w,
    dimensions,
    brush,
    shards,
    atoms,
    currentRawTeam,
    proveObservedLowerBound,
  } = plan;
  const authority = currentRawTeam
    ? proveObservedLowerBound
      ? "team-observed-window"
      : "team"
    : undefined;
  const { dims, dimSql, dimLimits, decode } = dimensions;
  const names = dimSql.map((d) => d.alias);
  const usesBounces = atoms.includes("bounces");
  const usesSessions = usesBounces || atoms.includes("sessions");
  const usesVisitors = atoms.includes("visitors");
  const usesDurationSum = atoms.includes("totalDurationMs");
  const statistics = input.statistics ?? [];
  const direct = input.measures.flatMap((m, i) =>
    m.operation === "metric" || m.operation === "avg"
      ? []
      : [
          {
            alias: `m${i}`,
            index: i,
            operation: m.operation,
            source:
              m.operation === "count_distinct"
                ? `q.${m.field.field === "site" ? "site_pk" : COLUMNS[m.field.field]} AS x${i}`
                : null,
            sql:
              m.operation === "count_distinct"
                ? `COUNT(DISTINCT f.x${i})`
                : m.operation === "count_present"
                  ? "count(f.explore_duration)"
                  : m.operation === "sum"
                    ? "CASE WHEN COUNT(f.explore_duration)>0 THEN TOTAL(f.explore_duration) END"
                    : `${AGGREGATE_OPERATORS[m.operation]}(f.explore_duration)`,
          },
        ],
  );
  const readsDuration =
    usesDurationSum ||
    atoms.includes("durationViews") ||
    statistics.length > 0 ||
    direct.some(({ source }) => source === null);
  if (
    captureDurationExtrema &&
    (!currentRawTeam ||
      !usesDurationSum ||
      !atoms.includes("durationViews") ||
      dims.length !== 1 ||
      dims[0]?.field.field !== "site")
  )
    invalid("measures", "unsupported_raw_duration_sample_shape");
  const qualifiedColumns = [
    ...dimSql.map((d) => d.sql),
    ...(usesSessions || usesVisitors ? ["q.site_pk"] : []),
    ...(usesSessions ? ["q.session_id"] : []),
    ...(usesVisitors ? ["q.visitor_id"] : []),
    ...(readsDuration ? [VALID_VISIT_DURATION + " AS explore_duration"] : []),
    ...direct.flatMap(({ source }) => (source ? [source] : [])),
    ...(statistics.length
      ? [
          "q.started_at AS fact_time",
          "json_array(q.site_pk,q.visit_id) AS fact_id",
        ]
      : []),
  ];
  const projections = [
    ...names,
    ...dimLimits,
    ...atoms.map((atom) => `${TEAM_VISIT_ATOM_SQL[atom]} AS ${atom}`),
    ...direct.map(({ sql, alias }) => `${sql} AS ${alias}`),
    // Visit writers store integer milliseconds, but historical SQLite rows
    // may still hold REAL values. Integral shard totals alone do not prove
    // an exact merge when contributing fractions can cancel or disappear.
    ...(usesDurationSum
      ? [
          "max(CASE WHEN f.explore_duration <> CAST(f.explore_duration AS INTEGER) THEN 1 ELSE 0 END) AS unsafeDuration",
        ]
      : []),
    ...(captureDurationExtrema
      ? [
          "MIN(f.explore_duration) AS sampleMinMs",
          "MAX(f.explore_duration) AS sampleMaxMs",
        ]
      : []),
  ];
  const select = projections.join(",");
  // Qualification (including factBrush) determines the contributing sessions,
  // never their bounce status. Probe at most two raw visits in the report
  // window per distinct candidate, sharing the single-site eligibility test.
  const bounceCte = usesBounces
    ? `, bounce_sessions AS MATERIALIZED (
        SELECT q.site_pk, q.session_id FROM qualified q
        WHERE trim(coalesce(q.session_id,''))<>''
        GROUP BY q.site_pk,q.session_id
        HAVING ${reportSingleVisitSessionSql("q.session_id", "q.site_pk")}
      )`
    : "";
  const bounceJoin = usesBounces
    ? "LEFT JOIN bounce_sessions bs ON bs.site_pk=f.site_pk AND bs.session_id=f.session_id"
    : "";
  const groupBy = names.length ? `GROUP BY ${names.join(", ")}` : "";
  let visits = 0,
    candidates = 0,
    events = 0,
    nodes = 0,
    bytes = 0;
  const groups = new Map<
    string,
    {
      dimensions: ExploreRow["dimensions"];
      atoms: TeamVisitAtoms;
      direct: Record<string, number | null>;
      extrema?: RawDurationExtrema;
    }
  >();
  let statisticsByKey:
    Awaited<ReturnType<typeof readExploreStatistics>>["byKey"] | undefined;
  for (const { siteIds: chunk, dataset } of shards) {
    guard();
    const bindingRange = [
      ...chunk,
      ...(currentRawTeam ? [currentRawTeam] : []),
      ...(proveObservedLowerBound ? [Math.floor(range.startMs / 1000)] : []),
      range.startMs,
      range.endExclusiveMs,
    ];
    const set = sitePksFromSiteIdsSql(
      chunk.length,
      currentRawTeam ? "team" : undefined,
    );
    const visitBudgetSql = proveObservedLowerBound
      ? `WITH ${observedVisitWindowCte(chunk.length)}
        SELECT count(*) AS n,
          (SELECT authorized FROM observed_visit_window) AS authorized,
          (SELECT covered FROM observed_visit_window) AS covered
        FROM (SELECT 1 FROM visits
          WHERE site_pk IN (SELECT site_pk FROM authorized_visit_sites)
            AND started_at >= ? AND started_at < ?
            AND (SELECT covered FROM observed_visit_window)=${chunk.length}
          LIMIT ${MAX_VISITS + 1})`
      : currentRawTeam
        ? `WITH authorized_visit_sites AS MATERIALIZED ${set}
        SELECT count(*) AS n, (SELECT count(*) FROM authorized_visit_sites) AS authorized
        FROM (SELECT 1 FROM visits
          WHERE site_pk IN (SELECT site_pk FROM authorized_visit_sites)
            AND started_at >= ? AND started_at < ?
          LIMIT ${MAX_VISITS + 1})`
        : `
      SELECT count(*) AS n FROM (SELECT 1 FROM visits
        WHERE site_pk IN ${set} AND started_at >= ? AND started_at < ?
        LIMIT ${MAX_VISITS + 1})
    `;
    const [visitBudget] = await queryD1All<{
      n: number;
      authorized?: number;
      covered?: number;
    }>(env, visitBudgetSql, bindingRange);
    guard();
    if (currentRawTeam && visitBudget?.authorized !== chunk.length)
      denyChangedVisitPartitionScope();
    if (proveObservedLowerBound && visitBudget?.covered !== chunk.length)
      unavailableObservedVisitWindow();
    if (!visitBudget || (visits += visitBudget.n) > MAX_VISITS) expensive();
    if (dataset?.visitReadsEventFacts) {
      const [eventBudget] = await queryD1All<{
        n: number;
        nodes: number;
        bytes: number;
      }>(
        env,
        `SELECT count(*) AS n, coalesce(sum(node_count),0) AS nodes,
          coalesce(sum(payload_bytes),0) AS bytes
        FROM (SELECT node_count, payload_bytes FROM events
          WHERE site_pk IN ${set} AND occurred_at >= ? AND occurred_at < ?
          LIMIT ${MAX_VISITS + 1})`,
        bindingRange,
      );
      guard();
      if (!eventBudget) expensive();
      events += eventBudget.n;
      nodes += eventBudget.nodes;
      bytes += eventBudget.bytes;
      if (
        events > MAX_VISITS ||
        nodes > MAX_PAYLOAD_NODES ||
        bytes > MAX_PAYLOAD_BYTES
      )
        expensive();
    }

    const aggregate = `SELECT ${select}, (SELECT count(*) FROM qualified) AS candidate_count
      FROM qualified f ${bounceJoin} ${groupBy} LIMIT ${MAX_GROUPS + 1}`;
    // The sentinel couples full site coverage to the same statement that
    // produced the atoms. A move away and back cannot look like an empty site.
    const sealedAggregate = proveObservedLowerBound
      ? `SELECT * FROM (${aggregate})
        UNION ALL SELECT ${projections.map(() => "NULL").join(",")},
          CASE WHEN authorized<>${chunk.length} THEN -1 ELSE -2 END
        FROM observed_visit_window WHERE covered<>${chunk.length}`
      : currentRawTeam
        ? `SELECT * FROM (${aggregate})
        UNION ALL SELECT ${projections.map(() => "NULL").join(",")}, -1
        WHERE (SELECT count(*) FROM authorized_visit_sites) <> ${chunk.length}`
        : aggregate;
    const ctes = `
      WITH ${dataset?.ctes ?? buildVisitSourceCteForSites(chunk.length, authority)},
      qualified AS MATERIALIZED (
        SELECT ${qualifiedColumns.length ? qualifiedColumns.join(", ") : "1"}
        FROM ${dataset?.visitRelation ?? "visit_source"} q
        ${brush ? "WHERE q.started_at >= ? AND q.started_at < ?" : ""}
        LIMIT ${MAX_VISITS + 1}
      )${bounceCte}`;
    const sql = `${ctes}
      ${sealedAggregate}`;
    const bindings = [
      ...(dataset
        ? dataset.bindings.map((b) => b.value)
        : visitSourceBindingsForSites(
            chunk,
            w,
            currentRawTeam,
            proveObservedLowerBound,
          )),
      ...(brush ? [brush.fromMs, brush.toMs] : []),
      ...(usesBounces ? [w.startMs, w.endExclusiveMs] : []),
    ];
    if (new TextEncoder().encode(sql).byteLength > D1_MAX_SQL_UTF8_BYTES)
      expensive();
    let raw: Record<string, unknown>[];
    if (statistics.length) {
      const value = numericStatisticSql("explore_duration");
      const read = await readExploreStatistics(
        env,
        {
          ctes,
          aggregateSql: sealedAggregate,
          aggregateColumns: [...projections, "0 AS candidate_count"].map(
            (field) => / AS (\w+)$/i.exec(field)?.[1] ?? field,
          ),
          dimensions: names,
          groupBy: names,
          from: "qualified",
          chronological: "fact_time,fact_id",
          values: statistics.map((stat): [string, string?] =>
            stat.operation === "weighted_avg" ||
            stat.operation === "histogram_2d"
              ? [value, value]
              : [value],
          ),
          onGroup: (values) => JSON.stringify(values.map(decode)),
        },
        bindings,
        statistics,
        guard,
      );
      raw = read.aggregates;
      statisticsByKey = read.byKey;
    } else {
      raw = await queryD1All<Record<string, unknown>>(env, sql, bindings);
    }
    guard();
    if (currentRawTeam && raw.some((row) => row.candidate_count === -1))
      denyChangedVisitPartitionScope();
    if (
      proveObservedLowerBound &&
      raw.some((row) => row.candidate_count === -2)
    )
      unavailableObservedVisitWindow();
    candidates += Number(raw[0]?.candidate_count ?? 0);
    if (
      candidates > MAX_VISITS ||
      raw.length > MAX_GROUPS ||
      raw.some(
        (r) =>
          Number(r.candidate_count) > MAX_VISITS ||
          dimSql.some((d) => Number(r["bytes_" + d.alias]) > MAX_VALUE_BYTES),
      )
    )
      expensive();

    // No per-shard projection, ranking, pagination or partial results.
    // A site enters only one shard, so the qualified namespaced distinct
    // counts are additive for this exact group, never across its siblings.
    for (const row of raw) {
      if (usesDurationSum && row.unsafeDuration === 1)
        invalid("measures", "unsafe_measure_value");
      const tokens = dims.map((_, i) => decode(row["d" + i], i));
      const key = JSON.stringify(tokens);
      let group = groups.get(key);
      if (captureDurationExtrema && group)
        invalid("measures", "overlapping_raw_duration_sample_site");
      if (!group) {
        const dimensions = Object.create(null) as Record<
          string,
          ExploreRow["dimensions"][string]
        >;
        dims.forEach((d, i) => {
          dimensions[d.id] = tokens[i]!;
        });
        group = {
          dimensions,
          atoms: {
            views: 0,
            sessions: 0,
            bounces: 0,
            visitors: 0,
            totalDurationMs: 0,
            durationViews: 0,
          },
          direct: Object.create(null),
        };
        groups.set(key, group);
        if (groups.size > MAX_GROUPS) expensive();
      }
      if (captureDurationExtrema) {
        if (
          !Object.hasOwn(row, "sampleMinMs") ||
          !Object.hasOwn(row, "sampleMaxMs")
        )
          invalid("measures", "unavailable_raw_duration_sample_extrema");
        group.extrema = {
          minMs: numeric(row.sampleMinMs, true),
          maxMs: numeric(row.sampleMaxMs, true),
        };
      }
      for (const atom of atoms) {
        const subtotal = numeric(row[atom], true);
        if (subtotal === null || subtotal < 0)
          invalid("measures", "unsafe_measure_value");
        const merged = numeric(group.atoms[atom] + subtotal, true);
        if (merged === null) invalid("measures", "unsafe_measure_value");
        group.atoms[atom] = merged;
      }
      for (const { alias, operation } of direct) {
        const next = numeric(
          row[alias],
          operation === "count_distinct" || operation === "count_present",
        );
        const prior = group.direct[alias] ?? null;
        // Sites never straddle shards, so a sum adds and an extremum compares.
        group.direct[alias] =
          prior === null || next === null
            ? (prior ?? next)
            : operation === "min"
              ? Math.min(prior, next)
              : operation === "max"
                ? Math.max(prior, next)
                : numeric(prior + next);
      }
    }
  }

  return [...groups].map(([key, { dimensions, atoms, direct, extrema }]) => {
    if (captureDurationExtrema) {
      const site = dimensions.site;
      if (site?.kind !== "value" || typeof site.value !== "string" || !extrema)
        invalid("measures", "unavailable_raw_duration_sample_extrema");
      captureDurationExtrema(site.value, extrema);
    }
    const measures: Record<string, number | null> = Object.create(null);
    const metrics: ComparisonRawMetrics = { ...atoms, events: 0 };
    input.measures.forEach((m, i) => {
      measures[m.id] =
        m.operation === "metric"
          ? numeric(comparisonMetricRegistry[m.metric].project(metrics))
          : m.operation === "avg"
            ? numeric(
                calculateArithmetic(
                  "div",
                  atoms.totalDurationMs,
                  atoms.durationViews,
                ),
              )
            : (direct[`m${i}`] ?? null);
    });
    return attachExploreStatistics(
      { key, dimensions, measures },
      statisticsByKey,
    );
  });
}

async function referenceInput<Q extends VisitExploreQuery | EntityExploreQuery>(
  env: Env,
  siteIds: readonly string[],
  input: Q,
  time: Q["time"],
  guard: () => void,
): Promise<Q> {
  const current = {
    ...input,
    time,
    factBrush: undefined,
    comparison: undefined,
    page: undefined,
  } as VisitExploreQuery | EntityExploreQuery;
  // The scope plan and read range are attached; the query stays of its kind.
  const side = prepareScopedQuery("explore", current) as Q;
  if (
    !siteIds.length ||
    !side.filters?.root ||
    !filterDocumentUsesAdvancedExpressions(side.filters)
  )
    return side;
  const meta = scopedFilterMetadata(side.filters);
  if (!meta) invalid("filters", "scoped_dataset_metadata_required");
  const coverage = new Map<string, number>();
  for (const ids of siteIdChunks(siteIds)) {
    guard();
    const sites = await queryD1All<{ id: string; createdAtSeconds: number }>(
      env,
      `SELECT id, created_at AS createdAtSeconds FROM sites WHERE id IN (${ids.map(() => "?").join(",")})`,
      ids,
    );
    for (const site of sites) {
      if (Number.isSafeInteger(site.createdAtSeconds))
        coverage.set(site.id, site.createdAtSeconds * 1000);
    }
  }
  guard();
  const resolved = resolveFilterSqlCoverageTime(meta.time, siteIds, coverage);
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
  validateVisitExplore(input);
  return presentVisitExplore(
    env,
    ["visit-explore-v1", siteId],
    [siteId],
    input,
    guard,
    (side) => readRows(env, siteId, side, guard),
  );
}

function validateVisitExplore(input: VisitExploreQuery): void {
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
}

type ExploreReader<Q> = (side: Q) => Promise<ExploreRow[]>;
type VisitExploreReader = ExploreReader<VisitExploreQuery>;

interface PreparePrivateVisitSide {
  readonly teamId: string;
  readonly siteIds: readonly string[];
  readonly authority: string;
  readonly prepare: (
    budget: TeamExploreFactStatementBudget,
  ) => VisitExploreReader;
}

export type PrivateVisitComparisonSide = (
  prepare: PreparePrivateVisitSide,
) => Promise<VisitExploreReader>;

function comparisonSlot<T>() {
  let resolve!: (value: T) => void;
  const value = new Promise<T>((done) => {
    resolve = done;
  });
  return { value, resolve };
}

/** Run independent existing validation for both filters before admitting
 * their exact D1 plans. Reference facts still wait for successful current. */
export function createPrivateVisitComparisonPlan(
  scopedRequest?: PrivateCanvasFactExecution,
) {
  const slots = [
    comparisonSlot<PreparePrivateVisitSide | null>(),
    comparisonSlot<PreparePrivateVisitSide | null>(),
  ] as const;
  const currentSucceeded = comparisonSlot<boolean>();
  type Planned = { reader: VisitExploreReader } | { error: unknown } | null;
  const planned = Promise.all([slots[0].value, slots[1].value]).then(
    ([current, reference]): readonly [Planned, Planned] => {
      if (!current) return [null, null];
      if (
        reference &&
        (reference.teamId !== current.teamId ||
          reference.authority !== current.authority ||
          reference.siteIds.length !== current.siteIds.length ||
          reference.siteIds.some((id, i) => id !== current.siteIds[i]))
      )
        throw new AnalyticsProviderDomainError({
          kind: "capability-denied",
          capability: "explore",
        });
      const prepare = (
        budget: TeamExploreFactStatementBudget,
      ): readonly [Planned, Planned] => {
        const reader = current.prepare(budget);
        if (!reference) return [{ reader }, null];
        try {
          return [{ reader }, { reader: reference.prepare(budget) }];
        } catch (error) {
          // Only an independently invalid reference keeps a current result.
          // Budget exhaustion/cancellation must fail shared admission.
          if (
            error instanceof AnalyticsProviderDomainError &&
            error.domainError.kind === "invalid-input"
          )
            return [{ reader }, { error }];
          throw error;
        }
      };
      return scopedRequest
        ? privateCanvasFactBudget(scopedRequest).planAtomically(prepare)
        : prepare(createTeamExploreFactStatementBudget());
    },
  );
  return {
    prepare(index: 0 | 1): PrivateVisitComparisonSide {
      return async (side) => {
        slots[index].resolve(side);
        const plan = (await planned)[index];
        if (!plan || (index === 1 && !(await currentSucceeded.value)))
          throw new AnalyticsProviderDomainError({ kind: "request-cancelled" });
        if ("error" in plan) throw plan.error;
        return plan.reader;
      };
    },
    // Validation errors before provider entry must also release the barrier.
    finish(index: 0 | 1, ok: boolean) {
      slots[index].resolve(null);
      if (index === 0) currentSucceeded.resolve(ok);
    },
  };
}

function isPrivatePairedVisitScalar(input: VisitExploreQuery): boolean {
  const [measure] = input.measures;
  return (
    input.context.policy.audience === "private-dashboard" &&
    input.measures.length === 1 &&
    measure?.operation === "metric" &&
    (measure.metric === "views" ||
      scopedVisitDistinctSemanticType(measure.metric) !== null) &&
    !input.dimensions?.length &&
    !input.statistics?.length &&
    !input.interval &&
    !input.sort &&
    !input.comparison &&
    !input.page?.cursor
  );
}

/** Paging, ordering and comparison shared by Visit, Session and Visitor. */
export async function presentVisitExplore<
  Q extends VisitExploreQuery | EntityExploreQuery,
>(
  env: Env,
  identity: readonly string[],
  siteIds: readonly string[],
  input: Q,
  guard: () => void,
  reader:
    | ExploreReader<Q>
    | {
        prepare: (
          current: Q,
          reference?: Q,
        ) => ExploreReader<Q> | Promise<ExploreReader<Q>>;
      },
): Promise<TypedQueryProviderResult<ExploreResult>> {
  const limit = input.page?.limit ?? 50;
  if (input.page?.cursor && !input.authorizationFingerprint)
    throw new InvalidCursorError("visit-explore");
  const binding = await paginationBinding([
    ...identity,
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
    ...("factBrush" in input && input.factBrush ? [input.factBrush] : []),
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
  // Team scopes must fit both fact plans before either is dispatched; the
  // existing site reader still resolves its reference after the current page.
  const teamReference =
    typeof reader !== "function" && input.comparison
      ? await referenceInput(
          env,
          siteIds,
          input,
          input.comparison.referenceTime,
          guard,
        )
      : undefined;
  if (typeof reader !== "function") guard();
  const read =
    typeof reader === "function"
      ? reader
      : await reader.prepare(input, teamReference);
  guard();
  const columns = isEntityExplore<VisitExploreQuery | EntityExploreQuery>(input)
    ? entityExploreColumns(input)
    : visitExploreColumns(input as VisitExploreQuery);
  const rows = orderExploreRows(await read(input), columns, input.sort);
  const start = cursor ? rows.findIndex((r) => r.key === cursor.key) + 1 : 0;
  if (cursor && !start) throw new InvalidCursorError("visit-explore");
  const page = rows.slice(start, start + limit);
  const hasMore = start + page.length < rows.length;
  if (hasMore && input.comparison) expensive();
  if (hasMore && !input.authorizationFingerprint)
    invalid("page", "authorization_fingerprint_required");
  let comparison: ExploreResult["comparison"];
  if (input.comparison) {
    const ref =
      teamReference ??
      (await referenceInput(
        env,
        siteIds,
        input,
        input.comparison.referenceTime,
        guard,
      ));
    guard();
    const refRows = orderExploreRows(
      await read({
        ...ref,
        statistics: pinExploreStatisticEdges(ref.statistics, rows),
      }),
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
      source: input.source,
      columns,
      rows: page,
      pagination: { limit, returned: page.length, hasMore, nextCursor },
      ...(comparison ? { comparison } : {}),
    },
  };
}
