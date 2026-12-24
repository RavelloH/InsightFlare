import { SYSTEM_EVENT_IDS } from "@insightflare/sdk-core/protocol";

import {
  buildAdPlatformSqlExpression,
  buildTrafficChannelSqlExpression,
} from "@/lib/analytics/traffic-channel-rules";
import {
  ATTRIBUTION_MODELS,
  type AttributionCounting,
  type AttributionDimension,
  type AttributionModel,
  type AttributionReport,
  type AttributionValueCredits,
  buildAttributionReport,
} from "@/lib/attribution/report";
import type { EventTargetInput } from "@/lib/edge/analytics/contract/event-identity";
import { SITE_PK_FROM_SITE_ID_SQL } from "@/lib/edge/sites/identity-sql";
import type { Env } from "@/lib/edge/types";
import type { RevenueReporting } from "@/lib/revenue/report";

import type { FilterDocument, QueryWindow } from "./core";
import {
  buildEventFilteredSourceCte,
  EVENT_SESSION_ID_SQL,
  EVENT_VISITOR_ID_SQL,
  queryD1All,
} from "./core";
import { buildTimeBuckets, timeBucketCase } from "./core-time";
import type { Interval } from "./core-types";
import { baseGoalDataset } from "./goal-timeseries";
import { queryOverviewAggregate } from "./overview";
import {
  convertedSql,
  countsVisitors,
  isFiltered,
  matchingOrders,
  ORDER_VISIT_SQL,
  orderRefundsSql,
  property,
  rateJoin,
  RATES_CTE,
  type RevenueConversion,
} from "./revenue-report";
import { compileMarkedObservationSource } from "./scoped-dataset";

const DAY_MS = 86_400_000;

type Binding = string | number | null;
/** The bucket of the time in this column. */
type BucketSql = (column: string) => string;

/**
 * The start of a statement that ends with `attribution_conversions`: one row
 * per conversion, or per `weight` equal ones. `anchor_at` is the visit that
 * converted, if it is known, so a payment that arrives days later does not
 * count the sessions in between.
 */
interface ConversionSource {
  readonly cte: string;
  readonly bindings: readonly Binding[];
}

function orderConversions(
  siteId: string,
  window: QueryWindow,
  filters: FilterDocument,
  renewals: boolean,
  conversion: RevenueConversion | null,
): ConversionSource {
  const matches = isFiltered(filters)
    ? matchingOrders(siteId, window, filters)
    : null;
  const currency = property("ce", "currency");
  const amount = property("ce", "amountMinor");
  // Orders without a rate keep their own currency.
  const converted = (own: string, other: string) =>
    conversion
      ? `CASE WHEN x.factor IS NULL THEN ${own} ELSE ${other} END`
      : own;
  return {
    cte: `${matches ? `${matches.cte},` : "WITH"}
${conversion ? `${RATES_CTE},` : ""}
attribution_conversions AS MATERIALIZED (
  SELECT ce.event_pk AS id, ce.site_pk,
    COALESCE(NULLIF(${EVENT_VISITOR_ID_SQL}, ''), CASE WHEN ce.visit_id IS NULL THEN (
      SELECT owner.visitor_id FROM visits owner
      WHERE owner.site_pk = ce.site_pk AND owner.session_id = NULLIF(ce.session_id, '')
      ORDER BY owner.started_at, owner.rowid LIMIT 1) END, '') AS visitor_id,
    ${EVENT_SESSION_ID_SQL} AS session_id,
    COALESCE(v.started_at, ce.occurred_at) AS anchor_at, ce.occurred_at,
    1 AS weight, ${converted(currency, "?")} AS currency,
    ${converted(amount, convertedSql(amount))} AS amount,
    ${converted(
      orderRefundsSql(property("r", "amountMinor")),
      orderRefundsSql(convertedSql(property("r", "amountMinor"))),
    )} AS refunded
  FROM events ce ${ORDER_VISIT_SQL}
  ${conversion ? rateJoin(currency, "ce.occurred_at", amount) : ""}
  WHERE ce.site_pk = ${SITE_PK_FROM_SITE_ID_SQL}
    AND ce.event_name_id = ${SYSTEM_EVENT_IDS["@purchase"]}
    AND ce.occurred_at >= ? AND ce.occurred_at < ?
    ${matches ? "AND ce.event_id IN (SELECT event_id FROM revenue_matches)" : ""}
    ${renewals ? "" : `AND COALESCE(${property("ce", "kind")}, '') != 'renewal'`}
)`,
    bindings: [
      ...(matches?.bindings ?? []),
      ...(conversion ? [conversion.factors, conversion.currency] : []),
      siteId,
      window.startMs,
      window.endExclusiveMs,
    ],
  };
}

