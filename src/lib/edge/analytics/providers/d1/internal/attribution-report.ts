import { SYSTEM_EVENT_IDS } from "@insightflare/sdk-core/protocol";

import {
  buildAdPlatformSqlExpression,
  buildReferrerSiteSqlExpression,
  buildTrafficChannelSqlExpression,
} from "@/lib/analytics/traffic-channel-rules";
import {
  ATTRIBUTION_PATH_STEPS,
  type AttributionPathReport,
  buildAttributionPathReport,
  PATH_DELAY_BOUNDS,
  PATH_SESSION_BOUNDS,
} from "@/lib/attribution/paths";
import {
  ATTRIBUTION_MODELS,
  type AttributionCounting,
  type AttributionDimension,
  type AttributionMatch,
  type AttributionModel,
  type AttributionReport,
  type AttributionValueCredits,
  buildAttributionReport,
} from "@/lib/attribution/report";
import type { EventTargetInput } from "@/lib/edge/analytics/contract/event-identity";
import { runWithQueryIdentity } from "@/lib/edge/analytics-engine/query-registry";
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
import { createConversionBatch, fitsConversionBatch } from "./core-sources";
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
import { unionRowsSql } from "./union-rows";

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
  /** Only the orders that were paid in it. */
  selected: string | undefined,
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
    ${selected === undefined ? "" : `AND ${currency} = ?`}
)`,
    bindings: [
      ...(matches?.bindings ?? []),
      ...(conversion ? [conversion.factors, conversion.currency] : []),
      siteId,
      window.startMs,
      window.endExclusiveMs,
      ...(selected === undefined ? [] : [selected]),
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
  referrer_site: buildReferrerSiteSqlExpression("e."),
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
/** Follows the time and session in a packed touch, before its values. */
const SEPARATOR = "char(31)";
const valuesSql = (touch: string) =>
  `substr(${touch}, instr(${touch}, ${SEPARATOR}) + 1)`;
const valueSql = (values: string, index: string) =>
  `json_extract(${values}, '$[' || ${index} || ']')`;
/** What a report reads of a touch: its value of a dimension. */
interface TouchValue {
  readonly dimension: AttributionDimension;
  /** Only of these sessions. */
  readonly match?: AttributionMatch;
}
/** The value of touches that a report leaves out. They still take part. */
const UNMATCHED = "\u001e";

/** The converting session counts even if it began before the lookback. */
const ownTouchSql = (lookbackMs: number) =>
  `CASE WHEN s.visitor_id != '' AND s.entered_at < s.at - ${lookbackMs} THEN s.touch END`;
const touchesWindow = (lookbackMs: number) =>
  `touches AS (PARTITION BY ${GROUP} ORDER BY s.at
      RANGE BETWEEN ${lookbackMs} PRECEDING AND CURRENT ROW)`;

/**
 * `attribution_stream`: the conversions (with an ID) and the touches around
 * them (without one).
 *
 * A touch is packed as its time, session and values, so that texts compare in
 * the order of touches. Entries of sessions and conversions form one stream
 * for each visitor. Window frames then find the touches of a conversion, and
 * the conversions of a touch, so the work does not grow with the number of
 * pairs. Nothing joins two intermediate results: SQLite has no statistics
 * about them and may compare every row with every other one.
 *
 * Buckets only divide the stream. They have no influence on the touches.
 */
const streamCte = (
  /** The value of each match is a binding of this part. */
  values: readonly TouchValue[],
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
    printf('%015d', e.started_at) || e.session_id || ${SEPARATOR} || json_array(${values
      .map(({ dimension, match }) =>
        match
          ? `CASE WHEN ${DIMENSION_SQL[match.dimension]} = ? THEN ${DIMENSION_SQL[dimension]} ELSE char(${UNMATCHED.charCodeAt(0)}) END`
          : DIMENSION_SQL[dimension],
      )
      .join(", ")}) AS touch,
    ${DIMENSION_SQL.channel} = 'direct' AS direct
  FROM attribution_lookups k LEFT JOIN visits e
    ON e.rowid = (SELECT f.rowid FROM visits f
      WHERE f.site_pk = k.site_pk AND f.session_id = NULLIF(k.session_id, '')
      ORDER BY f.started_at, f.rowid LIMIT 1)
)`;

/**
 * `attribution_touched`: each conversion with its number of touches, and the
 * ones that the models credit. `attribution_shares`: what the linear model
 * gives to each touch.
 */
