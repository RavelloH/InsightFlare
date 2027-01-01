import { pinExploreStatisticEdges } from "@/lib/analytics/explore-statistic-values";
import { D1_MAX_BOUND_PARAMETERS, D1_MAX_SQL_UTF8_BYTES } from "@/lib/db";
import { exceedsQueryCost } from "@/lib/edge/analytics/application/cost";
import { AnalyticsProviderDomainError } from "@/lib/edge/analytics/application/errors";
import {
  type EventExploreExecution,
  eventExploreProjectionDenied,
  guardEventExploreExecution,
} from "@/lib/edge/analytics/application/event-explore-policy";
import type { TypedQueryProviderResult } from "@/lib/edge/analytics/application/provider-registry";
import {
  analyticsFilterRegistry,
  attachScopedFilterMetadata,
  createCalendarUtcOffsetReader,
  EMPTY_FILTER_DOCUMENT,
  filterFingerprint,
  prepareScopedQuery,
  scopedFilterMetadata,
} from "@/lib/edge/analytics/contract";
import {
  eventExploreColumns,
  orderExploreRows,
  presentScopedSiteRank,
} from "@/lib/edge/analytics/contract/event-explore-presentation";
import {
  eventKeySql,
  eventTargetKey,
} from "@/lib/edge/analytics/contract/event-identity";
import {
  type EventExploreDimensionValue,
  EventExploreParamsSchema,
  type EventExploreQuery,
  type EventExploreResult,
  type EventExploreRow,
  type EventFieldRef,
} from "@/lib/edge/analytics/contract/operations/events";
import {
  canRankScopedSites,
  EVENT_SITE_RANKING_COLUMN,
  isTargetedEventHourly,
} from "@/lib/edge/analytics/contract/operations/explore";
import { exploreStatisticFields } from "@/lib/edge/analytics/contract/operations/explore-statistics";
import {
  matchesScopedApiExploreSubject,
  type SemanticSubjectDomain,
} from "@/lib/edge/analytics/engine/semantic/subject";
import { readBoundedEventTotal } from "@/lib/edge/events/aggregation/hybrid";
import { PAYLOAD_REWRITE_ELIGIBLE_MARKER } from "@/lib/edge/observability/semantic";
import type { Env } from "@/lib/edge/types";
import { filterDocumentUsesAdvancedExpressions } from "@/lib/filter-contract/filter-types";
import {
  decodePageCursor,
  encodePageCursor,
  InvalidCursorError,
  paginationBinding,
} from "@/lib/pagination";

import {
  analyticsReader,
  buildEventAnalyticsSourceCte,
  buildEventFilteredSourceCte,
  buildTimeBuckets,
  completeScopedHourlyGrid,
  eventSourceBindings,
  queryD1All,
  timeBucketCase,
} from "./core";
import {
  createExploreReadBudget,
  exploreEventReads,
  exploreLimits,
  exploreReadRange,
  filterReadsWholeEntities,
  MAX_EXPLORE_GROUPS,
  planReference,
  readReference,
  refuseExplore,
} from "./explore-budget";
import { readExplorePages } from "./explore-shared-reads";
import {
  attachExploreStatistics,
  eventFrequencies,
  eventStatisticSql,
  MAX_SAMPLES,
  numericStatisticSql,
  readExploreStatistics,
  supportsFrequencyProjection,
} from "./explore-statistics";
import { compileJsonPointerValue } from "./filter-json-pointer-value";
import { resolveFilterSqlCoverageTime } from "./filter-sql-history";
import {
  eligibleSmartIndexExplore,
  SMART_INDEX_HITS,
  smartIndexExploreHits,
} from "./payload-index-query";
import {
  assertAuthorizedEventTargetKnown,
  createTeamExploreFactStatementBudget,
  scopedDatasetsForSites,
  siteIdChunks,
  type TeamExploreFactStatementBudget,
} from "./team";

// The raw Event source resolves site_id from the Event's own site_pk.
// Only closed provider call sites can request this projection; it is not a
// generic EventFieldRef or a dimension on the published Explore contract.
type InternalEventProjection = "site-ranking";

const MAX_GROUPS = MAX_EXPLORE_GROUPS;
const MAX_BUCKETS = 1_000;
const MAX_VALUE_BYTES = 512;
// Use the existing budget count to avoid an additional primary lookup for
// small windows. The count already accounts for target narrowing.
const MIN_SMART_INDEX_RANGE_EVENTS = 8192;
const VISIT_COLUMNS = {
  pathname: "pathname",
  title: "title",
  hostname: "hostname",
  country: "country",
  region: "region",
  city: "city",
  browser: "browser",
  os: "os",
  deviceType: "device_type",
} as const;

function invalid(path: string, code: string): never {
  throw new AnalyticsProviderDomainError({
    kind: "invalid-input",
    issues: [{ path, code }],
  });
}

const tooManyGroups = (actual: number) =>
  refuseExplore({
    resource: "groups",
    limit: MAX_GROUPS,
    actual,
    atLeast: true,
  });

function queryWindow(time: EventExploreQuery["time"]) {
  return {
    startMs: time.range.startMs,
    endExclusiveMs: time.range.endExclusiveMs,
    nowMs: time.capturedAtMs,
    timeZone: time.reportingTimeZone,
  };
}

/** The payload fields that reducing per object reads. */
function objectFields({ perObject }: EventExploreQuery): EventFieldRef[] {
  if (!perObject) return [];
  const { by, field, operation } = perObject;
  return [
    ...(by.kind === "property" ? [by] : []),
    field,
    // How often a text was recorded is measured as a number.
    ...(operation === "count" && field.valueType !== "number"
      ? [{ ...field, valueType: "number" as const }]
      : []),
  ];
}

function projectedPropertyCount(input: EventExploreQuery): number {
  return [
    ...exploreStatisticFields(input.statistics),
    ...(input.dimensions ?? []).map((d) => d.field),
    ...input.measures.flatMap((m) =>
      m.operation === "count" ? [] : [m.field],
    ),
    ...objectFields(input),
  ].filter((f) => f.kind === "property").length;
}

/** Parameters the projection binds beside its dataset: one set per dimension
 * and one per distinct field read by any measure or statistic. */
function projectedBindingCount(input: EventExploreQuery): number {
  const scalars = new Map(
    [
      ...input.measures.flatMap((m) =>
        m.operation === "count" ? [] : [m.field],
      ),
      ...exploreStatisticFields(input.statistics),
      ...objectFields(input),
    ].map((field) => [JSON.stringify(field), field]),
  );
  const compared = input.perObject?.having ? 1 : 0;
  return [
    ...(input.dimensions ?? []).map((d) => d.field),
    ...scalars.values(),
  ].reduce(
    (count, field) => count + fieldSql(field, undefined).bindings.length,
    compared,
  );
}

/** Counts the events that the statement will go through, and the visits if a
 * session or visitor filter looks at them, before any is read. */
