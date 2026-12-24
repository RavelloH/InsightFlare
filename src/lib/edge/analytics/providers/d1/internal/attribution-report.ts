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

/**
 * The start of a statement that ends with `attribution_conversions`: one row
 * per conversion. `anchor_at` is the visit that
 * converted, if it is known, so a payment that arrives days later does not
 * count the sessions in between.
 */
interface ConversionSource {
  readonly cte: string;
  readonly bindings: readonly Binding[];
}

/** Start of the last visit of a known session, for a conversion without one. */
const sessionVisitSql = (alias: string, at: string) => `(
      SELECT max(own.started_at) FROM visits own
      WHERE own.site_pk = ${alias}.site_pk
        AND own.session_id = NULLIF(${alias}.session_id, '')
        AND own.started_at <= ${at})`;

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
    COALESCE(v.started_at, ${sessionVisitSql("ce", "ce.occurred_at")}, ce.occurred_at) AS anchor_at, ce.occurred_at,
    ${converted(currency, "?")} AS currency,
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

const FIRST_OF: Readonly<Record<AttributionCounting, string | null>> = {
  visitor: "s.visitor_id",
  // Observations without a session count like one more session.
  session: "s.visitor_id, COALESCE(s.session_id, '')",
  every: null,
};

/** The observations that count. Without a visitor, none does. */
const visitorConversions = (
  observations: string,
  counting: AttributionCounting,
) => `
attribution_conversions AS MATERIALIZED (
  SELECT row_number() OVER () AS id, o.site_pk, o.visitor_id, o.session_id,
    COALESCE((SELECT v.started_at FROM visits v
      WHERE v.visit_id = o.visit_id AND v.site_pk = o.site_pk),
      ${sessionVisitSql("o", "o.observed_at")}, o.observed_at) AS anchor_at,
    o.observed_at AS occurred_at, NULL AS currency, 0 AS amount, 0 AS refunded
  FROM (
    SELECT s.*, ${
      FIRST_OF[counting]
        ? `row_number() OVER (
      PARTITION BY ${FIRST_OF[counting]} ORDER BY s.observed_at, s.session_id
    )`
        : "1"
    } AS observation
    FROM (${observations}) s
    WHERE COALESCE(s.visitor_id, '') != ''
  ) o
  WHERE o.observation = 1
)`;