const touchesCte = (lookbackMs: number) => `
attribution_touched AS MATERIALIZED (
  SELECT ${GROUP}, id, at, occurred_at, amount, refunded, own,
    known + (own IS NOT NULL) AS touches,
    COALESCE(own, first_known) AS first_touch,
    COALESCE(last_known, own) AS last_touch,
    COALESCE(last_indirect, CASE WHEN direct = 0 THEN own END, last_known, own) AS indirect_touch
  FROM (
    SELECT s.*,
      ${ownTouchSql(lookbackMs)} AS own,
      count(CASE WHEN s.id IS NULL THEN 1 END) OVER touches AS known,
      min(CASE WHEN s.id IS NULL THEN s.touch END) OVER touches AS first_known,
      max(CASE WHEN s.id IS NULL THEN s.touch END) OVER touches AS last_known,
      max(CASE WHEN s.id IS NULL AND s.direct = 0 THEN s.touch END) OVER touches AS last_indirect
    FROM attribution_stream s
    WINDOW ${touchesWindow(lookbackMs)}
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
    ${sum("amount")} AS ${model}_gross,
    ${sum("refunded")} AS ${model}_refunds`;
};

const STEPS = Array.from(
  { length: ATTRIBUTION_PATH_STEPS },
  (_, index) => index + 1,
);
const STEP_COLUMNS = STEPS.map((step) => `step${step}`).join(", ");

/** A step of a path, counted back from the conversion. A converting session
 * that began before the lookback comes before all others. */
const stepSql = (step: number, valueIndex: number) => `CASE
      WHEN known >= ${step} THEN json_extract(recent, '$[${step - 1}]')
      WHEN known = ${step - 1} THEN ${valueSql(valuesSql("own"), String(valueIndex))} END`;

/**
 * `attribution_paths`: conversions by the last touches before them. Each touch
 * carries the values of the ones before it, so the last touch in the window of
 * a conversion holds the path. The number of touches in the window tells how
 * much of it belongs to the conversion.
 */
const pathsCte = (lookbackMs: number, valueIndex: number) => `
attribution_chained AS (
  SELECT s.*, CASE WHEN id IS NULL THEN substr(touch, 1, instr(touch, ${SEPARATOR})) || json_array(
      ${STEPS.map((step) =>
        step === 1
          ? "value"
          : `lag(value, ${step - 1}) OVER (PARTITION BY ${GROUP}, id IS NULL ORDER BY touch)`,
      ).join(",\n      ")}
    ) END AS chain
  FROM (
    SELECT *, ${valueSql(valuesSql("touch"), String(valueIndex))} AS value
    FROM attribution_stream
  ) s
),
attribution_journeys AS MATERIALIZED (
  SELECT currency, amount, refunded, known + (own IS NOT NULL) AS touches,
    max(0, occurred_at - CAST(substr(COALESCE(own, first_known), 1, 15) AS INTEGER)) AS delay,
    ${STEPS.map((step) => `${stepSql(step, valueIndex)} AS step${step}`).join(",\n    ")}
  FROM (
    SELECT *, substr(last_chain, instr(last_chain, ${SEPARATOR}) + 1) AS recent FROM (
      SELECT s.*, ${ownTouchSql(lookbackMs)} AS own,
        count(CASE WHEN s.id IS NULL THEN 1 END) OVER touches AS known,
        min(CASE WHEN s.id IS NULL THEN s.touch END) OVER touches AS first_known,
        max(s.chain) OVER touches AS last_chain
      FROM attribution_chained s
      WINDOW ${touchesWindow(lookbackMs)}
    )
    WHERE id IS NOT NULL
  )
),
attribution_paths AS MATERIALIZED (
  SELECT currency, ${STEP_COLUMNS}, touches > ${ATTRIBUTION_PATH_STEPS} AS earlier,
    count(*) AS conversions, sum(amount) AS gross, sum(refunded) AS refunds,
    COALESCE(sum(delay), 0) AS delay
  FROM attribution_journeys GROUP BY currency, ${STEP_COLUMNS}, earlier
)`;

const boundSql = (value: string, bounds: readonly number[]) =>
  `CASE ${bounds
    .map((bound, index) => `WHEN ${value} >= ${bound} THEN ${index}`)
    .reverse()
    .join(" ")} END`;