function eventReadBudget(
  env: Env,
  input: EventExploreQuery,
  targets: EventExploreQuery["eventTargets"],
  guard: () => void,
) {
  const filters = input.filters ?? EMPTY_FILTER_DOCUMENT;
  const reads = {
    visits: filterReadsWholeEntities(filters),
    events: exploreEventReads(filters, {
      targets,
      properties: projectedPropertyCount(input) > 0,
    }),
  };
  const countsSamples =
    statisticsReadEveryEvent(input) &&
    (!input.eventTargets || Boolean(reads.events.targets));
  const budget = createExploreReadBudget(
    env,
    {
      filters,
      range: exploreReadRange(input),
      report: input.time.range,
      ...(countsSamples ? { sampleLimit: MAX_SAMPLES } : {}),
    },
    guard,
  );
  return (siteIds: readonly string[]) => budget.admit(siteIds, reads);
}

/** Whether the statistics of a card need only how often each value occurs. */
function readsFrequencies({
  canvasGroups,
  statisticRollup,
  statistics = [],
}: EventExploreQuery): boolean {
  return Boolean(
    canvasGroups &&
    !statisticRollup &&
    supportsFrequencyProjection(statistics) &&
    new Set(statistics.map(({ field }) => field.path)).size === 1,
  );
}

/** Without a filter or a rollup, each chosen event is a sample of the
 * statistics, which have a limit of their own. */
function statisticsReadEveryEvent(input: EventExploreQuery): boolean {
  return Boolean(
    input.statistics?.length &&
    !readsFrequencies(input) &&
    input.grain === "event" &&
    !input.statisticRollup &&
    !input.perObject &&
    !input.filters?.root &&
    !input.factBrush,
  );
}

type SqlField = {
  readonly sql: string;
  readonly bindings: readonly (string | number)[];
  readonly type: number;
};
function fieldSql(field: EventFieldRef, bucket: string | undefined): SqlField {
  if (field.kind === "property") {
    return {
      ...compileJsonPointerValue("fe", field.path),
      type: { string: 1, number: 2, boolean: 3 }[field.valueType],
    };
  }
  if (field.kind === "visit") {
    const column = "fe." + VISIT_COLUMNS[field.field];
    return {
      sql: `CASE WHEN fe.linked_visit IS NULL THEN NULL WHEN ${column} IS NULL THEN json_object('t',0) ELSE json_object('t',1,'v',${column}) END`,
      bindings: [],
      type: 1,
    };
  }
  if (field.field === "occurredAt") {
    return {
      sql: `json_object('t',2,'v',${bucket ?? "fe.occurred_at"})`,
      bindings: [],
      type: 2,
    };
  }
  const value = field.field === "key" ? eventKeySql("fe") : "fe.fact_source";
  return { sql: `json_object('t',1,'v',${value})`, bindings: [], type: 1 };
}

function dimensionValue(
  raw: unknown,
  buckets: ReturnType<typeof buildTimeBuckets> | undefined,
  timeDimension: boolean,
): EventExploreDimensionValue {
  if (raw == null) return { kind: "missing" };
  if (typeof raw !== "string")
    return invalid("dimensions", "invalid_dimension_value");
  const decoded = JSON.parse(raw) as { t: number; v: unknown };
  if (decoded.t === 0) return { kind: "null" };
  if (decoded.t === 1 && typeof decoded.v === "string")
    return { kind: "value", value: decoded.v };
  if (decoded.t === 3 && (decoded.v === 0 || decoded.v === 1))
    return { kind: "value", value: decoded.v === 1 };
  if (
    decoded.t === 2 &&
    typeof decoded.v === "number" &&
    Number.isFinite(decoded.v)
  ) {
    if (Number.isInteger(decoded.v) && !Number.isSafeInteger(decoded.v))
      invalid("dimensions", "unsafe_integer_dimension");
    if (timeDimension) {
      const timestamp = buckets?.[decoded.v]?.timestampMs;
      if (timestamp === undefined) invalid("dimensions", "invalid_time_bucket");
      return { kind: "value", value: timestamp };
    }
    return { kind: "value", value: decoded.v };
  }
  return invalid("dimensions", "array_or_object_field_not_aggregatable");
}

type MeanState = { readonly sum: string | null; readonly count: number };

/** Exact for integers of any size; otherwise ordinary binary64 addition. */
function addDecimals(a: string | null, b: string | null): string | null {
  if (a === null || b === null) return a ?? b;
  if (/^-?\d+$/.test(a) && /^-?\d+$/.test(b))
    return String(BigInt(a) + BigInt(b));
  const sum = Number(a) + Number(b);
  if (!Number.isFinite(sum)) invalid("measures", "non_finite_numeric_result");
  return String(sum);
}

/** Integers beyond binary64 keep their order; other decimals are binary64. */
function lessThan(a: number | string, b: number | string): boolean {
  const integer = /^-?\d+$/;
  return integer.test(String(a)) && integer.test(String(b))
    ? BigInt(a) < BigInt(b)
    : Number(a) < Number(b);
}

/** Merge one group read from two disjoint site shards. */
function mergeEventMeasures(
  measures: EventExploreQuery["measures"],
  previous: EventExploreRow["measures"],
  next: EventExploreRow["measures"],
): EventExploreRow["measures"] {
  return Object.fromEntries(
    measures.map((m) => {
      const a = previous[m.id] ?? null;
      const b = next[m.id] ?? null;
      if (m.operation === "count" || m.operation === "count_present")
        return [m.id, Number(a) + Number(b)];
      if (a === null || b === null) return [m.id, a ?? b];
      if (m.operation === "min" || m.operation === "max")
        return [m.id, lessThan(a, b) === (m.operation === "min") ? a : b];
      return [m.id, addDecimals(String(a), String(b))];
    }),
  );
}

/** Group in SQLite, not in the Worker. Limit before projection; never return truncated statistics. */
async function readRows(
  env: Env,
  siteId: string,
  input: EventExploreQuery,
  guard: () => void,
): Promise<EventExploreRow[]> {
  const facts = await eventReadBudget(
    env,
    input,
    input.eventTargets,
    guard,
  )([siteId]);
  guard();
  const window = queryWindow(input.time);
  const eligible =
    facts >= MIN_SMART_INDEX_RANGE_EVENTS &&
    eligibleSmartIndexExplore(siteId, input);
  const candidateHits = eligible
    ? await smartIndexExploreHits(env, siteId, window, eligible)
    : null;
  guard();
  const filteredSource = (
    eventHits?: NonNullable<
      Parameters<typeof buildEventFilteredSourceCte>[4]
    >["eventHits"],
  ) =>
    buildEventFilteredSourceCte(
      siteId,
      window,
      input.filters ?? EMPTY_FILTER_DOCUMENT,
      undefined,
      { eventTargets: input.eventTargets, eventHits },
    );
  const indexedSource = (hits: NonNullable<typeof candidateHits>) => {
    const source = hits.narrows
      ? filteredSource({ relation: SMART_INDEX_HITS, ...hits })
      : {
          cte: `WITH ${hits.sql},${buildEventAnalyticsSourceCte({
            cteName: "filtered_events",
            eventHitsRelation: SMART_INDEX_HITS,
          })}`,
          bindings: [...hits.bindings, ...eventSourceBindings(siteId, window)],
        };
    return source.bindings.length +
      1 +
      (input.factBrush ? 2 : 0) +
      projectedBindingCount(input) <=
      D1_MAX_BOUND_PARAMETERS
      ? source
      : null;
  };
  const indexed = candidateHits && indexedSource(candidateHits);
  const source = indexed || filteredSource();
  return (
    await readEventRowsFromSource(
      env,
      input,
      {
        ...source,
        observeSmartIndex: Boolean(eligible && (!candidateHits || indexed)),
      },
      guard,
    )
  ).rows;
}