/**
 * The observations that count, by visitor. Without a visitor, none does.
 *
 * Conversions of one session have the same touches, so `every` keeps one row
 * for each session and bucket, with their number and their average time. The
 * touches of thousands of views by one visitor would not be affordable.
 */
function visitorConversions(
  observations: string,
  counting: AttributionCounting,
  bucketSql: BucketSql,
): string {
  const session = "s.visitor_id, COALESCE(s.session_id, '')";
  const group = {
    visitor: "s.visitor_id",
    session,
    every: `${session}, ${bucketSql("s.observed_at")}`,
  }[counting];
  const every = counting === "every";
  return `
attribution_conversions AS MATERIALIZED (
  SELECT row_number() OVER () AS id, o.site_pk, o.visitor_id, o.session_id,
    COALESCE((SELECT v.started_at FROM visits v
      WHERE v.visit_id = o.visit_id AND v.site_pk = o.site_pk), o.observed_at) AS anchor_at,
    o.occurred_at, o.weight, NULL AS currency, 0 AS amount, 0 AS refunded
  FROM (
    SELECT s.*,
      ${every ? `CAST(avg(s.observed_at) OVER (PARTITION BY ${group}) AS INTEGER)` : "s.observed_at"} AS occurred_at,
      ${every ? `count(*) OVER (PARTITION BY ${group})` : "1"} AS weight,
      row_number() OVER (
        PARTITION BY ${group} ORDER BY s.observed_at, s.session_id
      ) AS observation
    FROM (${observations}) s
    WHERE COALESCE(s.visitor_id, '') != ''
  ) o
  WHERE o.observation = 1
)`;
}

function eventConversions(
  siteId: string,
  window: QueryWindow,
  filters: FilterDocument,
  target: EventTargetInput,
  counting: AttributionCounting,
  bucketSql: BucketSql,
): ConversionSource {
  const source = buildEventFilteredSourceCte(siteId, window, filters, target);
  return {
    cte: `${source.cte},${visitorConversions(
      `SELECT site_pk, visit_id, visitor_id, session_id, occurred_at AS observed_at
      FROM filtered_events`,
      counting,
      bucketSql,
    )}`,
    bindings: source.bindings,
  };
}

function pageConversions(
  siteId: string,
  window: QueryWindow,
  filters: FilterDocument,
  path: string,
  counting: AttributionCounting,
  bucketSql: BucketSql,
): ConversionSource {
  const dataset = baseGoalDataset(siteId, window, filters);
  return {
    cte: `WITH ${dataset.ctes.trim()},${visitorConversions(
      `SELECT site_pk, visit_id, visitor_id, session_id, started_at AS observed_at
      FROM ${dataset.visitRelation} WHERE pathname = ?`,
      counting,
      bucketSql,
    )}`,
    bindings: [...dataset.bindings.map(({ value }) => value), path],
  };
}

function goalConversions(
  siteId: string,
  window: QueryWindow,
  filters: FilterDocument,
  goalFilter: FilterDocument,
  counting: AttributionCounting,
  bucketSql: BucketSql,
): ConversionSource {
  const dataset = baseGoalDataset(siteId, window, filters);
  const goal = compileMarkedObservationSource(dataset, goalFilter, true, true);
  return {
    cte: `WITH ${dataset.ctes.trim()},
${goal.cte},${visitorConversions(
      // An event also has the values of its visit, which must not count twice.
      counting === "every"
        ? `SELECT * FROM (
        SELECT g.*, max(g.is_visit) OVER (PARTITION BY g.visit_id) AS has_visit
        FROM source_observations g WHERE g.is_goal = 1
      ) WHERE is_visit = 1 OR has_visit = 0 OR visit_id IS NULL`
        : `SELECT site_pk, visit_id, visitor_id, session_id, observed_at
      FROM source_observations WHERE is_goal = 1`,
      counting,
      bucketSql,
    )}`,
    bindings: [...dataset.bindings, ...goal.bindings].map(({ value }) => value),
  };
}

const DIMENSION_SQL: Readonly<Record<AttributionDimension, string>> = {
  channel: buildTrafficChannelSqlExpression("e."),
  referrer: "TRIM(COALESCE(e.referrer_host, ''))",
  platform: buildAdPlatformSqlExpression("e."),
  landing: "e.pathname",
  campaign: "TRIM(COALESCE(e.utm_campaign, ''))",
  source: "TRIM(COALESCE(e.utm_source, ''))",
  medium: "TRIM(COALESCE(e.utm_medium, ''))",
  term: "TRIM(COALESCE(e.utm_term, ''))",
  content: "TRIM(COALESCE(e.utm_content, ''))",
  country: "TRIM(COALESCE(e.country, ''))",
  device: "TRIM(COALESCE(e.device_type, ''))",
};