const PATH_COLUMNS = [
  "section",
  "currency",
  "position",
  ...STEPS.map((step) => `step${step}`),
  "earlier",
  "paths",
  "conversions",
  "gross",
  "refunds",
  "delay",
];
/** Everything in rows with the same columns, so that one query reads it. */
const pathRowsSql = (limit: number, flows: boolean) => {
  // The path without a known session does not take the place of another one.
  // Without an amount, an order by it would only be an order by steps.
  const listed = ["conversions", "gross", "gross - refunds"]
    .map(
      (size) => `(${size} > 0 AND row_number() OVER (
    PARTITION BY currency, step1 IS NULL
    ORDER BY ${size} DESC, ${STEP_COLUMNS}, earlier) <= ${limit})`,
    )
    .join(" OR ");
  const last = ATTRIBUTION_PATH_STEPS + 1;
  const stepAt = (offset: number) =>
    `CASE n.value ${STEPS.map(
      (step) => `WHEN ${step + offset} THEN step${step}`,
    ).join(" ")} END`;
  return `
SELECT 'path' AS section, currency, listed AS position,
  ${STEPS.map((step) => `CASE WHEN listed THEN step${step} END AS step${step}`).join(", ")},
  listed AND earlier AS earlier, count(*) AS paths, sum(conversions) AS conversions,
  CAST(sum(gross) AS TEXT) AS gross, CAST(sum(refunds) AS TEXT) AS refunds, sum(delay) AS delay
FROM (SELECT *, ${listed} AS listed FROM attribution_paths)
GROUP BY 2, 3, 4, 5, 6, 7, 8
UNION ALL
SELECT b.value, currency, CASE b.value
    WHEN 'sessions' THEN ${boundSql("touches", PATH_SESSION_BOUNDS)}
    ELSE ${boundSql("delay", PATH_DELAY_BOUNDS)} END,
  NULL, NULL, NULL, NULL, 0, 0, count(*), '0', '0', 0
FROM attribution_journeys CROSS JOIN json_each('["sessions","delays"]') b
WHERE touches > 0 GROUP BY 1, 2, 3${
    flows
      ? `
UNION ALL
SELECT 'flow', currency, n.value, ${stepAt(0)}, ${stepAt(1)},
  NULL, NULL, 0, 0, sum(conversions), CAST(sum(gross) AS TEXT), '0', 0
FROM attribution_paths CROSS JOIN json_each('${JSON.stringify([...STEPS, last])}') n
WHERE CASE n.value WHEN ${last} THEN earlier ELSE ${stepAt(0)} IS NOT NULL END
GROUP BY 1, 2, 3, 4, 5`
      : ""
  }`;
};

export type AttributionSource =
  | {
      readonly kind: "purchase";
      readonly renewals: boolean;
      readonly currency?: string;
      readonly conversion: RevenueConversion | null;
      readonly reporting: RevenueReporting;
    }
  | ((
      | { readonly kind: "event"; readonly target: EventTargetInput }
      | { readonly kind: "page"; readonly path: string }
      | { readonly kind: "goal"; readonly filter: FilterDocument }
    ) & { readonly counting: AttributionCounting });

function conversionSource(
  siteId: string,
  window: QueryWindow,
  filters: FilterDocument,
  source: AttributionSource,
): ConversionSource {
  switch (source.kind) {
    case "purchase":
      return orderConversions(
        siteId,
        window,
        filters,
        source.renewals,
        source.conversion,
        source.currency,
      );
    case "event":
      return eventConversions(
        siteId,
        window,
        filters,
        source.target,
        source.counting,
      );
    case "page":
      return pageConversions(
        siteId,
        window,
        filters,
        source.path,
        source.counting,
      );
    case "goal":
      return goalConversions(
        siteId,
        window,
        filters,
        source.filter,
        source.counting,
      );
  }
}

type Row = Record<string, string | number | null>;
const text = (value: string | number | null | undefined) =>
  value === null || value === undefined ? null : String(value);

const TOTAL_COLUMNS = [
  "conversions",
  "visitors",
  "attributed",
  "gross",
  "refunds",
  "touches",
  "delay",
];
const CREDIT_COLUMNS = ATTRIBUTION_MODELS.flatMap((model) =>
  ["conversions", "gross", "refunds"].map((name) => `${model}_${name}`),
);

/**
 * `attribution_reports`: the credits by the values of each report, next to the
 * totals of the currency. All reports share the credits, which are added up by
 * the combinations of their values first.
 */