async function readEventRowsFromSource(
  env: Env,
  input: EventExploreQuery,
  source: ReturnType<typeof buildEventFilteredSourceCte> & {
    observeSmartIndex?: boolean;
  },
  guard: () => void,
  enforceSqlBudget = false,
  projection?: InternalEventProjection,
  hourBuckets?: ReturnType<typeof completeScopedHourlyGrid>,
  siteNamespaced = false,
): Promise<{
  rows: EventExploreRow[];
  candidateCount: number;
  /** Per row key, each average's exact sum and sample count, for merging. */
  means: ReadonlyMap<string, Readonly<Record<string, MeanState>>>;
}> {
  // A local ID is only an identity inside its own site.
  const identity = (column: string) =>
    siteNamespaced
      ? `CASE WHEN NULLIF(${column},'') IS NOT NULL THEN json_array(site_pk,${column}) END`
      : `NULLIF(${column},'')`;
  const window = queryWindow(input.time);
  const dimensions =
    projection === "site-ranking"
      ? [{ id: EVENT_SITE_RANKING_COLUMN.id, field: null }]
      : (input.dimensions ?? []);
  const buckets = input.interval
    ? (hourBuckets ?? buildTimeBuckets(window, input.interval))
    : undefined;
  if (buckets && buckets.length > MAX_BUCKETS)
    refuseExplore({
      resource: "buckets",
      limit: MAX_BUCKETS,
      actual: buckets.length,
    });
  const bucket = buckets
    ? timeBucketCase(buckets, "fe.occurred_at", { compactUniform: true }).sql
    : undefined;
  const { facts: eventLimit } = exploreLimits(input.filters);
  const targets = input.eventTargets?.map(eventTargetKey);
  const brush = input.factBrush;
  const predicates = [
    ...(targets
      ? [`${eventKeySql("e")} IN (SELECT value FROM json_each(?))`]
      : []),
    ...(brush ? ["e.occurred_at >= ? AND e.occurred_at < ?"] : []),
  ];
  const selector = predicates.length ? "WHERE " + predicates.join(" AND ") : "";
  const fields: SqlField[] = [];
  const dimensionNames = dimensions.map((d) => {
    fields.push(
      d.field
        ? fieldSql(d.field, bucket)
        : {
            // Never infer ownership from the optional linked Visit.
            sql: "CASE WHEN fe.site_id IS NULL THEN NULL ELSE json_object('t',1,'v',fe.site_id) END",
            bindings: [],
            type: 1,
          },
    );
    return "f" + (fields.length - 1);
  });
  // Measures and statistics over one field share a single projected column.
  const scalarFieldNames = new Map<string, string>();
  const scalarField = (field: Parameters<typeof fieldSql>[0]) => {
    const key = JSON.stringify(Object.entries(field).sort());
    const prior = scalarFieldNames.get(key);
    if (prior) return prior;
    const alias = "f" + fields.length;
    // Distinct timestamps count exact occurrence times, not time-bucket indices.
    fields.push(fieldSql(field, undefined));
    scalarFieldNames.set(key, alias);
    return alias;
  };
  const measureNames = input.measures.map((m) =>
    m.operation === "count" ? null : scalarField(m.field),
  );
  const statistics = input.statistics ?? [];
  // Per-visitor rollup: reduce each visitor's numeric values in SQL, then
  // project one observation per visitor instead of one per fact.
  const rollup = statistics.length ? input.statisticRollup : undefined;
  const unitColumns: string[] = [];
  const statisticValue = (field: Parameters<typeof fieldSql>[0]) => {
    const alias = scalarField(field);
    if (!rollup) return eventStatisticSql(alias);
    const name = "u" + unitColumns.length / 2;
    const numeric = `CASE WHEN json_extract(${alias},'$.t')=2 THEN json_extract(${alias},'$.v') END`;
    unitColumns.push(
      `${rollup.operation}(${numeric}) AS ${name}`,
      `MAX(CASE WHEN ${alias} IS NOT NULL AND json_extract(${alias},'$.t') NOT IN (0,2) THEN 1 ELSE 0 END) AS ${name}_bad`,
    );
    return `CASE WHEN unit_id IS NULL THEN json_array('missing')
    WHEN ${name}_bad THEN json_array('invalid')
    ELSE ${numericStatisticSql(name)} END`;
  };
  const statisticValues = statistics.map((stat): [string, string?] => {
    const x = statisticValue(stat.field);
    if (stat.operation === "weighted_avg")
      return [x, statisticValue(stat.weight)];
    if (stat.operation === "histogram_2d") return [x, statisticValue(stat.y)];
    return [x];
  });
  /** One row per object in the shape of `projected`, its value in place of the
   * field that it was reduced from. */
  const objectsSql = ({
    by,
    operation,
    field,
    having,
  }: NonNullable<EventExploreQuery["perObject"]>) => {
    const value = scalarField(field);
    const result =
      operation === "count"
        ? scalarField({ ...field, valueType: "number" })
        : value;
    const tag = (name: string) => `json_extract(${name},'$.t')`;
    const content = (name: string) => `json_extract(${name},'$.v')`;
    const object =
      by.kind === "property"
        ? scalarField(by)
        : identity(by.kind === "visitor" ? "visitor_id" : "session_id");
    // A text and a number that look alike are two objects.
    const key = [
      ...(siteNamespaced ? ["site_pk"] : []),
      ...(by.kind === "property" ? [tag(object), content(object)] : [object]),
    ];
    const known = [
      by.kind === "property"
        ? `${tag(object)}<>0 AND ${content(object)}<>''`
        : `${object} IS NOT NULL`,
      // An event that says nothing of the value does not hide the one before.
      `${tag(value)}<>0`,
    ].join(" AND ");
    const symbol = { eq: "=", gt: ">", gte: ">=", lt: "<", lte: "<=" };
    const compared = (sql: string) =>
      having ? `${sql}${symbol[having.operator]}?` : "";
    // A yes is read as 1.
    const bindings = having
      ? [
          typeof having.value === "boolean"
            ? Number(having.value)
            : having.value,
        ]
      : [];
    if (operation === "last" || operation === "first") {
      const period = dimensions.flatMap(({ field }, i) =>
        field?.kind === "event" && field.field === "occurredAt"
          ? [dimensionNames[i]!]
          : [],
      );
      const order = operation === "last" ? " DESC" : "";
      return {
        bindings,
        cte: `, objects AS MATERIALIZED (
  SELECT * FROM (
    SELECT *, row_number() OVER (
      PARTITION BY ${[...key, ...period].join(",")} ORDER BY occurred_at${order},event_id${order}
    ) AS nth FROM projected WHERE ${known}
  ) WHERE nth=1${having ? ` AND ${compared(content(value))}` : ""}
)`,
      };
    }
    // A value of another type is kept as one, for the check that refuses it.
    const checked =
      operation === "count"
        ? "2"
        : `CASE WHEN MAX(${tag(value)}<>2) THEN 1 ELSE 2 END`;
    const reduced = `json_object('t',${checked},'v',${operation}(${content(value)}))`;
    const kept = fields.map((_, i) => "f" + i);
    return {
      bindings,
      cte: `, objects AS MATERIALIZED (
  SELECT ${[
    // Statistics order the objects by their first event, as one pair.
    ...(statistics.length
      ? [
          "MIN(occurred_at) AS occurred_at",
          // As a blob, since an identifier may hold any character.
          "CAST(substr(CAST(MIN(printf('%020d',occurred_at)||event_id) AS BLOB),21) AS TEXT) AS event_id",
        ]
      : []),
    ...(siteNamespaced ? ["site_pk"] : []),
    ...kept.map((name) => (name === result ? `${reduced} AS ${name}` : name)),
  ].join(",")}
  FROM projected WHERE ${known}
  GROUP BY ${[...dimensionNames.flatMap((name) => [tag(name), content(name)]), ...key].join(",")}
  ${having ? `HAVING ${compared(`${operation}(${content(value)})`)}` : ""}
)`,
    };
  };
  const objects = input.perObject && objectsSql(input.perObject);
  const facts = objects ? "objects" : "projected";
  const projectedFields = fields.map((f, i) => `${f.sql} AS f${i}`);
  const malformed = fields.map(
    (f, i) =>
      `COALESCE(MAX(CASE WHEN f${i} IS NOT NULL AND json_extract(f${i},'$.t') NOT IN (0,${f.type}) THEN 1 ELSE 0 END),0)`,
  );
  const longValues = fields.map(
    (_, i) => `COALESCE(MAX(length(CAST(f${i} AS BLOB))),0)`,
  );
  const measures = input.measures.map((m, i) => {
    const name = measureNames[i];
    const alias = "m" + i;
    if (m.operation === "count") {
      const id = {
        event: null,
        visit: "linked_visit",
        session: "session_id",
        visitor: "visitor_id",
      }[m.entity];
      return id
        ? `count(DISTINCT ${identity(id)}) AS ${alias}`
        : `count(*) AS ${alias}`;
    }
    const v = `CASE WHEN json_extract(${name},'$.t') NOT IN (0,4,5) THEN json_extract(${name},'$.v') END`;
    if (m.operation === "count_distinct")
      return `count(DISTINCT ${v}) AS ${alias}`;
    if (m.operation === "count_present") return `count(${v}) AS ${alias}`;
    return `CAST(${m.operation}(${v}) AS TEXT) AS ${alias}`;
  });
  const meanStates = siteNamespaced
    ? input.measures.flatMap((m, i) => {
        if (m.operation !== "avg") return [];
        const name = measureNames[i];
        const v = `CASE WHEN json_extract(${name},'$.t') NOT IN (0,4,5) THEN json_extract(${name},'$.v') END`;
        return [{ id: m.id, sum: `s${i}`, count: `n${i}`, value: v }];
      })
    : [];
  const groupBy = dimensionNames.flatMap((name) => [
    `json_extract(${name},'$.t')`,
    `json_extract(${name},'$.v')`,
  ]);
  const unitCte = rollup
    ? `, stat_units AS MATERIALIZED (
  SELECT ${[...dimensionNames, "MIN(occurred_at) AS first_at", identity("visitor_id") + " AS unit_id", ...unitColumns].join(",")}
  FROM projected GROUP BY ${[...groupBy, identity("visitor_id")].join(",")}
)`
    : "";
  const ctes = `${source.cte}${source.observeSmartIndex ? PAYLOAD_REWRITE_ELIGIBLE_MARKER : ""},
bounded AS MATERIALIZED (
  SELECT e.*, (SELECT source FROM events WHERE event_pk=e.event_pk) AS fact_source,
    CASE WHEN EXISTS(SELECT 1 FROM visits v WHERE v.site_pk=e.site_pk AND v.visit_id=e.visit_id) THEN e.visit_id END AS linked_visit
  FROM filtered_events e ${selector} LIMIT ${eventLimit + 1}
), projected AS MATERIALIZED (
  SELECT fe.linked_visit,fe.session_id,fe.visitor_id${siteNamespaced ? ",fe.site_pk" : ""}${statistics.length || objects ? ",fe.occurred_at,fe.event_id" : ""}${projectedFields.length ? "," + projectedFields.join(",") : ""}
  FROM bounded fe ${input.grain === "visit" ? "WHERE fe.linked_visit IS NOT NULL" : ""}
)${objects?.cte ?? ""}${unitCte}`;
  const aggregateFields = [
    ...dimensionNames,
    ...measures,
    ...meanStates.flatMap(({ sum, count, value }) => [
      `CAST(sum(${value}) AS TEXT) AS ${sum}`,
      `count(${value}) AS ${count}`,
    ]),
    "(SELECT count(*) FROM bounded) AS candidate_count",
    ...malformed.map((f, i) => f + " AS bad" + i),
    ...longValues.map((f, i) => f + " AS len" + i),
  ];
  const aggregateSql = `SELECT ${aggregateFields.join(",")} FROM ${facts}
    ${groupBy.length ? "GROUP BY " + groupBy.join(",") : ""} LIMIT ${MAX_GROUPS + 1}`;
  const aggregateColumns = aggregateFields.map(
    (field) => / AS (\w+)$/i.exec(field)?.[1] ?? field,
  );
  const rawDims = (values: readonly unknown[]) =>
    dimensions.map((d, i) =>
      dimensionValue(
        values[i],
        buckets,
        d.field?.kind === "event" && d.field.field === "occurredAt",
      ),
    );
  const bindings = [
    ...source.bindings,
    ...(targets ? [JSON.stringify(targets)] : []),
    ...(brush ? [brush.fromMs, brush.toMs] : []),
    ...fields.flatMap((f) => f.bindings),
    ...(objects?.bindings ?? []),
  ];
  if (
    enforceSqlBudget &&
    new TextEncoder().encode(`${ctes} ${aggregateSql}`).byteLength >
      D1_MAX_SQL_UTF8_BYTES
  )
    refuseExplore();
  const frequencies = readsFrequencies(input)
    ? eventFrequencies(scalarField(statistics[0]!.field))
    : undefined;
  let raw: Record<string, unknown>[];
  let resultByKey:
    Awaited<ReturnType<typeof readExploreStatistics>>["byKey"] | undefined;
  try {
    if (statistics.length) {
      const result = await readExploreStatistics(
        env,
        {
          ctes,
          aggregateSql,
          aggregateColumns,
          groupBy,
          dimensions: dimensionNames,
          from: rollup ? "stat_units" : facts,
          chronological: rollup
            ? "first_at,unit_id"
            : siteNamespaced
              ? "occurred_at,site_pk,event_id"
              : "occurred_at,event_id",
          ...(frequencies ? { frequencies } : {}),
          values: statisticValues,
          onGroup: (values) => JSON.stringify(rawDims(values)),
        },
        bindings,
        statistics,
        guard,
      );
      raw = result.aggregates;
      resultByKey = result.byKey;
    } else
      raw = await queryD1All<Record<string, unknown>>(
        env,
        `${ctes} ${aggregateSql}`,
        bindings,
      );
  } catch (error) {
    if (error instanceof Error && /integer overflow/i.test(error.message))
      invalid("measures", "numeric_integer_overflow");
    throw error;
  }
  if (raw.some((r) => Number(r.candidate_count) > eventLimit)) refuseExplore();
  if (raw.length > MAX_GROUPS) tooManyGroups(raw.length);
  if (raw.some((r) => fields.some((_, i) => Number(r["bad" + i]) > 0)))
    invalid("fields", "incompatible_or_container_field_type");
  if (
    raw.some((r) =>
      fields.some((_, i) => Number(r["len" + i]) > MAX_VALUE_BYTES),
    )
  )
    refuseExplore();
  const means = new Map<string, Record<string, MeanState>>();
  const rows = raw.map((r) => {
    const values = rawDims(dimensionNames.map((id) => r[id]));
    if (meanStates.length)
      means.set(
        JSON.stringify(values),
        Object.fromEntries(
          meanStates.map(({ id, sum, count }) => [
            id,
            {
              sum: r[sum] == null ? null : String(r[sum]),
              count: Number(r[count]),
            },
          ]),
        ),
      );
    if (
      projection === "site-ranking" &&
      (values[0]?.kind !== "value" ||
        typeof values[0].value !== "string" ||
        !values[0].value)
    )
      invalid("dimensions", "event_site_identity_unavailable");
    return attachExploreStatistics(
      {
        key: JSON.stringify(values),
        dimensions: Object.fromEntries(
          dimensions.map((d, i) => [d.id, values[i]!]),
        ),
        measures: Object.fromEntries(
          input.measures.map((m, i) => {
            const value = r["m" + i];
            if (value === null || value === undefined) return [m.id, null];
            if (
              m.operation === "count" ||
              m.operation === "count_distinct" ||
              m.operation === "count_present"
            )
              return [m.id, Number(value)];
            const decimal = String(value);
            if (
              !/^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(decimal) ||
              !Number.isFinite(Number(decimal))
            )
              invalid("measures", "non_finite_numeric_result");
            return [m.id, decimal];
          }),
        ),
      },
      resultByKey,
    );
  });
  return { rows, candidateCount: Number(raw[0]?.candidate_count ?? 0), means };
}