function eventConversions(
  siteId: string,
  window: QueryWindow,
  filters: FilterDocument,
  target: EventTargetInput,
  counting: AttributionCounting,
): ConversionSource {
  const source = buildEventFilteredSourceCte(siteId, window, filters, target);
  return {
    cte: `${source.cte},${visitorConversions(
      `SELECT site_pk, visit_id, visitor_id, session_id, occurred_at AS observed_at
      FROM filtered_events`,
      counting,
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
): ConversionSource {
  const dataset = baseGoalDataset(siteId, window, filters);
  return {
    cte: `WITH ${dataset.ctes.trim()},${visitorConversions(
      `SELECT site_pk, visit_id, visitor_id, session_id, started_at AS observed_at
      FROM ${dataset.visitRelation} WHERE pathname = ?`,
      counting,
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
): ConversionSource {
  const dataset = baseGoalDataset(siteId, window, filters);
  const goal = compileMarkedObservationSource(dataset, goalFilter, true, {
    includeVisit: true,
  });
  return {
    cte: `WITH ${dataset.ctes.trim()},
${goal.cte},${visitorConversions(
      // An event also has the values of its visit. It is an occurrence of its
      // own only if the condition is about events. Otherwise it stands for a
      // visit that began before the window, once.
      counting === "every"
        ? `SELECT * FROM (
        SELECT g.*, max(g.is_visit) OVER (PARTITION BY g.visit_id) AS has_visit,
          row_number() OVER (
            PARTITION BY g.visit_id, g.is_own ORDER BY g.observed_at
          ) AS occurrence
        FROM source_observations g WHERE g.is_goal = 1
      ) WHERE is_own = 1 OR visit_id IS NULL OR (has_visit = 0 AND occurrence = 1)`
        : `SELECT site_pk, visit_id, visitor_id, session_id, observed_at
      FROM source_observations WHERE is_goal = 1`,
      counting,
    )}`,
    bindings: [...dataset.bindings, ...goal.bindings].map(({ value }) => value),
  };
}

const DIMENSION_SQL: Readonly<Record<AttributionDimension, string>> = {
  channel: buildTrafficChannelSqlExpression("e."),
  referrer: "TRIM(COALESCE(e.referrer_host, ''))",
  platform: buildAdPlatformSqlExpression("e."),
  landing: "COALESCE(e.pathname, '')",
  campaign: "TRIM(COALESCE(e.utm_campaign, ''))",
  source: "TRIM(COALESCE(e.utm_source, ''))",
  medium: "TRIM(COALESCE(e.utm_medium, ''))",
  term: "TRIM(COALESCE(e.utm_term, ''))",
  content: "TRIM(COALESCE(e.utm_content, ''))",
  country: "TRIM(COALESCE(e.country, ''))",
  device: "TRIM(COALESCE(e.device_type, ''))",
};

const GROUP = "visitor_id, currency, bucket";
/** Follows the time and session in a packed touch. */
const SEPARATOR = "char(31)";

/**
 * `attribution_touched`: each conversion with its number of touches, and the
 * ones that the models credit. `attribution_shares`: what the linear model
 * gives to each touch.
 *
 * A touch is packed as its time, session and value, so that texts compare in
 * the order of touches. Entries of sessions and conversions form one stream
 * for each visitor. Window frames then find the touches of a conversion, and
 * the conversions of a touch, so the work does not grow with the number of
 * pairs. Nothing joins two intermediate results: SQLite has no statistics
 * about them and may compare every row with every other one.
 *
 * Buckets only divide the stream. They have no influence on the touches.
 */
const touchesCte = (
  dimension: AttributionDimension,
  lookbackMs: number,
  bucketSql: (column: string) => string,
) => `
attribution_keyed AS MATERIALIZED (
  SELECT c.*, ${bucketSql("c.occurred_at")} AS bucket FROM attribution_conversions c
),
attribution_lookups AS (
  SELECT DISTINCT g.site_pk, g.visitor_id, g.currency, g.bucket, h.session_id,
    NULL AS id, NULL AS anchor_at, NULL AS occurred_at, NULL AS amount, NULL AS refunded
  FROM (
    SELECT site_pk, ${GROUP}, min(anchor_at) - ${lookbackMs} AS since_at, max(anchor_at) AS until_at
    FROM attribution_keyed WHERE visitor_id != '' GROUP BY site_pk, ${GROUP}
  ) g CROSS JOIN visits h
    ON h.site_pk = g.site_pk AND h.visitor_id = g.visitor_id
    AND h.started_at >= g.since_at AND h.started_at <= g.until_at
  WHERE h.session_id != ''
  UNION ALL
  SELECT site_pk, ${GROUP}, session_id, id, anchor_at, occurred_at, amount, refunded
  FROM attribution_keyed
),
attribution_stream AS MATERIALIZED (
  SELECT k.*, COALESCE(k.anchor_at, e.started_at) AS at, e.started_at AS entered_at,
    printf('%015d', e.started_at) || e.session_id || ${SEPARATOR} || ${DIMENSION_SQL[dimension]} AS touch,
    ${DIMENSION_SQL.channel} = 'direct' AS direct
  FROM attribution_lookups k LEFT JOIN visits e
    ON e.rowid = (SELECT f.rowid FROM visits f
      WHERE f.site_pk = k.site_pk AND f.session_id = NULLIF(k.session_id, '')
      ORDER BY f.started_at, f.rowid LIMIT 1)
),
attribution_touched AS MATERIALIZED (
  SELECT ${GROUP}, id, at, occurred_at, amount, refunded, own,
    known + (own IS NOT NULL) AS touches,
    COALESCE(own, first_known) AS first_touch,
    COALESCE(last_known, own) AS last_touch,
    COALESCE(last_indirect, CASE WHEN direct = 0 THEN own END, last_known, own) AS indirect_touch
  FROM (
    SELECT s.*,
      -- The converting session counts even if it began before the lookback.
      CASE WHEN s.visitor_id != '' AND s.entered_at < s.at - ${lookbackMs} THEN s.touch END AS own,
      count(CASE WHEN s.id IS NULL THEN 1 END) OVER touches AS known,
      min(CASE WHEN s.id IS NULL THEN s.touch END) OVER touches AS first_known,
      max(CASE WHEN s.id IS NULL THEN s.touch END) OVER touches AS last_known,
      max(CASE WHEN s.id IS NULL AND s.direct = 0 THEN s.touch END) OVER touches AS last_indirect
    FROM attribution_stream s
    WINDOW touches AS (PARTITION BY ${GROUP} ORDER BY s.at
      RANGE BETWEEN ${lookbackMs} PRECEDING AND CURRENT ROW)
  )
  WHERE id IS NOT NULL
),
attribution_shares AS (
  SELECT currency, bucket, touch,
    count(share) OVER conversions AS shares, sum(share) OVER conversions AS share,
    sum(amount) OVER conversions AS amount, sum(refunded) OVER conversions AS refunded
  FROM (
    SELECT ${GROUP}, at, touch, NULL AS share, NULL AS amount, NULL AS refunded
    FROM attribution_stream WHERE id IS NULL
    UNION ALL
    SELECT ${GROUP}, at, NULL, 1.0 / touches, amount / touches, refunded / touches
    FROM attribution_touched WHERE touches > 0
  )
  WINDOW conversions AS (PARTITION BY ${GROUP} ORDER BY at
    RANGE BETWEEN CURRENT ROW AND ${lookbackMs} FOLLOWING)
)`;

/**
 * One row per credit. The linear model gives every touch the same share of an
 * amount, and what is left over to the first one.
 */
const CREDITS_SQL = `
  SELECT t.currency, t.bucket,
    CASE WHEN m.value IN ('rest', 'own') THEN 'linear' ELSE m.value END AS model,
    CASE m.value WHEN 'last_non_direct' THEN t.indirect_touch WHEN 'last' THEN t.last_touch
      WHEN 'own' THEN t.own ELSE t.first_touch END AS touch,
    CASE m.value WHEN 'rest' THEN t.touches = 0 WHEN 'own' THEN 1.0 / t.touches ELSE 1 END AS conversions,
    ${["amount", "refunded"]
      .map(
        (amount) => `CASE
      WHEN m.value = 'rest' AND t.touches > 0 THEN t.${amount} % t.touches
      WHEN m.value = 'own' THEN t.${amount} / t.touches ELSE t.${amount} END AS ${amount}`,
      )
      .join(",\n    ")}
  FROM attribution_touched t
    CROSS JOIN json_each('["last_non_direct","last","first","rest","own"]') m
  WHERE m.value != 'own' OR t.own IS NOT NULL
  UNION ALL
  SELECT currency, bucket, 'linear', touch, share, amount, refunded
  FROM attribution_shares WHERE touch IS NOT NULL AND shares > 0`;

const creditSql = (model: AttributionModel) => {
  const sum = (value: string) =>
    `sum(CASE WHEN model = '${model}' THEN ${value} ELSE 0 END)`;
  return `${sum("conversions")} AS ${model}_conversions,
    CAST(${sum("amount")} AS TEXT) AS ${model}_gross,
    CAST(${sum("refunded")} AS TEXT) AS ${model}_refunds`;
};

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
          )
        : source.kind === "page"
          ? pageConversions(
              siteId,
              window,
              filters,
              source.path,
              source.counting,
            )
          : goalConversions(
              siteId,
              window,
              filters,
              source.filter,
              source.counting,
            );
  const readVisitors = async () =>
    buckets && countsVisitors(filters)
      ? (await queryOverviewAggregate(env, siteId, window, filters)).value
          .visitors
      : null;
  const readRows = () =>
    queryD1All<Record<string, string | number | null>>(
      env,
      `${conversions.cte},${touchesCte(
        options.dimension,
        options.lookbackDays * DAY_MS,
        bucketSql,
      )},
attribution_totals AS (
  SELECT currency, count(*) AS conversions,
    count(DISTINCT NULLIF(visitor_id, '')) AS visitors,
    sum(touches > 0) AS attributed, CAST(sum(amount) AS TEXT) AS gross,
    CAST(sum(refunded) AS TEXT) AS refunds, sum(touches) AS touches,
    sum(CASE WHEN touches > 0 THEN max(0,
      occurred_at - CAST(substr(first_touch, 1, 15) AS INTEGER)) ELSE 0 END) AS delay
  FROM attribution_touched GROUP BY currency
),
attribution_credits AS (
  SELECT currency, substr(touch, instr(touch, ${SEPARATOR}) + 1) AS value, bucket,
    ${ATTRIBUTION_MODELS.map(creditSql).join(",\n    ")}
  FROM (${CREDITS_SQL}) GROUP BY 1, 2, 3
)
SELECT c.*, t.conversions, t.visitors, t.attributed, t.gross, t.refunds, t.touches, t.delay
FROM attribution_credits c INNER JOIN attribution_totals t ON t.currency IS c.currency`,
      [...conversions.bindings],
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