const reportsCte = (
  lookbackMs: number,
  reports: readonly { readonly valueIndex: number; readonly trend: boolean }[],
) => `${touchesCte(lookbackMs)},
attribution_totals AS (
  SELECT currency, count(*) AS conversions,
    count(DISTINCT NULLIF(visitor_id, '')) AS visitors,
    sum(touches > 0) AS attributed, CAST(sum(amount) AS TEXT) AS gross,
    CAST(sum(refunded) AS TEXT) AS refunds, sum(touches) AS touches,
    sum(CASE WHEN touches > 0 THEN max(0,
      occurred_at - CAST(substr(first_touch, 1, 15) AS INTEGER)) ELSE 0 END) AS delay
  FROM attribution_touched GROUP BY currency
),
attribution_credits AS MATERIALIZED (
  SELECT currency, ${valuesSql("touch")} AS touch_values, bucket,
    ${ATTRIBUTION_MODELS.map(creditSql).join(",\n    ")}
  FROM (${CREDITS_SQL}) GROUP BY 1, 2, 3
),
attribution_reports AS (
  SELECT c.*, ${TOTAL_COLUMNS.map((name) => `t.${name}`).join(", ")}
  FROM (
    SELECT r.key AS report, currency,
      ${valueSql("touch_values", "json_extract(r.value, '$.valueIndex')")} AS value,
      CASE WHEN json_extract(r.value, '$.trend') THEN bucket ELSE 0 END AS bucket,
      ${CREDIT_COLUMNS.map((name) =>
        name.endsWith("_conversions")
          ? `sum(${name}) AS ${name}`
          : `CAST(sum(${name}) AS TEXT) AS ${name}`,
      ).join(",\n      ")}
    FROM attribution_credits
      CROSS JOIN json_each('${JSON.stringify(reports)}') r
    GROUP BY 1, 2, 3, 4
  ) c INNER JOIN attribution_totals t ON t.currency IS c.currency
)`;

/** What one card of the page asks of the same conversions. */
type AttributionReading = TouchValue & {
  readonly kind: "report" | "paths";
  readonly limit: number;
  /** Also read the trend. */
  readonly interval?: Interval;
};

interface AttributionInput {
  readonly env: Env;
  readonly window: QueryWindow;
  readonly conversions: ConversionSource;
  readonly lookbackMs: number;
  readonly reading: AttributionReading;
}

/**
 * The rows of each reading. The conversions, the sessions before them and the
 * entries of these sessions are read once for all of them.
 */
async function readAttributions(
  inputs: readonly AttributionInput[],
): Promise<Row[][] | "budgetFallback" | "sourceFallback"> {
  const { env, window, conversions, lookbackMs } = inputs[0]!;
  const readings = inputs.map(({ reading }) => reading);
  const [interval, ...otherIntervals] = new Set(
    readings.flatMap((reading) => reading.interval ?? []),
  );
  const [paths, ...otherPaths] = readings.filter(
    ({ kind }) => kind === "paths",
  );
  if (
    otherIntervals.length ||
    otherPaths.length ||
    inputs.some((input) => input.env.DB !== env.DB)
  )
    return "sourceFallback";

  const values: TouchValue[] = [];
  const valueIndex = ({ dimension, match }: TouchValue) => {
    const index = values.findIndex(
      (value) =>
        value.dimension === dimension &&
        value.match?.dimension === match?.dimension &&
        value.match?.value === match?.value,
    );
    return index < 0 ? values.push({ dimension, match }) - 1 : index;
  };
  const indexes = readings.map(valueIndex);
  const buckets = interval ? buildTimeBuckets(window, interval) : null;
  const reports = readings.flatMap(({ kind, interval: trend }, index) =>
    kind === "report"
      ? [{ valueIndex: indexes[index]!, trend: Boolean(trend) }]
      : [],
  );
  const sql = `${[
    conversions.cte,
    streamCte(values, lookbackMs, (column) =>
      buckets
        ? timeBucketCase(buckets, column, { compactUniform: true }).sql
        : "0",
    ),
    ...(reports.length ? [reportsCte(lookbackMs, reports)] : []),
    ...(paths ? [pathsCte(lookbackMs, indexes[readings.indexOf(paths)]!)] : []),
  ].join(",")}
${unionRowsSql([
  ...(reports.length
    ? [
        {
          columns: [
            "report",
            "currency",
            "value",
            "bucket",
            ...CREDIT_COLUMNS,
            ...TOTAL_COLUMNS,
          ],
          rows: "attribution_reports",
        },
      ]
    : []),
  ...(paths
    ? [
        {
          columns: PATH_COLUMNS,
          rows: `(${pathRowsSql(paths.limit, paths.dimension === "channel")})`,
        },
      ]
    : []),
])}`;
  const bindings = [
    ...conversions.bindings,
    ...values.flatMap(({ match }) => (match ? [match.value] : [])),
  ];
  if (inputs.length > 1 && !fitsConversionBatch(sql, bindings.length))
    return "budgetFallback";
  const rows = await queryD1All<Row>(env, sql, bindings);
  let report = 0;
  return readings.map(({ kind }) => {
    if (kind === "paths")
      return rows.filter((row) => typeof row.section === "string");
    const own = report++;
    return rows.filter((row) => row.report === own);
  });
}

