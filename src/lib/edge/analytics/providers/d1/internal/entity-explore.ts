import {
  AGGREGATE_OPERATORS,
  calculateArithmetic,
} from "@/lib/analytics/calculation";
import { D1_MAX_SQL_UTF8_BYTES } from "@/lib/db";
import { AnalyticsProviderDomainError } from "@/lib/edge/analytics/application/errors";
import {
  entityExploreProjectionDenied,
  type EventExploreExecution,
  guardEventExploreExecution,
} from "@/lib/edge/analytics/application/event-explore-policy";
import type { TypedQueryProviderResult } from "@/lib/edge/analytics/application/provider-registry";
import {
  EMPTY_FILTER_DOCUMENT,
  scopedFilterMetadata,
} from "@/lib/edge/analytics/contract";
import {
  type EntityExploreQuery,
  entityExploreScope,
  type ExploreResult,
  type ExploreRow,
  ExploreSessionParamsSchema,
  ExploreVisitorParamsSchema,
  isEntityTimeField,
} from "@/lib/edge/analytics/contract/operations/explore";
import {
  type ExploreStatistic,
  exploreStatisticFields,
} from "@/lib/edge/analytics/contract/operations/explore-statistics";
import type { Env } from "@/lib/edge/types";

import {
  buildTimeBuckets,
  buildVisitSourceCteForSites,
  queryD1All,
  timeBucketCase,
  timeBucketTimestamp,
  visitSourceBindingsForSites,
} from "./core";
import {
  countExploreVisits,
  measureExploreEvents,
} from "./explore-shared-reads";
import {
  attachExploreStatistics,
  MAX_GROUPED_VISITS,
  numericStatisticSql,
  readExploreStatistics,
  supportsFrequencyProjection,
} from "./explore-statistics";
import {
  createTeamExploreFactStatementBudget,
  scopedDatasetsForSites,
  siteIdChunks,
  type TeamExploreFactStatementBudget,
} from "./team";
import {
  boundedReadRange,
  expensive,
  invalid,
  MAX_GROUPS,
  MAX_PAYLOAD_BYTES,
  MAX_PAYLOAD_NODES,
  MAX_VALUE_BYTES,
  MAX_VISITS,
  numeric,
  presentVisitExplore,
  projectedName,
  VALID_VISIT_DURATION,
  windowFor,
  wireRange,
} from "./visit-explore";

/** Columns an entity takes from its first Visit; exitPage takes the last. */
const CONTEXT_COLUMNS = {
  entryPage: "pathname",
  hostname: "hostname",
  referrerHost: "referrer_host",
  utmSource: "utm_source",
  utmMedium: "utm_medium",
  utmCampaign: "utm_campaign",
  country: "country",
  region: "region",
  city: "city",
  browser: "browser",
  os: "os",
  deviceType: "device_type",
} as const;
/** Values of one assembled entity, before any grouping. */
const ENTITY_VALUE_SQL = {
  views: "e.views",
  sessions: "e.sessions",
  events: "e.events",
  durationMs: "e.duration_ms",
  activeSpanMs: "e.last_started-e.first_started",
  bounces: "CASE WHEN e.views=1 THEN 1 ELSE 0 END",
} as const;
type EntityValue = keyof typeof ENTITY_VALUE_SQL;
type EntityStatistic = ExploreStatistic<{ readonly field: EntityValue }>;
/** How one requested measure is finished from the merged atoms. */
type EntityOutput = { readonly id: string } & (
  | { readonly from: "entities" }
  | { readonly from: "known"; readonly count: string }
  | { readonly from: "atom"; readonly atom: string; readonly count: boolean }
  | { readonly from: "ratio"; readonly over: string; readonly count: string }
);
type EntityDimension = NonNullable<
  EntityExploreQuery["dimensions"]
>[number]["field"]["field"];

function dimensionSql(field: EntityDimension): string {
  switch (field) {
    case "startedAt":
    case "firstSeenAt":
      return "e.first_started";
    case "lastSeenAt":
      return "e.last_started";
    case "site":
      return "e.site_id";
    default:
      return `e.${field}`;
  }
}