const CONVERSION_COLUMNS = [
  "id",
  "site_pk",
  "visitor_id",
  "session_id",
  "anchor_at",
  "occurred_at",
  "weight",
  "currency",
  "amount",
  "refunded",
];
const conversionColumns = (alias: string) =>
  CONVERSION_COLUMNS.map((column) => `${alias}.${column}`).join(", ");

/**
 * How many visits before a conversion are searched for touches, if a visitor
 * can convert many times. Otherwise the work for one visitor who never leaves
 * the site, such as a monitor, grows with the square of their sessions.
 */
const MAX_VISITS = 500;

/**
 * `attribution_touches`: the touches of each conversion in order, with their
 * number. A conversion without any has one row whose value is null.
 *
 * Nothing here joins two intermediate results: SQLite has no statistics about
 * them and may compare every row with every other one.
 */
const TOUCHES_CTE = (dimension: AttributionDimension, capped: boolean) => `
attribution_sessions AS MATERIALIZED (
  SELECT DISTINCT ${conversionColumns("c")}, h.session_id AS touch_session
  FROM attribution_conversions c CROSS JOIN visits h
    ON h.site_pk = c.site_pk AND h.visitor_id = c.visitor_id
    AND h.started_at >= ${
      capped
        ? `max(c.anchor_at - ?, COALESCE((
      SELECT l.started_at FROM visits l
      WHERE l.site_pk = c.site_pk AND l.visitor_id = c.visitor_id
        AND l.started_at <= c.anchor_at
      ORDER BY l.started_at DESC LIMIT 1 OFFSET ${MAX_VISITS - 1}), 0))`
        : "c.anchor_at - ?"
    }
    AND h.started_at <= c.anchor_at
  WHERE c.visitor_id != '' AND h.session_id != ''
),
attribution_candidates AS (
  SELECT ${conversionColumns("s")}, s.touch_session, e.started_at AS touched_at,
    ${DIMENSION_SQL.channel} = 'direct' AS direct, ${DIMENSION_SQL[dimension]} AS value
  FROM attribution_sessions s CROSS JOIN visits e
    ON e.rowid = (SELECT f.rowid FROM visits f
      WHERE f.site_pk = s.site_pk AND f.session_id = s.touch_session
      ORDER BY f.started_at, f.rowid LIMIT 1)
  WHERE e.started_at >= s.anchor_at - ? OR s.touch_session = s.session_id
  UNION ALL
  SELECT ${conversionColumns("c")}, NULL, NULL, NULL, NULL
  FROM attribution_conversions c
),
attribution_positions AS (
  SELECT k.*, max(1, k.known) AS touches,
    row_number() OVER (PARTITION BY k.id ORDER BY k.touched_at, k.touch_session) AS position
  FROM (
    SELECT a.*, count(a.value) OVER (PARTITION BY a.id) AS known
    FROM attribution_candidates a
  ) k
  WHERE k.value IS NOT NULL OR k.known = 0
),
attribution_touches AS MATERIALIZED (
  SELECT p.*, COALESCE(max(CASE WHEN p.direct = 0 THEN p.position END)
    OVER (PARTITION BY p.id), p.touches) AS last_non_direct
  FROM attribution_positions p
)`;

const CREDITED: Readonly<Record<Exclude<AttributionModel, "linear">, string>> =
  {
    last_non_direct: "position = last_non_direct",
    last: "position = touches",
    first: "position = 1",
  };

/** The first touches share what an amount leaves over, one unit each. */
const shareSql = (amount: string) =>
  `${amount} / touches + (position <= ${amount} % touches)`;

function creditSql(model: AttributionModel): string {
  const sums =
    model === "linear"
      ? ["1.0 * weight / touches", shareSql("amount"), shareSql("refunded")]
      : ["weight", "amount", "refunded"].map(
          (value) => `CASE WHEN ${CREDITED[model]} THEN ${value} ELSE 0 END`,
        );
  return `sum(${sums[0]}) AS ${model}_conversions,
    CAST(sum(${sums[1]}) AS TEXT) AS ${model}_gross,
    CAST(sum(${sums[2]}) AS TEXT) AS ${model}_refunds`;
}