const attributionBatch = createConversionBatch<AttributionInput, Row[]>(
  (inputs) =>
    runWithQueryIdentity(
      { id: "analytics.attribution-report", variant: "batch" },
      () => readAttributions(inputs),
    ),
);
/** Lets the attribution reports of one request share a statement. */
export const runWithAttributionBatch = attributionBatch.run;

function readAttribution(
  env: Env,
  siteId: string,
  window: QueryWindow,
  filters: FilterDocument,
  source: AttributionSource,
  lookbackDays: number,
  reading: AttributionReading,
): Promise<Row[]> {
  const conversions = conversionSource(siteId, window, filters, source);
  const lookbackMs = lookbackDays * DAY_MS;
  const input = { env, window, conversions, lookbackMs, reading };
  return attributionBatch.read(
    siteId,
    window,
    { input, group: JSON.stringify([conversions, lookbackMs]) },
    async () => ((await readAttributions([input])) as Row[][])[0]!,
  );
}

/** The last sessions before the conversions, in order. */
export async function queryAttributionPathsFromD1(
  env: Env,
  siteId: string,
  window: QueryWindow,
  filters: FilterDocument,
  source: AttributionSource,
  options: {
    readonly dimension: AttributionDimension;
    readonly lookbackDays: number;
    readonly limit: number;
  },
): Promise<AttributionPathReport> {
  const lookbackMs = options.lookbackDays * DAY_MS;
  const { dimension, limit } = options;
  const flows = dimension === "channel";
  const rows = await readAttribution(
    env,
    siteId,
    window,
    filters,
    source,
    options.lookbackDays,
    { kind: "paths", dimension, limit },
  );
  const section = (name: string) => rows.filter((row) => row.section === name);
  const amounts = (row: Row) => ({
    currency: text(row.currency),
    conversions: Number(row.conversions),
    gross: BigInt(row.gross!),
  });
  return buildAttributionPathReport(
    section("path").map((row) => ({
      ...amounts(row),
      steps: row.position
        ? STEPS.flatMap((step) => text(row[`step${step}`]) ?? []).reverse()
        : null,
      earlier: Boolean(row.earlier),
      paths: Number(row.paths),
      refunds: BigInt(row.refunds!),
      delayMs: Number(row.delay),
    })),
    (["sessions", "delays"] as const).flatMap((kind) =>
      section(kind).map((row) => ({
        currency: text(row.currency),
        kind,
        index: Number(row.position),
        conversions: Number(row.conversions),
      })),
    ),
    flows
      ? section("flow").map((row) => ({
          ...amounts(row),
          position: Number(row.position),
          source: text(row.step1),
          target: text(row.step2),
        }))
      : null,
    source.kind === "purchase" ? source.reporting : null,
    lookbackMs,
  );
}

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
    /** Only what the models credit to these sessions. */
    readonly match?: AttributionMatch;
    /** Also read the trend and the visitors under the filter. */
    readonly interval?: Interval;
    /** Read these visitors without a trend. */
    readonly visitors?: boolean;
    /** When set, rank, cap to `limit`, and roll up `other` using only these models. */
    readonly models?: readonly AttributionModel[];
  },
): Promise<AttributionReport> {
  const buckets = options.interval
    ? buildTimeBuckets(window, options.interval)
    : null;
  const readVisitors = async () =>
    (buckets || options.visitors) && countsVisitors(filters)
      ? (await queryOverviewAggregate(env, siteId, window, filters)).value
          .visitors
      : null;
  const { dimension, match, interval, limit } = options;
  const [rows, visitors] = await Promise.all([
    readAttribution(
      env,
      siteId,
      window,
      filters,
      source,
      options.lookbackDays,
      { kind: "report", dimension, match, interval, limit },
    ),
    readVisitors(),
  ]);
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
  const credited = match
    ? rows.filter(({ value }) => value !== null && value !== UNMATCHED)
    : rows;
  const report = buildAttributionReport(
    [...totals.values()],
    credited.map((row) => ({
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
    limit,
    buckets
      ? { timestamps: buckets.map((item) => item.timestampMs), visitors }
      : undefined,
    options.models,
  );
  return options.visitors ? { ...report, visitors } : report;
}