/** Each requested figure as sums, extrema and counts that disjoint site
 * shards can merge exactly. Averages and ratios are finished after merging. */
function atomsFor(input: EntityExploreQuery) {
  const atoms = new Map<
    string,
    { readonly value: EntityValue; readonly reduce: "sum" | "min" | "max" }
  >();
  const add = (value: EntityValue, reduce: "sum" | "min" | "max") => {
    const id = `${reduce}_${value}`;
    atoms.set(id, { value, reduce });
    return id;
  };
  const entities = input.source === "session" ? "sessions" : "visitors";
  const outputs = input.measures.map((m): EntityOutput => {
    if (m.operation === "metric") {
      if (m.metric === entities) return { id: m.id, from: "entities" };
      if (m.metric === "bounceRate" || m.metric === "viewsPerSession")
        return {
          id: m.id,
          from: "ratio",
          over: add(m.metric === "bounceRate" ? "bounces" : "views", "sum"),
          count: "entities",
        };
      return {
        id: m.id,
        from: "atom",
        atom: add(m.metric as "views" | "sessions" | "bounces", "sum"),
        count: true,
      };
    }
    const field = m.field.field;
    if (m.operation === "count_present") {
      add(field, "sum");
      return { id: m.id, from: "known", count: `n_${field}` };
    }
    if (m.operation === "avg")
      return {
        id: m.id,
        from: "ratio",
        over: add(field, "sum"),
        count: `n_${field}`,
      };
    return {
      id: m.id,
      from: "atom",
      atom: add(field, m.operation),
      count: false,
    };
  });
  return { atoms, outputs };
}

function planEntities(
  siteIds: readonly string[],
  input: EntityExploreQuery,
  budget: TeamExploreFactStatementBudget,
) {
  if (!siteIds.length) return undefined;
  const range = boundedReadRange(input);
  const window = windowFor(input.time);
  const filters = input.filters ?? EMPTY_FILTER_DOCUMENT;
  const { atoms, outputs } = atomsFor(input);
  const statistics: readonly EntityStatistic[] = input.statistics ?? [];
  const values = new Set<EntityValue>([
    ...[...atoms.values()].map(({ value }) => value),
    ...exploreStatisticFields<{ readonly field: EntityValue }>(statistics).map(
      ({ field }) => field,
    ),
  ]);
  const countsEvents = values.has("events");
  const scoped = Boolean(filters.root) || countsEvents;
  if (scoped && !scopedFilterMetadata(filters))
    invalid("filters", "scoped_dataset_metadata_required");
  const width = window.endExclusiveMs - window.startMs;
  if (
    (input.interval === "minute" && width > MAX_GROUPS * 60_000) ||
    (input.interval === "hour" && width > MAX_GROUPS * 3_600_000)
  )
    expensive();
  const buckets = input.interval
    ? buildTimeBuckets(window, input.interval)
    : undefined;
  if (buckets && (!buckets.length || buckets.length > MAX_GROUPS)) expensive();
  let shards;
  try {
    shards = scoped
      ? scopedDatasetsForSites(siteIds, window, filters, 0, {
          visitReportOnly: !countsEvents,
          maxShards: budget.maxShards,
        })
      : siteIdChunks(siteIds, 0, budget.maxShards).map((chunk) => ({
          siteIds: chunk,
          dataset: null,
        }));
  } catch (error) {
    if (
      error instanceof Error &&
      error.message === "team_dashboard_filter_binding_limit"
    )
      expensive();
    throw error;
  }
  // An order statistic has no additive per-shard state.
  if (shards.length > 1 && statistics.length)
    invalid("statistics", "unsupported_sharded_visit_statistic");
  const readsEvents = (shard: (typeof shards)[number]) =>
    countsEvents || Boolean(shard.dataset?.visitReadsEventFacts);
  budget.reserve(
    shards.reduce((total, shard) => total + (readsEvents(shard) ? 3 : 2), 0),
  );
  return {
    range,
    window,
    atoms,
    outputs,
    values,
    countsEvents,
    buckets,
    shards,
    readsEvents,
  };
}