function canUseHybrid(input: EventExploreQuery): boolean {
  return (
    input.grain === "event" &&
    !input.factBrush &&
    !input.statistics?.length &&
    !input.filters?.root &&
    !input.scopePlan?.requiresRawSource &&
    (!input.scopePreference ||
      input.scopePreference === "auto" ||
      input.scopePreference === "event") &&
    !input.eventTargets &&
    !input.dimensions?.length &&
    !input.interval &&
    !input.perObject &&
    input.measures.length === 1 &&
    input.measures[0]?.operation === "count" &&
    input.measures[0].entity === "event"
  );
}

async function readResultRows(
  env: Env,
  siteId: string,
  input: EventExploreQuery,
  guard: () => void,
): Promise<{ rows: EventExploreRow[]; source: "raw" | "rollup" | "mixed" }> {
  exploreReadRange(input);
  if (canUseHybrid(input)) {
    const [site] = await queryD1All<{ sitePk: number }>(
      env,
      "SELECT site_pk AS sitePk FROM site_identities WHERE site_id = ?",
      [siteId],
    );
    if (!site)
      return {
        rows: [
          {
            key: "[]",
            dimensions: {},
            measures: { [input.measures[0]!.id]: 0 },
          },
        ],
        source: "raw",
      };
    const { facts: limit } = exploreLimits(undefined);
    let result: Awaited<ReturnType<typeof readBoundedEventTotal>>;
    try {
      result = await readBoundedEventTotal(
        analyticsReader(env),
        {
          sitePk: site.sitePk,
          fromMs: input.time.range.startMs,
          toMs: input.time.range.endExclusiveMs,
        },
        limit,
      );
    } catch (error) {
      if (error instanceof Error && /integer overflow/i.test(error.message))
        invalid("measures", "numeric_integer_overflow");
      throw error;
    }
    if (!result)
      refuseExplore({
        resource: "events",
        limit,
        actual: limit + 1,
        atLeast: true,
      });
    return {
      rows: [
        {
          key: "[]",
          dimensions: {},
          measures: { [input.measures[0]!.id]: result.total },
        },
      ],
      source: result.source,
    };
  }
  return { rows: await readRows(env, siteId, input, guard), source: "raw" };
}

