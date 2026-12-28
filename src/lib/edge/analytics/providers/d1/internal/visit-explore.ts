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
import { sitePksFromSiteIdsSql } from "@/lib/edge/sites/identity-sql";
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
  queryPrimaryD1All,
  type QueryWindow,
  type TimeBucket,
  timeBucketCase,
  timeBucketTimestamp,
  visitSourceBindings,
  visitSourceBindingsForSites,
} from "./core";
import {
  countExploreVisits,
  measureExploreEvents,
  readExplorePages,
} from "./explore-shared-reads";
import {
  attachExploreStatistics,
  MAX_GROUPED_VISITS,
  numericStatisticSql,
  readExploreStatistics,
  supportsFrequencyProjection,
} from "./explore-statistics";
import { resolveFilterSqlCoverageTime } from "./filter-sql-history";
import { reportSingleVisitSessionSql } from "./report-bounces";
import { scopedDatasetFor } from "./scoped-dataset";
import {
  createTeamExploreFactStatementBudget,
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
  const visits = await countExploreVisits(env, [siteId], range, MAX_VISITS);
  guard();
  if (visits === undefined || visits > MAX_VISITS) expensive();
  if (readsEventFacts) {
    const events = await measureExploreEvents(env, [siteId], range, MAX_VISITS);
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
          aggregateColumns: aggregateFields.map(projectedName),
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
/** The same within one site, where the IDs need no site beside them. */
const SITE_VISIT_ATOM_SQL: Record<TeamVisitAtom, string> = {
  ...TEAM_VISIT_ATOM_SQL,
  sessions:
    "count(DISTINCT CASE WHEN trim(coalesce(f.session_id,''))<>'' THEN f.session_id END)",
  bounces:
    "count(DISTINCT CASE WHEN bs.session_id IS NOT NULL THEN f.session_id END)",
  visitors:
    "count(DISTINCT CASE WHEN trim(coalesce(f.visitor_id,''))<>'' THEN f.visitor_id END)",
};
/** Atoms that follow from how often each duration occurs in a group. */
const DURATION_ATOM_SQL: Partial<Record<TeamVisitAtom, string>> = {
  views: "coalesce(sum(occurrences),0)",
  totalDurationMs: "TOTAL(value*occurrences)",
  durationViews:
    "coalesce(sum(CASE WHEN value IS NOT NULL THEN occurrences END),0)",
};
const unsafeDurationSql = (value: string) =>
  `max(CASE WHEN ${value} <> CAST(${value} AS INTEGER) THEN 1 ELSE 0 END)`;
/** The name that a projection ends in. */
export const projectedName = (sql: string) =>
  / AS (\w+)$/i.exec(sql)?.[1] ?? sql;

/** One row for each group, from the distinct durations in it. */
function durationTotals(
  dimLimits: readonly string[],
  atoms: readonly TeamVisitAtom[],
  checksDuration: boolean,
): string[] {
  return [
    ...dimLimits,
    ...atoms.map((atom) => `${DURATION_ATOM_SQL[atom]} AS ${atom}`),
    ...(checksDuration
      ? [`${unsafeDurationSql("value")} AS unsafeDuration`]
      : []),
    "coalesce(sum(occurrences),0) AS visits",
  ];
}

/** One row for each group, `visit_groups`. A session of a group is a single
 * row before that, which finds the bounces without reading the visits again:
 * of those, the one visit is the only row, and it names the group. */
function visitGroupsSql(
  names: readonly string[],
  dimLimits: readonly string[],
  atoms: readonly TeamVisitAtom[],
  atomSql: Record<TeamVisitAtom, string>,
  checksDuration: boolean,
): string {
  const keys = names.join(", ");
  const groupBy = names.length ? `GROUP BY ${keys}` : "";
  const unsafe = unsafeDurationSql("f.explore_duration");
  if (!atoms.includes("bounces"))
    return `, visit_groups AS MATERIALIZED (
        SELECT ${[
          ...names,
          ...dimLimits,
          ...atoms.map((atom) => `${atomSql[atom]} AS ${atom}`),
          ...(checksDuration ? [`${unsafe} AS unsafeDuration`] : []),
          "count(*) AS visits",
        ].join(",")}
        FROM qualified f ${groupBy}
      )`;
  const visitor = atoms.includes("visitors") ? ["visitor_id"] : [];
  const sums: Partial<Record<TeamVisitAtom, string>> = {
    totalDurationMs: "TOTAL(explore_duration)",
    durationViews: "count(explore_duration)",
  };
  const summed = atoms.filter((atom) => sums[atom]);
  const sessionKeys = [...names, "site_pk", "session_id", ...visitor].join(
    ", ",
  );
  const partColumns = [
    ...dimLimits.map(projectedName),
    ...atoms,
    ...(checksDuration ? ["unsafeDuration"] : []),
    "visits",
  ];
  return `, session_visits AS MATERIALIZED (
        SELECT ${[
          sessionKeys,
          ...summed.map((atom) => `${sums[atom]} AS ${atom}`),
          ...(checksDuration ? [`${unsafe} AS unsafeDuration`] : []),
          "count(*) AS visits",
        ].join(", ")}
        FROM qualified f GROUP BY ${sessionKeys}
      ),
      visit_groups AS MATERIALIZED (
        SELECT ${[
          ...names,
          ...partColumns.map(
            (name) =>
              `${/^bytes_|^unsafe/.test(name) ? "max" : "sum"}(${name}) AS ${name}`,
          ),
        ].join(",")}
        FROM (
          SELECT ${[
            ...names,
            ...dimLimits,
            ...atoms.map((atom) =>
              atom === "views"
                ? "sum(visits) AS views"
                : atom === "bounces"
                  ? "0 AS bounces"
                  : sums[atom]
                    ? `sum(${atom}) AS ${atom}`
                    : `${atomSql[atom]} AS ${atom}`,
            ),
            ...(checksDuration
              ? ["max(unsafeDuration) AS unsafeDuration"]
              : []),
            "sum(visits) AS visits",
          ].join(",")}
          FROM session_visits f ${groupBy}
          UNION ALL
          SELECT ${[
            ...names,
            ...partColumns.map((name) =>
              name === "bounces" ? "count(*)" : "0",
            ),
          ].join(",")}
          FROM (
            SELECT ${keys || "1"} FROM session_visits
            WHERE trim(coalesce(session_id,''))<>''
            GROUP BY site_pk, session_id HAVING sum(visits)=1
          ) ${groupBy}
        ) ${groupBy}
      )`;
}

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
        const budget = createTeamExploreFactStatementBudget();
        const currentPlan = planTeamVisitAggregates(siteIds, current, budget);
        const referencePlan = reference
          ? planTeamVisitAggregates(siteIds, reference, budget)
          : undefined;
        return (side, onOverflow) =>
          readTeamVisitAggregates(
            env,
            side,
            side.time === reference?.time ? referencePlan : currentPlan,
            guard,
            undefined,
            onOverflow,
          );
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
  const plan = planTeamVisitAggregates(
    siteIds,
    input,
    createTeamExploreFactStatementBudget(),
    {
      timeBuckets,
      currentRawTeam: teamId,
      proveObservedLowerBound: true,
    },
  );
  if (!plan || plan.shards.length !== 1) expensive();
  const [grant] = await queryPrimaryD1All<{
    authorized: number;
    covered: number;
  }>(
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
      const [grant] = await queryPrimaryD1All<{ n: number }>(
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

// Only trusted Canvas reads of the complete visit window qualify: the hosts of
// dashboard cards set canvasGroups, no request can. Filtered sessions, arbitrary
// reducers and raw parity readers retain the raw budget.
function canGroupCanvasVisits(input: VisitExploreQuery) {
  return (
    input.canvasGroups &&
    input.context.policy.audience !== "public-share" &&
    (input.dimensions?.length ?? 0) <= 2 &&
    (input.statistics?.length
      ? supportsFrequencyProjection(input.statistics)
      : !!input.dimensions?.length) &&
    !input.factBrush &&
    !input.filters?.root &&
    scopedFilterMetadata(input.filters ?? EMPTY_FILTER_DOCUMENT)?.plan.mode !==
      "entity" &&
    (!input.scopePreference ||
      input.scopePreference === "auto" ||
      input.scopePreference === "event") &&
    input.measures.every(
      (m) =>
        m.operation === "avg" ||
        (m.operation === "metric" && supportedTeamVisitMetrics.has(m.metric)),
    )
  );
}

function canvasPageSeries(input: VisitExploreQuery) {
  const m = input.measures[0];
  const limit = input.pageSeriesLimit;
  return input.context.subject.kind === "site" &&
    canGroupCanvasVisits(input) &&
    limit !== undefined &&
    Number.isSafeInteger(limit) &&
    limit > 0 &&
    limit <= MAX_GROUPS &&
    input.interval &&
    input.dimensions?.[0]?.field.field === "visitedAt" &&
    input.dimensions[1]?.field.field === "pathname" &&
    !input.statistics?.length &&
    input.measures.length === 1 &&
    m?.operation === "metric" &&
    m.metric === "views"
    ? limit
    : undefined;
}

function canvasReadingRank(input: VisitExploreQuery) {
  const [views, mean] = input.measures;
  return (
    input.context.subject.kind === "site" &&
    canGroupCanvasVisits(input) &&
    input.dimensions?.length === 1 &&
    input.dimensions[0]?.field.field === "pathname" &&
    input.measures.length === 2 &&
    views?.operation === "metric" &&
    views.metric === "views" &&
    mean?.operation === "avg" &&
    input.sort?.id === views.id &&
    input.sort.direction === "desc" &&
    (!input.statistics?.length ||
      (input.statistics.length === 1 &&
        input.statistics[0]?.operation === "median"))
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
    canvasGroups: !options && canGroupCanvasVisits(input),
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
  onOverflow?: () => void,
  pinnedPathnames?: readonly string[],
): Promise<ExploreRow[]> {
  if (!plan) return [];
  const {
    range,
    w,
    dimensions,
    brush,
    shards,
    atoms,
    canvasGroups,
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
    ...(statistics.length && !canvasGroups
      ? [
          "q.started_at AS fact_time",
          "json_array(q.site_pk,q.visit_id) AS fact_id",
        ]
      : []),
  ];
  const checksDuration =
    usesDurationSum && !(canvasGroups && input.context.subject.kind === "site");
  const atomSql =
    shards.length === 1 && shards[0]!.siteIds.length === 1
      ? SITE_VISIT_ATOM_SQL
      : TEAM_VISIT_ATOM_SQL;
  const projections = [
    ...names,
    ...dimLimits,
    ...atoms.map((atom) => `${atomSql[atom]} AS ${atom}`),
    ...direct.map(({ sql, alias }) => `${sql} AS ${alias}`),
    // Visit writers store integer milliseconds, but historical SQLite rows
    // may still hold REAL values. Integral shard totals alone do not prove
    // an exact merge when contributing fractions can cancel or disappear.
    // A single-site Canvas chart needs only the original safe-integer
    // check on the group total. It never merges duration subtotals.
    ...(checksDuration
      ? [`${unsafeDurationSql("f.explore_duration")} AS unsafeDuration`]
      : []),
    ...(captureDurationExtrema
      ? [
          "MIN(f.explore_duration) AS sampleMinMs",
          "MAX(f.explore_duration) AS sampleMaxMs",
        ]
      : []),
  ];
  // Rank only when a single SQL statement sees the entire authorized
  // population. A path below the cutoff on each shard could win globally.
  const measure = input.measures[0];
  const seriesLimit = canvasGroups ? canvasPageSeries(input) : undefined;
  const pinned = seriesLimit ? pinnedPathnames : undefined;
  if (pinned?.length === 0) return [];
  const rankPaths =
    (canvasGroups && canvasReadingRank(input)) ||
    (canvasGroups &&
      input.context.subject.kind === "team" &&
      shards.length === 1 &&
      dims.length === 1 &&
      dims[0]?.field.field === "pathname" &&
      !statistics.length &&
      input.measures.length === 1 &&
      measure?.operation === "metric" &&
      measure.metric === "views" &&
      input.sort?.id === measure.id &&
      input.sort.direction === "desc");
  const groupColumns = projections.map(projectedName);
  // Count before LIMIT so the overflow marker never consumes a statistic cell.
  const rankedCount = rankPaths ? ["count(*) OVER () AS ranked_count"] : [];
  projections.push(...rankedCount);
  const onlyDurations =
    statistics.length > 0 && atoms.every((atom) => DURATION_ATOM_SQL[atom]);
  // Each of these reads the visits once and all further steps the few rows
  // that this leaves. One plain GROUP BY needs no such step.
  const compact =
    canvasGroups && (statistics.length || seriesLimit || usesBounces)
      ? {
          relation: onlyDurations ? "stats_groups" : "visit_groups",
          ctes: onlyDurations
            ? ""
            : visitGroupsSql(names, dimLimits, atoms, atomSql, checksDuration),
        }
      : undefined;
  const streamGroups = canvasGroups && !compact;
  const visitLimit = canvasGroups ? MAX_GROUPED_VISITS : MAX_VISITS;
  // Counting each group avoids a second reference that would force SQLite
  // to materialize the projected visits. Reject group overflow before use.
  const select = [
    ...projections,
    // Include visits outside the ranking in the same-statement scan guard.
    rankPaths
      ? "sum(count(*)) OVER () AS candidate_count"
      : streamGroups || !names.length
        ? "count(*) AS candidate_count"
        : "(SELECT count(*) FROM qualified) AS candidate_count",
  ].join(",");
  const absent = projections.map(() => "NULL,").join("");
  // Unfiltered Canvas groups cover the entire report so a session's own
  // row count suffices there. Otherwise qualification (including factBrush)
  // determines the contributing sessions,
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
  // Statements that check who owns the sites belong to the primary.
  const readAll = currentRawTeam ? queryPrimaryD1All : queryD1All;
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
          LIMIT ${visitLimit + 1})`
      : currentRawTeam
        ? `WITH authorized_visit_sites AS MATERIALIZED ${set}
        SELECT count(*) AS n, (SELECT count(*) FROM authorized_visit_sites) AS authorized
        FROM (SELECT 1 FROM visits
          WHERE site_pk IN (SELECT site_pk FROM authorized_visit_sites)
            AND started_at >= ? AND started_at < ?
          LIMIT ${visitLimit + 1})`
        : undefined;
    const [visitBudget]: {
      n?: number;
      authorized?: number;
      covered?: number;
    }[] = visitBudgetSql
      ? await readAll(env, visitBudgetSql, bindingRange)
      : [{ n: await countExploreVisits(env, chunk, range, visitLimit) }];
    guard();
    if (currentRawTeam && visitBudget?.authorized !== chunk.length)
      denyChangedVisitPartitionScope();
    if (proveObservedLowerBound && visitBudget?.covered !== chunk.length)
      unavailableObservedVisitWindow();
    if (visitBudget?.n === undefined || (visits += visitBudget.n) > visitLimit)
      expensive();
    if (dataset?.visitReadsEventFacts) {
      const eventBudget = await measureExploreEvents(
        env,
        chunk,
        range,
        MAX_VISITS,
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

    const aggregate = compact
      ? `SELECT ${[
          ...groupColumns,
          ...rankedCount,
          `(SELECT sum(visits) FROM ${compact.relation}) AS candidate_count`,
        ].join(",")}
      FROM ${compact.relation}
      ${
        pinned
          ? "WHERE d1 IN (SELECT value FROM json_each(?))"
          : seriesLimit
            ? `WHERE d1 IN (SELECT d1 FROM ${compact.relation} GROUP BY d1
        ORDER BY sum(views) DESC, json_quote(d1) LIMIT ${seriesLimit})`
            : ""
      }`
      : `SELECT ${select}
      FROM qualified f ${bounceJoin}
      ${groupBy}`;
    const limited = `${aggregate}
      ${rankPaths ? "ORDER BY views DESC, json_quote(d0)" : compact && names.length ? `ORDER BY ${names.join(", ")}` : ""}
      LIMIT ${rankPaths ? MAX_GROUPS : MAX_GROUPS + 1}`;
    // The sentinel couples full site coverage to the same statement that
    // produced the atoms. A move away and back cannot look like an empty site.
    const sealedAggregate = proveObservedLowerBound
      ? `SELECT * FROM (${limited})
        UNION ALL SELECT ${absent}
          CASE WHEN authorized<>${chunk.length} THEN -1 ELSE -2 END
        FROM observed_visit_window WHERE covered<>${chunk.length}`
      : currentRawTeam
        ? `SELECT * FROM (${limited})
        UNION ALL SELECT ${absent} -1
        WHERE (SELECT count(*) FROM authorized_visit_sites) <> ${chunk.length}`
        : limited;
    const ctes = `
      WITH ${dataset?.ctes ?? buildVisitSourceCteForSites(chunk.length, authority)},
      qualified AS ${streamGroups || (compact && (onlyDurations || !statistics.length)) ? "NOT MATERIALIZED" : "MATERIALIZED"} (
        SELECT ${qualifiedColumns.length ? qualifiedColumns.join(", ") : "1"}
        FROM ${dataset?.visitRelation ?? "visit_source"} q
        ${brush ? "WHERE q.started_at >= ? AND q.started_at < ?" : ""}
        LIMIT ${visitLimit + 1}
      )${compact?.ctes ?? bounceCte}`;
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
      ...(usesBounces && !canvasGroups ? [w.startMs, w.endExclusiveMs] : []),
      ...(pinned ? [JSON.stringify(pinned)] : []),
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
            projectedName,
          ),
          dimensions: names,
          groupBy: names,
          from: "qualified",
          chronological: "fact_time,fact_id",
          ...(canvasGroups
            ? {
                frequencies: {
                  value: "explore_duration",
                  ...(onlyDurations
                    ? {
                        totals: durationTotals(
                          dimLimits,
                          atoms,
                          checksDuration,
                        ),
                      }
                    : {}),
                  ...(rankPaths
                    ? { groups: "d0 IN (SELECT d0 FROM stats_aggregate)" }
                    : {}),
                },
              }
            : {}),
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
      raw = await readAll<Record<string, unknown>>(env, sql, bindings);
    }
    guard();
    if (currentRawTeam && raw.some((row) => row.candidate_count === -1))
      denyChangedVisitPartitionScope();
    if (
      proveObservedLowerBound &&
      raw.some((row) => row.candidate_count === -2)
    )
      unavailableObservedVisitWindow();
    candidates +=
      streamGroups && !rankPaths
        ? raw.reduce((sum, row) => sum + Number(row.candidate_count), 0)
        : Number(raw[0]?.candidate_count ?? 0);
    // A stored pathname can be 2,048 characters. Share the existing
    // dimension byte budget across the ranked paths so a single long URL
    // does not fail a chart full of short ones.
    if (
      (rankPaths || seriesLimit) &&
      raw.reduce(
        (sum, row) => sum + Number(row[seriesLimit ? "bytes_d1" : "bytes_d0"]),
        0,
      ) >
        MAX_GROUPS * MAX_VALUE_BYTES
    )
      expensive();
    if (rankPaths && Number(raw[0]?.ranked_count) > MAX_GROUPS) onOverflow?.();
    const valueLimit = rankPaths || seriesLimit ? 2048 * 4 : MAX_VALUE_BYTES;
    if (
      candidates > visitLimit ||
      raw.length > MAX_GROUPS ||
      raw.some(
        (r) =>
          Number(r.candidate_count) > visitLimit ||
          dimSql.some((d) => Number(r["bytes_" + d.alias]) > valueLimit),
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
    (side, onOverflow, options) => {
      if (!canGroupCanvasVisits(side))
        return readRows(env, siteId, side, guard);
      const plan = planTeamVisitAggregates(
        [siteId],
        side,
        createTeamExploreFactStatementBudget(),
      );
      return readTeamVisitAggregates(
        env,
        side,
        plan,
        guard,
        undefined,
        onOverflow,
        options?.pinnedPathnames,
      );
    },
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

type ExploreReadOptions = {
  readonly pinnedPathnames?: readonly string[];
};

type ExploreReader<Q> = (
  side: Q,
  onOverflow: () => void,
  options?: ExploreReadOptions,
) => Promise<ExploreRow[]>;

function collectPinnedPathnames(
  rows: readonly ExploreRow[],
  dimensionId: string,
): string[] {
  const seen = new Set<string>();
  for (const row of rows) {
    const cell = row.dimensions[dimensionId];
    if (cell?.kind === "value" && typeof cell.value === "string")
      seen.add(cell.value);
  }
  return [...seen];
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
  // Canvas already accepts 1,000 rows under its own byte budget. Returning
  // team and comparison groups together avoids repeated window scans.
  // Ordinary site reads retain pagination for filter pushdown.
  const limit =
    input.source === "visit" &&
    (input.comparison ||
      input.context.subject.kind === "team" ||
      canvasReadingRank(input) ||
      canvasPageSeries(input)) &&
    canGroupCanvasVisits(input)
      ? MAX_GROUPS
      : (input.page?.limit ?? 50);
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
  const { rows, rankedOverflow } = await readExplorePages(
    env,
    [binding, siteIds, input.canvasGroups, input.pageSeriesLimit],
    { limit, continued: Boolean(cursor) },
    async () => {
      let rankedOverflow = false;
      const groups = await read(input, () => {
        rankedOverflow = true;
      });
      return {
        rows: orderExploreRows(groups, columns, input.sort),
        rankedOverflow,
      };
    },
  );
  const start = cursor ? rows.findIndex((r) => r.key === cursor.key) + 1 : 0;
  if (cursor && !start) throw new InvalidCursorError("visit-explore");
  const page = rows.slice(start, start + limit);
  const hasMore = start + page.length < rows.length;
  let referenceOverflow = false;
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
    const pathDimensionId =
      input.source === "visit" && canvasPageSeries(input)
        ? input.dimensions?.[1]?.id
        : undefined;
    const pinnedPathnames = pathDimensionId
      ? collectPinnedPathnames(rows, pathDimensionId)
      : undefined;
    const refRows = orderExploreRows(
      await read(
        {
          ...ref,
          statistics: pinExploreStatisticEdges(ref.statistics, rows),
        },
        () => {
          referenceOverflow = true;
        },
        pinnedPathnames !== undefined ? { pinnedPathnames } : undefined,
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
      source: input.source,
      columns,
      rows: page,
      ...(input.source === "visit" && canvasPageSeries(input)
        ? { canvasPageSeries: true }
        : {}),
      ...(rankedOverflow || referenceOverflow
        ? {
            canvasRankTruncated: {
              current: rankedOverflow,
              reference: referenceOverflow,
            },
          }
        : {}),
      pagination: { limit, returned: page.length, hasMore, nextCursor },
      ...(comparison ? { comparison } : {}),
    },
  };
}