/** Assembles `projected` entities without ranking the visits of each. Its
 * first visit is the one with the lowest key: next to a single min(), SQLite
 * takes the plain columns from that row. */
function compactEntitiesSql(
  source: string,
  key: "session_id" | "visitor_id",
  values: ReadonlySet<EntityValue>,
  contextFields: readonly (keyof typeof CONTEXT_COLUMNS)[],
  projected: readonly string[],
  visitLimit: number,
): string {
  const context = contextFields.map(
    (field) => `q.${CONTEXT_COLUMNS[field]} AS ${field}`,
  );
  return `
      WITH ${source},
      qualified AS NOT MATERIALIZED (
        SELECT q.site_pk,q.site_id,q.visit_id,q.session_id,q.visitor_id,
          q.started_at,${VALID_VISIT_DURATION} AS explore_duration${contextFields.map((field) => `,q.${CONTEXT_COLUMNS[field]}`).join("")}
        FROM visit_source q LIMIT ${visitLimit + 1}
      ),
      entities AS MATERIALIZED (
        SELECT ${[
          `q.${key} AS entity_id`,
          "count(*) AS views",
          ...(values.has("durationMs")
            ? ["SUM(q.explore_duration) AS duration_ms"]
            : []),
          ...(values.has("sessions")
            ? [
                "count(DISTINCT CASE WHEN trim(coalesce(q.session_id,''))<>'' THEN q.session_id END) AS sessions",
              ]
            : []),
          ...(context.length
            ? [
                "min(printf('%015d',q.started_at)||q.visit_id) AS first_visit",
                ...context,
              ]
            : [
                "MIN(q.site_id) AS site_id",
                "MIN(q.started_at) AS first_started",
                "MAX(q.started_at) AS last_started",
              ]),
        ].join(",")}
        FROM qualified q GROUP BY q.site_pk,q.${key}
      ),
      projected AS NOT MATERIALIZED (
        SELECT ${projected.join(",")} FROM entities e
        WHERE trim(coalesce(e.entity_id,''))<>''
      )`;
}