export type AttributionSource =
  | {
      readonly kind: "purchase";
      readonly renewals: boolean;
      readonly conversion: RevenueConversion | null;
      readonly reporting: RevenueReporting;
    }
  | ((
      | { readonly kind: "event"; readonly target: EventTargetInput }
      | { readonly kind: "page"; readonly path: string }
      | { readonly kind: "goal"; readonly filter: FilterDocument }
    ) & { readonly counting: AttributionCounting });

export async function queryAttributionReportFromD1(
  env: Env,
  siteId: string,
  window: QueryWindow,
  filters: FilterDocument,
  source: AttributionSource,
  options: {
    readonly dimension: AttributionDimension;
    readonly lookbackDays: number;
    readonly limit: number;
    /** Also read the trend and the visitors under the filter. */
    readonly interval?: Interval;
  },
): Promise<AttributionReport> {
  const buckets = options.interval
    ? buildTimeBuckets(window, options.interval)
    : null;
  const bucketSql = (column: string) =>
    buckets
      ? timeBucketCase(buckets, column, { compactUniform: true }).sql
      : "0";
  const conversions =
    source.kind === "purchase"
      ? orderConversions(
          siteId,
          window,
          filters,
          source.renewals,
          source.conversion,
        )
      : source.kind === "event"
        ? eventConversions(
            siteId,
            window,
            filters,
            source.target,
            source.counting,
            bucketSql,
          )
        : source.kind === "page"
          ? pageConversions(
              siteId,
              window,
              filters,
              source.path,
              source.counting,
              bucketSql,
            )
          : goalConversions(
              siteId,
              window,
              filters,
              source.filter,
              source.counting,
              bucketSql,
            );
  const lookback = options.lookbackDays * DAY_MS;
  const readVisitors = async () =>
    buckets && countsVisitors(filters)
      ? (await queryOverviewAggregate(env, siteId, window, filters)).value
          .visitors
      : null;
  // Every conversion has one first position, with or without a touch.
  const readRows = () =>
    queryD1All<Record<string, string | number | null>>(
      env,
      `${conversions.cte},${TOUCHES_CTE(
        options.dimension,
        source.kind !== "purchase" && source.counting !== "visitor",
      )},
attribution_totals AS (
  SELECT currency, sum(weight) AS conversions,
    count(DISTINCT NULLIF(visitor_id, '')) AS visitors,
    sum(CASE WHEN value IS NULL THEN 0 ELSE weight END) AS attributed, CAST(sum(amount) AS TEXT) AS gross,
    CAST(sum(refunded) AS TEXT) AS refunds,
    sum(CASE WHEN value IS NULL THEN 0 ELSE weight * touches END) AS touches,
    sum(CASE WHEN value IS NULL THEN 0 ELSE weight * max(0, occurred_at - touched_at) END) AS delay
  FROM attribution_touches WHERE position = 1 GROUP BY currency
),
attribution_credits AS (
  SELECT currency, value, ${bucketSql("occurred_at")} AS bucket,
    ${ATTRIBUTION_MODELS.map(creditSql).join(",\n    ")}
  FROM attribution_touches GROUP BY 1, 2, 3
)
SELECT c.*, t.conversions, t.visitors, t.attributed, t.gross, t.refunds, t.touches, t.delay
FROM attribution_credits c INNER JOIN attribution_totals t ON t.currency IS c.currency`,
      [...conversions.bindings, lookback, lookback],
    );
  const [rows, visitors] = await Promise.all([readRows(), readVisitors()]);
  const text = (value: string | number | null | undefined) =>
    value === null || value === undefined ? null : String(value);
  const totals = new Map(
    rows.map((row) => [
      text(row.currency),
      {
        currency: text(row.currency),
        conversions: Number(row.conversions),
        visitors: Number(row.visitors),
        attributed: Number(row.attributed),
        gross: BigInt(row.gross!),
        refunds: BigInt(row.refunds!),
        touches: Number(row.touches),
        delayMs: Number(row.delay),
      },
    ]),
  );
  return buildAttributionReport(
    [...totals.values()],
    rows.map((row) => ({
      currency: text(row.currency),
      value: text(row.value),
      bucket: Number(row.bucket),
      models: Object.fromEntries(
        ATTRIBUTION_MODELS.map((model) => [
          model,
          {
            conversions: Number(row[`${model}_conversions`]),
            gross: BigInt(row[`${model}_gross`]!),
            refunds: BigInt(row[`${model}_refunds`]!),
          },
        ]),
      ) as AttributionValueCredits["models"],
    })),
    source.kind === "purchase" ? source.reporting : null,
    options.limit,
    buckets
      ? { timestamps: buckets.map((item) => item.timestampMs), visitors }
      : undefined,
  );
}