/** Count observations over the concrete authorized team snapshot only.
 * No second site list or alternative audience may be supplied. The optional
 * private projection is deliberately a provider call-site choice, not data
 * read from EventExploreQuery or its public parameter schema. */
export async function queryAuthorizedEventExploreFromD1(
  env: Env,
  input: EventExploreQuery,
  execution: EventExploreExecution,
  privateProjection?: InternalEventProjection,
): Promise<TypedQueryProviderResult<EventExploreResult>> {
  const guard = () => guardEventExploreExecution(execution);
  guard();
  const subject = input.context.subject;
  if (
    subject.kind !== "team" ||
    input.context.policy.audience !== "private-dashboard" ||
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
  validateEventExploreInput(checked);
  if (privateProjection === "site-ranking") {
    const [count] = checked.measures;
    if (
      checked.measures.length !== 1 ||
      count?.id === EVENT_SITE_RANKING_COLUMN.id ||
      count?.operation !== "count" ||
      count.entity !== "event"
    )
      invalid("measures", "unsupported_private_event_site_ranking");
    if (
      checked.dimensions?.length ||
      checked.interval ||
      checked.statisticRollup ||
      checked.perObject
    )
      invalid("dimensions", "unsupported_private_event_site_ranking");
    if (checked.comparison)
      invalid("comparison", "unsupported_private_event_site_ranking");
    if (checked.sort?.id !== count?.id || checked.sort?.direction !== "desc")
      invalid("sort", "unsupported_private_event_site_ranking");
    if (
      checked.factBrush ||
      checked.filters?.root ||
      checked.scopePreference === "visitor" ||
      checked.scopePreference === "session" ||
      checked.scopePlan?.scope === "visitor" ||
      checked.scopePlan?.scope === "session"
    )
      invalid("filters", "unsupported_private_event_site_ranking");
  }

  return presentEventExplore(
    env,
    [
      privateProjection === "site-ranking"
        ? "event-explore-team-site-rank-v1"
        : "event-explore-team-v1",
      subject.teamId,
    ],
    siteIds,
    checked,
    guard,
    {
      prepare: (current, reference) => {
        const budget = createTeamExploreFactStatementBudget();
        const currentPlan = planAuthorizedEventCounts(siteIds, current, budget);
        const referencePlan = reference
          ? planReference(() =>
              planAuthorizedEventCounts(siteIds, reference, budget),
            )
          : undefined;
        return async (side) => ({
          rows: await readAuthorizedEventCounts(
            env,
            side,
            side.time === reference?.time ? referencePlan : currentPlan,
            guard,
            privateProjection,
          ),
          source: "raw",
        });
      },
    },
    false,
    privateProjection,
  );
}

/** This authenticated API read is separate from the generic registry and
 * cannot reuse a private-dashboard audience, projection input or site list. */
function prepareScopedApiEventRead(
  env: Env,
  snapshot: SemanticSubjectDomain,
  input: EventExploreQuery & { readonly source: "event" },
  execution: EventExploreExecution,
  projection?: InternalEventProjection | "event-hour",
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
  if (
    projection === "site-ranking" &&
    !canRankScopedSites(snapshot.siteIds.length)
  )
    refuseExplore();
  const [measure] = input.measures;
  if (
    input.source !== "event" ||
    input.grain !== "event" ||
    input.eventTargets?.length !== 1 ||
    input.measures.length !== 1 ||
    measure?.operation !== "count" ||
    measure.entity !== "event" ||
    (projection === "event-hour"
      ? !isTargetedEventHourly(input)
      : Boolean(input.dimensions?.length || input.interval || input.sort)) ||
    input.statistics?.length ||
    input.statisticRollup ||
    input.perObject ||
    input.page ||
    input.comparison ||
    input.factBrush ||
    input.filters?.root ||
    input.scopePlan ||
    input.time.fullHistory ||
    input.time.readRange ||
    input.time.filterRange ||
    input.scopePreference !== "event"
  )
    invalid("query", "unsupported_scoped_event_read");
  const hourBuckets =
    projection === "event-hour"
      ? completeScopedHourlyGrid(input.time)
      : undefined;
  const checked = prepareScopedQuery("explore", input);
  validateEventExploreInput(checked);
  guardEventExplorePresentationCost(
    checked,
    undefined,
    Number(Boolean(projection)),
    hourBuckets?.length ?? 50,
    false,
  );
  const plan = planAuthorizedEventCounts(
    snapshot.siteIds,
    checked,
    createTeamExploreFactStatementBudget(),
  );
  guard();
  return {
    plannedFactStatements: (plan?.shards.length ?? 0) * 2,
    measureId: measure.id,
    hourBuckets,
    read: async () => {
      guard();
      if (!plan) return null;
      const rows = await readAuthorizedEventCounts(
        env,
        checked,
        plan,
        guard,
        projection === "site-ranking" ? projection : undefined,
        hourBuckets,
      );
      guard();
      return rows;
    },
  };
}

export function prepareScopedApiEventCount(
  env: Env,
  snapshot: SemanticSubjectDomain,
  input: EventExploreQuery & { readonly source: "event" },
  execution: EventExploreExecution,
) {
  const { plannedFactStatements, measureId, read } = prepareScopedApiEventRead(
    env,
    snapshot,
    input,
    execution,
  );
  return {
    plannedFactStatements,
    execute: async () => {
      const rows = await read();
      if (!rows) return null;
      const [row] = rows;
      const value = row?.measures[measureId];
      if (
        rows.length !== 1 ||
        row?.key !== "[]" ||
        typeof value !== "number" ||
        !Number.isSafeInteger(value) ||
        value < 0
      )
        throw new AnalyticsProviderDomainError({
          kind: "data-unavailable",
          retryable: false,
        });
      return value;
    },
  };
}

export function prepareScopedApiEventHourly(
  env: Env,
  snapshot: SemanticSubjectDomain,
  input: EventExploreQuery & { readonly source: "event" },
  execution: EventExploreExecution,
) {
  const { plannedFactStatements, hourBuckets, read } =
    prepareScopedApiEventRead(env, snapshot, input, execution, "event-hour");
  const validateTarget = () =>
    assertAuthorizedEventTargetKnown(
      env,
      snapshot.teamId,
      snapshot.siteIds,
      input.eventTargets![0]!,
      () => guardEventExploreExecution(execution),
    );
  const byStart = new Map(hourBuckets!.map((b) => [b.startMs, b]));
  const offset = createCalendarUtcOffsetReader(input.time.reportingTimeZone);
  return {
    plannedFactStatements,
    possibleBuckets: byStart.size,
    validateTarget,
    execute: async () => {
      await validateTarget();
      const raw = await read();
      if (!raw) return null;
      const seen = new Set<number>();
      return raw
        .map((row) => {
          const hour = row.dimensions.hour;
          const bucket =
            hour?.kind === "value" && typeof hour.value === "number"
              ? byStart.get(hour.value)
              : undefined;
          const events = row.measures.events;
          if (
            !bucket ||
            seen.has(bucket.startMs) ||
            typeof events !== "number" ||
            !Number.isSafeInteger(events) ||
            events < 1
          )
            throw new AnalyticsProviderDomainError({
              kind: "data-unavailable",
              retryable: false,
            });
          seen.add(bucket.startMs);
          return {
            bucketStart: new Date(bucket.startMs).toISOString(),
            bucketEndExclusive: new Date(bucket.endExclusiveMs).toISOString(),
            utcOffsetSeconds: offset(bucket.startMs),
            events,
          };
        })
        .sort((a, b) => a.bucketStart.localeCompare(b.bucketStart));
    },
  };
}

export function prepareScopedApiEventSiteRanking(
  env: Env,
  snapshot: SemanticSubjectDomain,
  input: EventExploreQuery & { readonly source: "event" },
  execution: EventExploreExecution,
) {
  const { plannedFactStatements, measureId, read } = prepareScopedApiEventRead(
    env,
    snapshot,
    input,
    execution,
    "site-ranking",
  );
  return {
    plannedFactStatements,
    execute: async () => {
      const raw = await read();
      const rows =
        raw &&
        presentScopedSiteRank(
          raw,
          snapshot.siteIds,
          EVENT_SITE_RANKING_COLUMN.id,
          measureId,
        );
      if (!rows)
        throw new AnalyticsProviderDomainError({
          kind: "data-unavailable",
          retryable: false,
        });
      return rows.map(({ siteId, value }) => ({ siteId, events: value }));
    },
  };
}

function planAuthorizedEventCounts(
  siteIds: readonly string[],
  input: EventExploreQuery,
  budget: TeamExploreFactStatementBudget,
) {
  if (!siteIds.length) return undefined;
  exploreReadRange(input);
  const filters = input.filters ?? EMPTY_FILTER_DOCUMENT;
  if (!scopedFilterMetadata(filters))
    invalid("filters", "scoped_dataset_metadata_required");

  let shards;
  try {
    shards = scopedDatasetsForSites(
      siteIds,
      queryWindow(input.time),
      filters,
      Number(Boolean(input.eventTargets)) +
        (input.factBrush ? 2 : 0) +
        projectedBindingCount(input),
      { maxShards: budget.maxShards, eventTargets: input.eventTargets },
    );
  } catch (error) {
    if (
      error instanceof Error &&
      error.message === "team_dashboard_filter_binding_limit"
    )
      refuseExplore();
    throw error;
  }
  if (shards.length > 1) {
    // Distinct values and order statistics have no additive per-shard state.
    const distinct = input.measures.findIndex(
      (m) => m.operation === "count_distinct",
    );
    if (distinct >= 0)
      invalid(`measures.${distinct}`, "unsupported_sharded_event_measure");
    if (input.statistics?.length)
      invalid("statistics", "unsupported_sharded_event_statistic");
  }
  budget.reserve(shards.length * (filterReadsWholeEntities(filters) ? 3 : 2));
  return { shards };
}

async function readAuthorizedEventCounts(
  env: Env,
  input: EventExploreQuery,
  plan: ReturnType<typeof planAuthorizedEventCounts>,
  guard: () => void,
  projection?: InternalEventProjection,
  hourBuckets?: ReturnType<typeof completeScopedHourlyGrid>,
): Promise<EventExploreRow[]> {
  if (!plan) return [];
  const { shards } = plan;
  const admit = eventReadBudget(
    env,
    input,
    shards.every(({ dataset }) => dataset.readsOnlyEventTargets)
      ? input.eventTargets
      : undefined,
    guard,
  );
  const { facts: limit } = exploreLimits(input.filters);
  let candidates = 0;
  const groups = new Map<string, EventExploreRow>();
  const means = new Map<string, Record<string, MeanState>>();
  for (const { siteIds: chunk, dataset } of shards) {
    guard();
    await admit(chunk);
    const part = await readEventRowsFromSource(
      env,
      input,
      {
        cte: `WITH ${dataset.ctes},
filtered_events AS (SELECT * FROM ${dataset.eventRelation})`,
        bindings: dataset.bindings.map((binding) => binding.value),
      },
      guard,
      true,
      projection,
      hourBuckets,
      true,
    );
    guard();
    candidates += part.candidateCount;
    if (candidates > limit) refuseExplore();
    for (const row of part.rows) {
      const previous = groups.get(row.key);
      const state = part.means.get(row.key) ?? {};
      if (!previous) {
        groups.set(row.key, row);
        means.set(row.key, state);
      } else {
        // A mean of shard means would weight a two-event site like a busy one.
        const merged = Object.fromEntries(
          Object.entries(state).map(([id, next]) => {
            const prior = means.get(row.key)?.[id];
            return [
              id,
              {
                sum: addDecimals(prior?.sum ?? null, next.sum),
                count: (prior?.count ?? 0) + next.count,
              },
            ];
          }),
        );
        means.set(row.key, merged);
        groups.set(row.key, {
          ...previous,
          measures: {
            ...mergeEventMeasures(
              input.measures,
              previous.measures,
              row.measures,
            ),
            ...Object.fromEntries(
              Object.entries(merged).map(([id, { sum, count }]) => [
                id,
                sum === null || count === 0
                  ? null
                  : String(Number(sum) / count),
              ]),
            ),
          },
        });
      }
      if (groups.size > MAX_GROUPS) tooManyGroups(groups.size);
    }
  }
  return [...groups.values()];
}

async function referenceInput(
  env: Env,
  siteIds: readonly string[],
  input: EventExploreQuery,
  guard: () => void,
): Promise<EventExploreQuery | undefined> {
  if (!input.comparison) return undefined;
  const side = prepareScopedQuery("explore", {
    ...input,
    time: input.comparison.referenceTime,
    factBrush: undefined,
    comparison: undefined,
    page: undefined,
  });
  if (
    !siteIds.length ||
    !side.filters?.root ||
    !filterDocumentUsesAdvancedExpressions(side.filters)
  )
    return side;
  const metadata = scopedFilterMetadata(side.filters);
  if (!metadata) invalid("filters", "scoped_dataset_metadata_required");
  const coverage = new Map<string, number>();
  for (const ids of siteIdChunks(siteIds)) {
    guard();
    if (ids.length === 1) {
      const [site] = await queryD1All<{ createdAtSeconds: number }>(
        env,
        "SELECT created_at AS createdAtSeconds FROM sites WHERE id = ?",
        ids,
      );
      if (site && Number.isSafeInteger(site.createdAtSeconds))
        coverage.set(ids[0]!, site.createdAtSeconds * 1000);
    } else {
      const rows = await queryD1All<{
        siteId: string;
        createdAtSeconds: number;
      }>(
        env,
        `SELECT id AS siteId, created_at AS createdAtSeconds FROM sites WHERE id IN (${ids.map(() => "?").join(",")})`,
        ids,
      );
      for (const site of rows) {
        if (Number.isSafeInteger(site.createdAtSeconds))
          coverage.set(site.siteId, site.createdAtSeconds * 1000);
      }
    }
  }
  const time = resolveFilterSqlCoverageTime(metadata.time, siteIds, coverage);
  return {
    ...side,
    time,
    filters: attachScopedFilterMetadata(side.filters, { ...metadata, time }),
  };
}

/** Internal typed provider; transport exposure requires the shared contract review. */
export async function queryEventExploreFromD1(
  env: Env,
  siteId: string,
  input: EventExploreQuery,
  signal?: AbortSignal,
  execution?: EventExploreExecution,
): Promise<TypedQueryProviderResult<EventExploreResult>> {
  const guard = () =>
    guardEventExploreExecution({
      ...execution,
      signal: signal ?? execution?.signal,
    });
  guard();
  if (
    input.context.subject.kind !== "site" ||
    input.context.subject.siteId !== siteId ||
    !input.context.policy.allowedOperations.has("explore")
  ) {
    throw new AnalyticsProviderDomainError({
      kind: "capability-denied",
      capability: "explore",
    });
  }
  validateEventExploreInput(input);
  return presentEventExplore(
    env,
    ["event-explore-v2", siteId],
    [siteId],
    input,
    guard,
    (side) => readResultRows(env, siteId, side, guard),
    canUseHybrid(input),
  );
}

function validateEventExploreInput(input: EventExploreQuery): void {
  const normalized = EventExploreParamsSchema.safeParse({
    eventTargets: input.eventTargets,
    grain: input.grain,
    dimensions: input.dimensions,
    measures: input.measures,
    statistics: input.statistics,
    statisticRollup: input.statisticRollup,
    perObject: input.perObject,
    interval: input.interval,
    sort: input.sort,
    page: input.page
      ? { limit: input.page.limit, cursor: input.page.cursor ?? undefined }
      : undefined,
    ...(input.comparison
      ? {
          comparison: {
            referenceTimeRange: {
              from: new Date(
                input.comparison.referenceTime.range.startMs,
              ).toISOString(),
              to: new Date(
                input.comparison.referenceTime.range.endExclusiveMs,
              ).toISOString(),
              timeZone: input.comparison.referenceTime.reportingTimeZone,
            },
          },
        }
      : {}),
  });
  if (!normalized.success)
    throw new AnalyticsProviderDomainError({
      kind: "invalid-input",
      issues: normalized.error.issues.map((i) => ({
        path: i.path.join("."),
        code: "invalid_event_query",
      })),
    });
  const denied = eventExploreProjectionDenied(input.context, input);
  if (denied)
    throw new AnalyticsProviderDomainError({
      kind: "capability-denied",
      capability: denied,
    });
}

type EventExploreReader = (
  side: EventExploreQuery,
) => Promise<{ rows: EventExploreRow[]; source: "raw" | "rollup" | "mixed" }>;

function guardEventExplorePresentationCost(
  input: EventExploreQuery,
  ref: EventExploreQuery | undefined,
  dimensions: number,
  limit: number,
  usesHybrid: boolean,
) {
  const range = exploreReadRange(input);
  const refRange = ref && planReference(() => exploreReadRange(ref));
  const bucketCount = input.interval
    ? buildTimeBuckets(queryWindow(input.time), input.interval).length
    : 1;
  const refBucketCount =
    ref && ref.interval
      ? buildTimeBuckets(queryWindow(ref.time), ref.interval).length
      : 1;
  const buckets = Math.max(bucketCount, refBucketCount);
  if (buckets > MAX_BUCKETS)
    refuseExplore({
      resource: "buckets",
      limit: MAX_BUCKETS,
      actual: buckets,
    });
  if (
    exceedsQueryCost({
      rangeMs: Math.max(
        input.time.range.endExclusiveMs - input.time.range.startMs,
        ref ? ref.time.range.endExclusiveMs - ref.time.range.startMs : 0,
      ),
      readRangeMs: Math.max(
        range.endExclusiveMs - range.startMs,
        refRange ? refRange.endExclusiveMs - refRange.startMs : 0,
      ),
      metricCount: input.measures.length + (input.statistics?.length ?? 0),
      projectionFields:
        input.measures.length +
        dimensions +
        exploreStatisticFields(input.statistics).length,
      dimensionCardinality: Math.max(1, dimensions * 10),
      eventPayloadComplexity: Math.max(1, projectedPropertyCount(input)),
      pageLimit: limit,
      bucketCount: buckets,
      sideCount: ref ? 2 : 1,
      provider: usesHybrid ? "mixed" : "d1",
      requiresRawSource: !usesHybrid,
    })
  )
    refuseExplore();
}

async function presentEventExplore(
  env: Env,
  identity: readonly string[],
  siteIds: readonly string[],
  input: EventExploreQuery,
  guard: () => void,
  reader:
    | EventExploreReader
    | {
        prepare: (
          current: EventExploreQuery,
          reference?: EventExploreQuery,
        ) => EventExploreReader;
      },
  usesHybrid: boolean,
  privateProjection?: InternalEventProjection,
): Promise<TypedQueryProviderResult<EventExploreResult>> {
  const columns = eventExploreColumns(input);
  if (privateProjection === "site-ranking")
    columns.unshift(EVENT_SITE_RANKING_COLUMN);
  const dimensions =
    (input.dimensions?.length ?? 0) +
    Number(privateProjection === "site-ranking");
  const limit = input.page?.limit ?? 50;
  if (input.page?.cursor && !input.authorizationFingerprint)
    throw new InvalidCursorError("event-explore");
  const ref = await referenceInput(env, siteIds, input, guard);
  guard();
  if (siteIds.length)
    guardEventExplorePresentationCost(
      input,
      ref,
      dimensions,
      limit,
      usesHybrid,
    );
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
    input.time.filterRange,
    input.time.readRange,
    input.time.fullHistory,
    input.scopePreference,
    input.scopePlan?.scope,
    filterFingerprint(
      input.filters ?? EMPTY_FILTER_DOCUMENT,
      analyticsFilterRegistry,
    ),
    input.eventTargets?.map(eventTargetKey).sort(),
    input.grain,
    input.dimensions,
    input.measures,
    ...(input.statistics?.length ? [input.statistics] : []),
    ...(input.statisticRollup ? [input.statisticRollup] : []),
    ...(input.perObject ? [input.perObject] : []),
    input.interval,
    input.sort,
    input.comparison,
    ...(input.factBrush ? [input.factBrush] : []),
  ]);
  const cursor = await decodePageCursor(
    env,
    binding,
    input.page?.cursor,
    "event-explore",
    (v) => {
      if (
        typeof v === "object" &&
        v !== null &&
        "key" in v &&
        typeof v.key === "string" &&
        Object.keys(v).length === 1
      )
        return { key: v.key };
      return null;
    },
  );
  guard();
  const read =
    typeof reader === "function" ? reader : reader.prepare(input, ref);
  const current = await readExplorePages(
    env,
    [binding, siteIds, privateProjection],
    { limit, continued: Boolean(cursor) },
    async () => {
      const groups = await read(input);
      return {
        ...groups,
        rows: orderExploreRows(groups.rows, columns, input.sort),
      };
    },
  );
  guard();
  let { rows } = current;
  if (privateProjection === "site-ranking") {
    // The whole merged group set, before presentation or paging. Keep public and
    // private ties identical even when lexical ID order differs from JSON row keys.
    const ranked = presentScopedSiteRank(
      rows,
      siteIds,
      EVENT_SITE_RANKING_COLUMN.id,
      input.measures[0]!.id,
    );
    if (!ranked)
      throw new AnalyticsProviderDomainError({
        kind: "data-unavailable",
        retryable: false,
      });
    const bySite = new Map(
      rows.map((row) => {
        const key = row.dimensions.site;
        return [key?.kind === "value" ? key.value : null, row] as const;
      }),
    );
    rows = ranked.map(({ siteId }) => bySite.get(siteId)!);
  }
  const start = cursor ? rows.findIndex((r) => r.key === cursor.key) + 1 : 0;
  if (cursor && !start) throw new InvalidCursorError("event-explore");
  const page = rows.slice(start, start + limit);
  const hasMore = start + page.length < rows.length;
  const reference = input.comparison?.referenceTime;
  if (reference && hasMore)
    refuseExplore({
      resource: "comparedGroups",
      limit,
      actual: rows.length,
    });
  if (hasMore && !input.authorizationFingerprint)
    invalid("page", "authorization_fingerprint_required");
  let comparison: EventExploreResult["comparison"];
  let resultSource = current.source;
  if (reference && ref) {
    guard();
    const referenceResult = await readReference(() =>
      read({
        ...ref,
        statistics: pinExploreStatisticEdges(ref.statistics, current.rows),
      }),
    );
    guard();
    const refRows = orderExploreRows(referenceResult.rows, columns, input.sort);
    if (refRows.length > limit)
      refuseExplore({
        resource: "comparedGroups",
        limit,
        actual: refRows.length,
        reference: true,
      });
    comparison = { referenceTime: reference, rows: refRows };
    if (referenceResult.source !== resultSource) resultSource = "mixed";
  }
  return {
    source: resultSource,
    value: {
      columns,
      rows: page,
      pagination: {
        limit,
        returned: page.length,
        hasMore,
        nextCursor:
          hasMore && page.length
            ? await encodePageCursor(env, binding, { key: page.at(-1)!.key })
            : null,
      },
      ...(comparison ? { comparison } : {}),
    },
  };
}