async function readEntities(
  env: Env,
  input: EntityExploreQuery,
  plan: ReturnType<typeof planEntities>,
  guard: () => void,
): Promise<ExploreRow[]> {
  if (!plan) return [];
  const { range, window, atoms, outputs, values, buckets } = plan;
  // A compared window counts into the current one's edges, set after planning.
  const statistics: readonly EntityStatistic[] = input.statistics ?? [];
  const frequencies =
    input.canvasGroups &&
    input.context.policy.audience === "private-dashboard" &&
    !input.filters?.root &&
    !plan.countsEvents &&
    !input.measures.length &&
    (input.dimensions?.length ?? 0) <= 1 &&
    statistics.length === 1 &&
    supportsFrequencyProjection(statistics);
  const visitLimit = frequencies ? MAX_GROUPED_VISITS : MAX_VISITS;
  const key = input.source === "session" ? "session_id" : "visitor_id";
  const dims = input.dimensions ?? [];
  const names = dims.map((_, i) => `d${i}`);
  const contextFields = [
    ...new Set(
      dims.flatMap(({ field }) =>
        Object.hasOwn(CONTEXT_COLUMNS, field.field)
          ? [field.field as keyof typeof CONTEXT_COLUMNS]
          : [],
      ),
    ),
  ];
  const usesExit = dims.some(({ field }) => field.field === "exitPage");
  const columns = [
    ...new Set([
      ...contextFields.map((field) => CONTEXT_COLUMNS[field]),
      ...(usesExit ? ["pathname"] : []),
    ]),
  ];
  // One pass over the visits leaves an entity in each row, unless something
  // needs its last visit beside the first.
  const compact =
    frequencies &&
    !usesExit &&
    !(contextFields.length && values.has("activeSpanMs"));
  const projected = [
    ...dims.map(({ field }, i) => {
      const value = dimensionSql(field.field);
      return `${
        buckets && isEntityTimeField(field.field)
          ? timeBucketCase(buckets, value, { compactUniform: true }).sql
          : value
      } AS d${i}`;
    }),
    ...[...values].map((value) => `${ENTITY_VALUE_SQL[value]} AS v_${value}`),
    ...(compact ? [] : ["e.first_started", "e.entity_id"]),
  ];
  const averaged = new Set(
    outputs.flatMap((output) =>
      output.from === "known" ||
      (output.from === "ratio" && output.count !== "entities")
        ? [output.count]
        : [],
    ),
  );
  const dimLimits = dims.flatMap(({ field }, i) =>
    isEntityTimeField(field.field)
      ? []
      : [`MAX(length(CAST(d${i} AS BLOB))) AS bytes_d${i}`],
  );
  const aggregates = [
    ...names,
    ...dimLimits,
    "count(*) AS entities",
    ...[...atoms].map(
      ([id, { value, reduce }]) =>
        `${
          reduce === "sum"
            ? `CASE WHEN count(v_${value})>0 THEN TOTAL(v_${value}) END`
            : `${AGGREGATE_OPERATORS[reduce]}(v_${value})`
        } AS ${id}`,
    ),
    ...[...averaged].map((name) => `count(v_${name.slice(2)}) AS ${name}`),
    "(SELECT count(*) FROM qualified) AS candidate_count",
  ];
  const groupBy = names.length ? `GROUP BY ${names.join(",")}` : "";
  const decode = (raw: unknown, i: number): ExploreRow["dimensions"][string] =>
    raw == null
      ? { kind: "null" }
      : buckets &&
          typeof raw === "number" &&
          isEntityTimeField(dims[i]!.field.field)
        ? { kind: "value", value: timeBucketTimestamp(buckets, raw) }
        : typeof raw === "string"
          ? { kind: "value", value: raw }
          : invalid("dimensions", "invalid_dimension_value");

  type Group = {
    dimensions: ExploreRow["dimensions"];
    entities: number;
    values: Record<string, number | null>;
  };
  const groups = new Map<string, Group>();
  let statisticsByKey:
    Awaited<ReturnType<typeof readExploreStatistics>>["byKey"] | undefined;
  let visits = 0,
    events = 0,
    nodes = 0,
    bytes = 0,
    candidates = 0;
  for (const shard of plan.shards) {
    const { siteIds: chunk, dataset } = shard;
    guard();
    const count = await countExploreVisits(env, chunk, range, visitLimit);
    guard();
    if (count === undefined || (visits += count) > visitLimit) expensive();
    if (plan.readsEvents(shard)) {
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
    const order = `PARTITION BY site_pk,${key} ORDER BY started_at`;
    const rank = `, ROW_NUMBER() OVER (${order},visit_id) AS first_rank,
          ROW_NUMBER() OVER (${order} DESC,visit_id DESC) AS last_rank`;
    const source = dataset?.ctes ?? buildVisitSourceCteForSites(chunk.length);
    const ctes = compact
      ? compactEntitiesSql(
          source,
          key,
          values,
          contextFields,
          projected,
          visitLimit,
        )
      : `
      WITH ${source},
      qualified AS MATERIALIZED (
        SELECT q.site_pk,q.site_id,q.visit_id,q.session_id,q.visitor_id,
          q.started_at,${VALID_VISIT_DURATION} AS explore_duration${columns.map((c) => `,q.${c}`).join("")}
        FROM ${dataset?.visitRelation ?? "visit_source"} q LIMIT ${visitLimit + 1}
      ),
      ranked AS (
        SELECT q.*${rank}
        FROM qualified q WHERE trim(coalesce(${key},''))<>''
      ),${
        plan.countsEvents
          ? `
      entity_events AS MATERIALIZED (
        SELECT site_pk,${key} AS entity_id,count(*) AS n
        FROM ${dataset!.eventRelation} WHERE trim(coalesce(${key},''))<>''
        GROUP BY site_pk,${key}
      ),`
          : ""
      }
      entities AS MATERIALIZED (
        SELECT r.site_pk,r.${key} AS entity_id,MIN(r.site_id) AS site_id,
          MIN(r.started_at) AS first_started,MAX(r.started_at) AS last_started,
          count(*) AS views,SUM(r.explore_duration) AS duration_ms,
          count(DISTINCT CASE WHEN trim(coalesce(r.session_id,''))<>'' THEN r.session_id END) AS sessions${contextFields
            .map(
              (field) =>
                `,\n          MAX(CASE WHEN r.first_rank=1 THEN r.${CONTEXT_COLUMNS[field]} END) AS ${field}`,
            )
            .join("")}${
            usesExit
              ? ",\n          MAX(CASE WHEN r.last_rank=1 THEN r.pathname END) AS exitPage"
              : ""
          }${
            plan.countsEvents
              ? ",\n          coalesce((SELECT n FROM entity_events x WHERE x.site_pk=r.site_pk AND x.entity_id=r." +
                key +
                "),0) AS events"
              : ""
          }
        FROM ranked r GROUP BY r.site_pk,r.${key}
      ),
      projected AS MATERIALIZED (
        SELECT ${projected.join(",")} FROM entities e
      )`;
    const aggregate = compact
      ? `SELECT ${[
          ...names,
          ...dimLimits.map(projectedName),
          "entities",
          "(SELECT sum(views) FROM entities) AS candidate_count",
        ].join(
          ",",
        )} FROM stats_groups${names.length ? ` ORDER BY ${names.join(",")}` : ""} LIMIT ${MAX_GROUPS + 1}`
      : `SELECT ${aggregates.join(",")} FROM projected ${groupBy} LIMIT ${MAX_GROUPS + 1}`;
    const bindings = dataset
      ? dataset.bindings.map((binding) => binding.value)
      : visitSourceBindingsForSites(chunk, window);
    if (
      new TextEncoder().encode(ctes + aggregate).byteLength >
      D1_MAX_SQL_UTF8_BYTES
    )
      expensive();
    let raw: Record<string, unknown>[];
    if (statistics.length) {
      const sample = ({ field }: { readonly field: EntityValue }) =>
        numericStatisticSql(`v_${field}`);
      const read = await readExploreStatistics(
        env,
        {
          ctes,
          aggregateSql: aggregate,
          aggregateColumns: aggregates.map(projectedName),
          dimensions: names,
          groupBy: names,
          from: "projected",
          chronological: "first_started,entity_id",
          ...(frequencies
            ? {
                frequencies: {
                  value: `v_${statistics[0]!.field.field}`,
                  ...(compact
                    ? {
                        totals: [
                          ...dimLimits,
                          "coalesce(sum(occurrences),0) AS entities",
                        ],
                      }
                    : {}),
                },
              }
            : {}),
          values: statistics.map((stat): [string, string?] =>
            stat.operation === "weighted_avg"
              ? [sample(stat.field), sample(stat.weight)]
              : stat.operation === "histogram_2d"
                ? [sample(stat.field), sample(stat.y)]
                : [sample(stat.field)],
          ),
          onGroup: (cells) => JSON.stringify(cells.map(decode)),
        },
        bindings,
        statistics,
        guard,
      );
      raw = read.aggregates;
      statisticsByKey = read.byKey;
    } else
      raw = await queryD1All<Record<string, unknown>>(
        env,
        `${ctes} ${aggregate}`,
        bindings,
      );
    guard();
    candidates += Number(raw[0]?.candidate_count ?? 0);
    if (
      raw.length > MAX_GROUPS ||
      candidates > visitLimit ||
      raw.some((row) =>
        names.some((name) => Number(row[`bytes_${name}`]) > MAX_VALUE_BYTES),
      )
    )
      expensive();
    for (const row of raw) {
      const dimensions: ExploreRow["dimensions"] = Object.fromEntries(
        dims.map(({ id }, i) => [id, decode(row[`d${i}`], i)]),
      );
      const groupKey = JSON.stringify(dims.map(({ id }) => dimensions[id]));
      const group = groups.get(groupKey) ?? {
        dimensions,
        entities: 0,
        values: {},
      };
      groups.set(groupKey, group);
      if (groups.size > MAX_GROUPS) expensive();
      group.entities += numeric(row.entities, true) ?? 0;
      const merge = (id: string, reduce: "sum" | "min" | "max") => {
        const next = numeric(row[id]);
        const prior = group.values[id] ?? null;
        group.values[id] =
          prior === null || next === null
            ? (prior ?? next)
            : reduce === "sum"
              ? numeric(prior + next)
              : Math[reduce](prior, next);
      };
      for (const [id, { reduce }] of atoms) merge(id, reduce);
      for (const id of averaged) merge(id, "sum");
    }
  }
  return [...groups].map(([groupKey, group]) =>
    attachExploreStatistics(
      {
        key: groupKey,
        dimensions: group.dimensions,
        measures: Object.fromEntries(
          outputs.map((output) => {
            if (output.from === "entities") return [output.id, group.entities];
            if (output.from === "known")
              return [output.id, group.values[output.count] ?? 0];
            if (output.from === "ratio") {
              const count =
                output.count === "entities"
                  ? group.entities
                  : (group.values[output.count] ?? 0);
              const total = group.values[output.over] ?? null;
              return [
                output.id,
                total === null || !count
                  ? null
                  : numeric(calculateArithmetic("div", total, count)),
              ];
            }
            const value = group.values[output.atom] ?? null;
            return [output.id, output.count ? (value ?? 0) : value];
          }),
        ),
      },
      statisticsByKey,
    ),
  );
}

/** One set-based reader for a site, a chosen set or a team. Sessions and
 * Visitors are assembled inside each site before anything is grouped. */
export async function queryEntityExploreFromD1(
  env: Env,
  input: EntityExploreQuery,
  execution: EventExploreExecution,
): Promise<TypedQueryProviderResult<ExploreResult>> {
  const guard = () => guardEventExploreExecution(execution);
  guard();
  const { subject, policy } = input.context;
  if (!policy.allowedOperations.has("explore"))
    throw new AnalyticsProviderDomainError({
      kind: "capability-denied",
      capability: "explore",
    });
  const siteIds =
    subject.kind === "site"
      ? [subject.siteId]
      : [...new Set(subject.authorizedSiteIds)].sort();
  validateEntityExplore(input);
  return presentVisitExplore(
    env,
    [
      `${input.source}-explore-v1`,
      subject.kind === "site" ? subject.siteId : subject.teamId,
    ],
    siteIds,
    input,
    guard,
    {
      prepare: (
        current: EntityExploreQuery,
        reference?: EntityExploreQuery,
      ) => {
        const budget = createTeamExploreFactStatementBudget();
        const plan = planEntities(siteIds, current, budget);
        const referencePlan = reference
          ? planEntities(siteIds, reference, budget)
          : undefined;
        return (side: EntityExploreQuery) =>
          readEntities(
            env,
            side,
            side.time === reference?.time ? referencePlan : plan,
            guard,
          );
      },
    },
  );
}

function validateEntityExplore(input: EntityExploreQuery): void {
  const schema =
    input.source === "session"
      ? ExploreSessionParamsSchema
      : ExploreVisitorParamsSchema;
  const parsed = schema.safeParse({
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
  if (!parsed.success)
    throw new AnalyticsProviderDomainError({
      kind: "invalid-input",
      issues: parsed.error.issues.map((issue) => ({
        path: issue.path.join("."),
        code: "invalid_entity_query",
      })),
    });
  const scope = input.scopePreference ?? "auto";
  if (
    entityExploreScope(input.source, scope) === null ||
    (input.filters?.root && scope === "auto")
  )
    invalid("scope", "scope_narrower_than_rows");
  const denied = entityExploreProjectionDenied(input.context, input);
  if (denied)
    throw new AnalyticsProviderDomainError({
      kind: "capability-denied",
      capability: denied,
    });
}
