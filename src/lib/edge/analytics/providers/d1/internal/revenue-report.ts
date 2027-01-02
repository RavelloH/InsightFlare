import { currencyExponent } from "@insightflare/sdk-core/currencies";
import { SYSTEM_EVENT_IDS } from "@insightflare/sdk-core/protocol";

import { buildTrafficChannelSqlExpression } from "@/lib/analytics/traffic-channel-rules";
import {
  attachScopedFilterMetadata,
  createTimeRange,
  EMPTY_FILTER_DOCUMENT,
  scopedFilterMetadata,
} from "@/lib/edge/analytics/contract";
import { SITE_PK_FROM_SITE_ID_SQL } from "@/lib/edge/sites/identity-sql";
import type { Env } from "@/lib/edge/types";
import {
  decodePageCursor,
  encodePageCursor,
  hasExactKeys,
  type PageRequest,
  pageResponse,
  pageResult,
  paginationBinding,
} from "@/lib/pagination";
import type { CurrencyDay } from "@/lib/revenue/conversion";
import {
  buildRevenueOrderDistribution,
  type RevenueOrderDistribution,
} from "@/lib/revenue/distribution";
import {
  buildRevenueBreakdown,
  buildRevenueBreakdownTrend,
  buildRevenueCurrencyBreakdown,
  buildRevenueReport,
  type RevenueBreakdown,
  type RevenueBreakdownTrend,
  type RevenueCurrencyBreakdown,
  type RevenueDiagnosticCounts,
  type RevenueDimension,
  type RevenueIdentity,
  type RevenueOrdersPage,
  type RevenueRefundState,
  type RevenueReport,
  type RevenueReporting,
  type RevenueSort,
  withRevenueVisitors,
} from "@/lib/revenue/report";

import type { FilterDocument, Interval, QueryWindow } from "./core";
import {
  buildEventFilteredSourceCte,
  buildTimeBuckets,
  buildVisitSourceCte,
  EVENT_SESSION_ID_SQL,
  EVENT_USER_ID_SQL,
  EVENT_VISITOR_ID_SQL,
  queryD1All,
  sessionEntryValueSql,
  timeBucketCase,
  usesSessionBoundaryFilter,
  visitSourceBindings,
} from "./core";
import {
  sessionEntryRollupSql,
  usesSessionEntryAttribution,
} from "./core-dimensions";
import { queryOverviewAggregate, queryTrendAggregate } from "./overview";
import { scopedDatasetFor } from "./scoped-dataset";

const PURCHASE = SYSTEM_EVENT_IDS["@purchase"];
const REFUND = SYSTEM_EVENT_IDS["@refund"];

type Binding = string | number | null;

export const property = (alias: string, name: string) =>
  `json_extract(${alias}.properties_json, '$.${name}')`;

/** The purchase `p` of a refund `r`. */
const REFUND_PURCHASE_SQL = `p.site_pk = r.site_pk AND p.event_name_id = ${PURCHASE}
    AND ${property("p", "orderId")} = ${property("r", "orderId")}`;

export function isFiltered(filters: FilterDocument): boolean {
  // A session or visitor scope leaves out orders without that identity even
  // when the filter itself is empty.
  const scope = scopedFilterMetadata(filters)?.plan.scope;
  return filters.root !== null || (scope !== undefined && scope !== "event");
}

/** `revenue_matches`: the purchases in the window that the filter selects. */
export function matchingOrders(
  siteId: string,
  window: QueryWindow,
  filters: FilterDocument,
): { cte: string; bindings: Binding[] } {
  const source = buildEventFilteredSourceCte(siteId, window, filters);
  return {
    cte: `${source.cte},
revenue_matches AS MATERIALIZED (
  SELECT site_pk, event_id FROM filtered_events
  WHERE event_system = 1 AND event_name = '@purchase'
)`,
    bindings: source.bindings,
  };
}

const MATCHED_ORDERS_SQL = `revenue_matches m CROSS JOIN events p
    ON p.site_pk = m.site_pk AND p.event_id = m.event_id AND p.event_name_id = ${PURCHASE}`;

/**
 * Time range of the purchases that are refunded in the window but were made
 * outside it. The filter compiler only reads its own window, so these need a
 * second pass over the range that contains them.
 */
async function refundedOutsideWindow(
  env: Env,
  siteId: string,
  window: QueryWindow,
): Promise<QueryWindow | null> {
  const [range] = await queryD1All<{ first: number | null; last: number }>(
    env,
    `SELECT min(p.occurred_at) AS first, max(p.occurred_at) AS last
FROM events r INNER JOIN events p ON ${REFUND_PURCHASE_SQL}
WHERE r.site_pk = ${SITE_PK_FROM_SITE_ID_SQL} AND r.event_name_id = ${REFUND}
  AND r.occurred_at >= ? AND r.occurred_at < ?
  AND (p.occurred_at < ? OR p.occurred_at >= ?)`,
    [
      siteId,
      window.startMs,
      window.endExclusiveMs,
      window.startMs,
      window.endExclusiveMs,
    ],
  );
  if (!range || range.first === null) return null;
  return {
    ...window,
    startMs: Math.min(window.startMs, range.first),
    endExclusiveMs: Math.max(window.endExclusiveMs, range.last + 1),
  };
}

/** Conditions about a visitor or session are evaluated over the same range. */
function filtersForWindow(
  filters: FilterDocument,
  { startMs, endExclusiveMs }: QueryWindow,
): FilterDocument {
  const metadata = scopedFilterMetadata(filters);
  if (!metadata) return filters;
  const { time } = metadata;
  return attachScopedFilterMetadata(filters, {
    ...metadata,
    time: {
      ...time,
      range: createTimeRange(startMs, endExclusiveMs),
      ...(time.readRange
        ? {
            readRange: createTimeRange(
              Math.min(time.readRange.startMs, startMs),
              Math.max(time.readRange.endExclusiveMs, endExclusiveMs),
            ),
          }
        : {}),
    },
  });
}

/** Convert every order to one currency. */
export interface RevenueConversion {
  readonly currency: string;
  /** JSON of the `factors` that `conversionFactors` returns. */
  readonly factors: string;
}

const DAY_MS = 86_400_000;

export const RATES_CTE = `revenue_rates AS MATERIALIZED (
  SELECT json_extract(value, '$[0]') AS currency, json_extract(value, '$[1]') AS day,
    json_extract(value, '$[2]') AS factor
  FROM json_each(?)
)`;

/**
 * The rate `x` of an amount. A result beyond the exact integers of a double
 * counts as having no rate.
 */
export const rateJoin = (currency: string, orderAt: string, amount: string) =>
  `LEFT JOIN revenue_rates x ON x.currency = ${currency}
    AND x.day = ${orderAt} / ${DAY_MS} AND ${amount} * x.factor < ${Number.MAX_SAFE_INTEGER}`;
export const convertedSql = (amount: string) =>
  `CAST(round(${amount} * x.factor) AS INTEGER)`;

/** Orders without a rate keep their own currency. */
const CONVERTED_FACTS_CTE = `${RATES_CTE},
revenue_facts AS (
  SELECT s.fact, CASE WHEN x.factor IS NULL THEN s.currency ELSE ? END AS currency,
    CASE WHEN x.factor IS NULL THEN s.amount ELSE ${convertedSql("s.amount")} END AS amount,
    s.occurred_at, s.order_at, s.order_pk
  FROM revenue_source s ${rateJoin("s.currency", "s.order_at", "s.amount")}
)`;

/** `order_at` is the time of the purchase, which decides the rate. */
function factSelect(kind: "purchase" | "refund", alias: string): string {
  return `SELECT '${kind}' AS fact, ${property(alias, "currency")} AS currency,
    ${property(alias, "amountMinor")} AS amount, ${alias}.occurred_at,
    COALESCE(p.occurred_at, ${alias}.occurred_at) AS order_at, p.event_pk AS order_pk`;
}

const MATCHED_REFUNDS_SQL = `${factSelect("refund", "r")}
  FROM ${MATCHED_ORDERS_SQL}
  CROSS JOIN events r ON r.site_pk = p.site_pk AND r.event_name_id = ${REFUND}
    AND ${property("r", "orderId")} = ${property("p", "orderId")}
  WHERE r.occurred_at >= ? AND r.occurred_at < ?`;

/**
 * Run `select` over `revenue_facts`: the selected purchases of the window and
 * the refunds of the window that belong to a selected purchase. `order_pk` is
 * the purchase of either; only unfiltered refunds can lack one.
 */
async function queryRevenueFacts<Row extends object>(
  env: Env,
  siteId: string,
  window: QueryWindow,
  filters: FilterDocument,
  conversion: RevenueConversion | null,
  select: string,
  bindings: readonly Binding[],
  /** Skips the pass for refunds of orders from before the window. */
  purchasesOnly = false,
): Promise<Row[]> {
  const range = [window.startMs, window.endExclusiveMs];
  const facts = conversion ? "revenue_source" : "revenue_facts";
  const query = conversion ? `, ${CONVERTED_FACTS_CTE}\n${select}` : select;
  const rest = conversion
    ? [conversion.factors, conversion.currency, ...bindings]
    : bindings;
  if (!isFiltered(filters)) {
    return queryD1All<Row>(
      env,
      `WITH ${facts} AS (
  ${factSelect("purchase", "p")} FROM events p
  WHERE p.site_pk = ${SITE_PK_FROM_SITE_ID_SQL} AND p.event_name_id = ${PURCHASE}
    AND p.occurred_at >= ? AND p.occurred_at < ?
  UNION ALL
  ${factSelect("refund", "r")} FROM events r
  LEFT JOIN events p ON ${REFUND_PURCHASE_SQL}
  WHERE r.site_pk = ${SITE_PK_FROM_SITE_ID_SQL} AND r.event_name_id = ${REFUND}
    AND r.occurred_at >= ? AND r.occurred_at < ?
)
${query}`,
      [siteId, ...range, siteId, ...range, ...rest],
    );
  }
  const inside = matchingOrders(siteId, window, filters);
  const outsideWindow = purchasesOnly
    ? null
    : await refundedOutsideWindow(env, siteId, window);
  // The entry of a session is sought in the range only, and the visit that
  // began the oldest of these orders' sessions precedes the order.
  const matched =
    outsideWindow && usesSessionBoundaryFilter(filters)
      ? { ...outsideWindow, startMs: outsideWindow.startMs - DAY_MS }
      : outsideWindow;
  const outside = matched
    ? matchingOrders(siteId, matched, filtersForWindow(filters, matched))
    : null;
  const passes = await Promise.all([
    queryD1All<Row>(
      env,
      `${inside.cte},
${facts} AS (
  ${factSelect("purchase", "p")} FROM ${MATCHED_ORDERS_SQL}
  UNION ALL
  ${MATCHED_REFUNDS_SQL}
)
${query}`,
      [...inside.bindings, ...range, ...rest],
    ),
    outside
      ? queryD1All<Row>(
          env,
          `${outside.cte},
${facts} AS (
  ${MATCHED_REFUNDS_SQL} AND (p.occurred_at < ? OR p.occurred_at >= ?)
)
${query}`,
          [...outside.bindings, ...range, ...range, ...rest],
        )
      : [],
  ]);
  return passes.flat();
}

/** What a conversion of the window needs rates for, whatever the filter. */
export function queryRevenueCurrencyDaysFromD1(
  env: Env,
  siteId: string,
  window: QueryWindow,
): Promise<CurrencyDay[]> {
  return queryRevenueFacts<CurrencyDay>(
    env,
    siteId,
    window,
    EMPTY_FILTER_DOCUMENT,
    null,
    `SELECT DISTINCT f.currency, f.order_at / ${DAY_MS} AS day
FROM revenue_facts f ORDER BY 1, 2`,
    [],
  );
}

/** Identity of the order `ce` with its visit `v`. */
const IDENTITY_SQL = `CASE
    WHEN v.visit_id IS NOT NULL THEN 'visit'
    WHEN ce.visit_id IS NOT NULL THEN 'missing'
    WHEN COALESCE(ce.session_id, ce.visitor_id, ce.user_id) IS NOT NULL THEN 'direct'
    ELSE 'none' END`;

export const ORDER_VISIT_SQL =
  "LEFT JOIN visits v ON v.site_pk = ce.site_pk AND v.visit_id = ce.visit_id";

/**
 * Whether the visitors under the filter can be compared with the orders. A
 * condition on events only leaves visitors who have such an event.
 */
export function countsVisitors(filters: FilterDocument): boolean {
  const plan = scopedFilterMetadata(filters)?.plan;
  return (
    plan === undefined ||
    plan.scope !== "event" ||
    !(plan.requiredSources.has("event") || plan.requiredSources.has("payload"))
  );
}

/** The dimensions of `dimensionSql` on a visit instead of an order. */
const VISIT_VALUE_SQL: Readonly<
  Record<Exclude<RevenueDimension, "kind">, string>
> = {
  channel: buildTrafficChannelSqlExpression(),
  referrer: "TRIM(COALESCE(referrer_host, ''))",
  campaign: "TRIM(COALESCE(utm_campaign, ''))",
  utmSource: "TRIM(COALESCE(utm_source, ''))",
  utmMedium: "TRIM(COALESCE(utm_medium, ''))",
  utmContent: "TRIM(COALESCE(utm_content, ''))",
  utmTerm: "TRIM(COALESCE(utm_term, ''))",
  // Visitors of the sessions that began on the page.
  entryPage: "TRIM(COALESCE(pathname, ''))",
  // Visitors of the page, wherever their sessions began.
  purchasePage: "TRIM(COALESCE(pathname, ''))",
  hostname: "TRIM(COALESCE(hostname, ''))",
  country: "TRIM(COALESCE(country, ''))",
  device: "TRIM(COALESCE(device_type, ''))",
};

/** Distinct visitors of each value, with the attribution of the orders. */
async function visitorsByValue(
  env: Env,
  siteId: string,
  window: QueryWindow,
  filters: FilterDocument,
  dimension: Exclude<RevenueDimension, "kind">,
  values: readonly string[],
): Promise<ReadonlyMap<string, number>> {
  const dataset = scopedDatasetFor(siteId, window, filters, undefined, {
    visitReportOnly: true,
  });
  // Without a filter there is no plan, and every visit counts.
  const relation = dataset?.visitRelation ?? "visit_source";
  const expression = VISIT_VALUE_SQL[dimension];
  const rows = await queryD1All<{ value: string; visitors: number }>(
    env,
    `WITH ${dataset?.ctes ?? buildVisitSourceCte()},
value_visitors AS (
  ${
    dimension === "entryPage" || usesSessionEntryAttribution(expression)
      ? sessionEntryRollupSql(relation, expression)
      : `SELECT ${expression} AS value,
    count(DISTINCT CASE WHEN visitor_id != '' THEN visitor_id END) AS visitors
  FROM ${relation} GROUP BY 1`
  }
)
SELECT value, visitors FROM value_visitors
WHERE value IN (SELECT value FROM json_each(?))`,
    [
      ...(dataset
        ? dataset.bindings.map((binding) => binding.value)
        : visitSourceBindings(siteId, window)),
      JSON.stringify(values),
    ],
  );
  return new Map(rows.map((row) => [row.value, Number(row.visitors)]));
}

/** Value on the first visit of the order's session; null without a session. */
const entryValue = (expression: string) =>
  sessionEntryValueSql("o", expression, "NULL");

const entryColumn = (column: string) =>
  entryValue(`TRIM(COALESCE(attribution_entry.${column}, ''))`);

const visitColumn = (column: string) =>
  `CASE WHEN o.has_visit THEN TRIM(COALESCE(o.${column}, '')) END`;

/** Orders without the data are null. `lib/revenue/filters` turns the other
 * values into a filter that selects the same orders. */
function dimensionSql(dimension: RevenueDimension): string {
  switch (dimension) {
    case "channel":
      return entryValue(buildTrafficChannelSqlExpression("attribution_entry."));
    case "referrer":
      return entryColumn("referrer_host");
    case "campaign":
      return entryColumn("utm_campaign");
    case "utmSource":
      return entryColumn("utm_source");
    case "utmMedium":
      return entryColumn("utm_medium");
    case "utmContent":
      return entryColumn("utm_content");
    case "utmTerm":
      return entryColumn("utm_term");
    case "entryPage":
      return entryColumn("pathname");
    case "purchasePage":
      return visitColumn("pathname");
    case "hostname":
      return visitColumn("hostname");
    case "country":
      return visitColumn("country");
    case "device":
      return visitColumn("device_type");
    case "kind":
      return "CASE WHEN o.order_pk IS NOT NULL THEN COALESCE(o.kind, '') END";
  }
}

export async function queryRevenueReportFromD1(
  env: Env,
  siteId: string,
  window: QueryWindow,
  interval: Interval | undefined,
  filters: FilterDocument,
  diagnostics: () => Promise<RevenueDiagnosticCounts>,
  conversion: RevenueConversion | null,
  reporting: RevenueReporting,
  currency?: string,
  {
    bucketVisitors: countBuckets = false,
    amountsOnly = false,
  }: { bucketVisitors?: boolean; amountsOnly?: boolean } = {},
): Promise<RevenueReport> {
  const buckets = interval ? buildTimeBuckets(window, interval) : [];
  const bucket = interval
    ? timeBucketCase(buckets, "f.occurred_at", { compactUniform: true })
    : { sql: "0", bindings: [] };
  const [rows, visitors, checks, bucketVisitors] = await Promise.all([
    queryRevenueFacts<{
      buyers: number;
      conversionBuyers: number;
      ordersWithoutVisitor: number;
      bucketBuyers: number;
      bucketConversionBuyers: number;
      fact: "purchase" | "refund";
      currency: string;
      bucket: number;
      identity: RevenueIdentity | null;
      facts: number;
      amount: string;
    }>(
      env,
      siteId,
      window,
      filters,
      conversion,
      // Counting each visitor at one order lets the groups be added up.
      `SELECT f.fact, f.currency, f.bucket, f.identity,
  count(*) AS facts, CAST(sum(f.amount) AS TEXT) AS amount,
  sum(f.visitor_id != '' AND f.visitor_order = 1) AS buyers,
  sum(f.visitor_id != '' AND f.renewal = 0 AND f.kind_order = 1) AS conversionBuyers,
  sum(f.fact = 'purchase' AND f.visitor_id = '') AS ordersWithoutVisitor,
  sum(f.visitor_id != '' AND f.bucket_order = 1) AS bucketBuyers,
  sum(f.visitor_id != '' AND f.renewal = 0 AND f.bucket_kind_order = 1) AS bucketConversionBuyers
FROM (
  SELECT o.*, row_number() OVER (PARTITION BY o.currency, o.visitor_id) AS visitor_order,
    row_number() OVER (PARTITION BY o.currency, o.visitor_id, o.renewal) AS kind_order,
    row_number() OVER (PARTITION BY o.currency, o.visitor_id, o.bucket) AS bucket_order,
    row_number() OVER (PARTITION BY o.currency, o.visitor_id, o.renewal, o.bucket) AS bucket_kind_order
  FROM (
    SELECT f.fact, f.currency, f.amount, f.occurred_at,
      CASE WHEN f.fact = 'purchase' THEN ${IDENTITY_SQL} END AS identity,
      COALESCE(${EVENT_VISITOR_ID_SQL}, '') AS visitor_id,
      COALESCE(${property("ce", "kind")}, '') = 'renewal' AS renewal,
      ${bucket.sql} AS bucket
    FROM revenue_facts f
    LEFT JOIN events ce ON ce.event_pk = f.order_pk AND f.fact = 'purchase'
    ${ORDER_VISIT_SQL}
    ${currency ? "WHERE f.currency = ?" : ""}
  ) o
) f
GROUP BY 1, 2, 3, 4`,
      [...bucket.bindings, ...(currency ? [currency] : [])],
    ),
    !amountsOnly && countsVisitors(filters)
      ? queryOverviewAggregate(env, siteId, window, filters).then(
          ({ value }) => value.visitors,
        )
      : null,
    amountsOnly || isFiltered(filters) ? null : diagnostics(),
    countBuckets && interval && countsVisitors(filters)
      ? queryTrendAggregate(env, siteId, window, interval, filters).then(
          ({ value }) => {
            const counted = new Map(
              value.map((row) => [row.timestampMs, row.visitors]),
            );
            return buckets.map((item) => counted.get(item.timestampMs) ?? 0);
          },
        )
      : null,
  ]);
  return buildRevenueReport(
    rows.map((row) => ({ ...row, amount: BigInt(row.amount) })),
    buckets.map((item) => item.timestampMs),
    visitors,
    bucketVisitors,
    checks,
    reporting,
  );
}

/** Purchases and refunds of each value, in one currency or in each. */
async function queryRevenueValueGroups(
  env: Env,
  siteId: string,
  window: QueryWindow,
  filters: FilterDocument,
  dimension: RevenueDimension,
  currency: string | undefined,
  conversion: RevenueConversion | null,
  bucket: { readonly sql: string; readonly bindings: readonly Binding[] } = {
    sql: "0",
    bindings: [],
  },
) {
  const rows = await queryRevenueFacts<{
    fact: "purchase" | "refund";
    currency: string;
    value: string | null;
    bucket: number;
    facts: number;
    amount: string;
    buyers: number;
    conversionBuyers: number;
  }>(
    env,
    siteId,
    window,
    filters,
    conversion,
    `SELECT o.fact, o.currency, ${dimensionSql(dimension)} AS value,
  ${bucket.sql} AS bucket, count(*) AS facts, CAST(sum(o.amount) AS TEXT) AS amount,
  count(DISTINCT o.buyer) AS buyers,
  count(DISTINCT CASE WHEN o.kind IS NOT 'renewal' THEN o.buyer END) AS conversionBuyers
FROM (
  SELECT f.fact, f.currency, f.amount, f.occurred_at, f.order_pk, ce.site_pk, ${EVENT_SESSION_ID_SQL} AS session_id,
    v.visit_id IS NOT NULL AS has_visit, v.country, v.device_type,
    v.pathname, v.hostname, ${property("ce", "kind")} AS kind,
    CASE WHEN f.fact = 'purchase' THEN NULLIF(${EVENT_VISITOR_ID_SQL}, '') END AS buyer
  FROM revenue_facts f
  LEFT JOIN events ce ON ce.event_pk = f.order_pk
  ${ORDER_VISIT_SQL}
  ${currency ? "WHERE f.currency = ?" : ""}
) o
GROUP BY 1, 2, 3, 4`,
    [...bucket.bindings, ...(currency ? [currency] : [])],
  );
  // A value over several buckets would count its buyers more than once.
  const whole = bucket.sql === "0";
  return rows.map(({ buyers, conversionBuyers, amount, ...row }) => ({
    ...row,
    amount: BigInt(amount),
    ...(whole ? { buyers, conversionBuyers } : {}),
  }));
}

/** Add the visitors of each value, if they can be compared with the orders. */
async function addVisitors<Breakdown extends RevenueBreakdown>(
  env: Env,
  siteId: string,
  window: QueryWindow,
  filters: FilterDocument,
  dimension: RevenueDimension,
  breakdowns: readonly Breakdown[],
): Promise<readonly Breakdown[]> {
  const values = new Set(
    breakdowns.flatMap(({ items }) =>
      items.flatMap(({ value }) => value ?? []),
    ),
  );
  if (dimension === "kind" || !values.size || !countsVisitors(filters))
    return breakdowns;
  const visitors = await visitorsByValue(
    env,
    siteId,
    window,
    filters,
    dimension,
    [...values],
  );
  return breakdowns.map((breakdown) =>
    withRevenueVisitors(breakdown, visitors),
  );
}

export async function queryRevenueBreakdownFromD1(
  env: Env,
  siteId: string,
  window: QueryWindow,
  filters: FilterDocument,
  dimension: RevenueDimension,
  currency: string,
  conversion: RevenueConversion | null,
  limit: number,
  interval?: Interval,
  sort?: RevenueSort,
): Promise<RevenueBreakdown | RevenueBreakdownTrend> {
  const buckets = interval ? buildTimeBuckets(window, interval) : null;
  const groups = await queryRevenueValueGroups(
    env,
    siteId,
    window,
    filters,
    dimension,
    currency,
    conversion,
    buckets
      ? timeBucketCase(buckets, "o.occurred_at", { compactUniform: true })
      : undefined,
  );
  if (buckets)
    return buildRevenueBreakdownTrend(
      groups,
      limit,
      buckets.map((item) => item.timestampMs),
    );
  // These keys need the visitors of every value before the limit applies.
  const visitors =
    sort &&
    ["visitors", "rpv", "cvr"].includes(sort.key) &&
    dimension !== "kind" &&
    countsVisitors(filters)
      ? await visitorsByValue(env, siteId, window, filters, dimension, [
          ...new Set(groups.flatMap(({ value }) => value ?? [])),
        ])
      : undefined;
  const [breakdown] = await addVisitors(
    env,
    siteId,
    window,
    filters,
    dimension,
    [
      buildRevenueBreakdown(
        groups,
        limit,
        sort ? { sort, visitors } : undefined,
      ),
    ],
  );
  return breakdown!;
}

/** After a conversion, orders without a rate keep a currency of their own. */
export async function queryRevenueCurrencyBreakdownFromD1(
  env: Env,
  siteId: string,
  window: QueryWindow,
  filters: FilterDocument,
  dimension: RevenueDimension,
  currency: string | undefined,
  conversion: RevenueConversion | null,
  limit: number,
): Promise<RevenueCurrencyBreakdown["currencies"]> {
  const groups = await queryRevenueValueGroups(
    env,
    siteId,
    window,
    filters,
    dimension,
    currency,
    conversion,
  );
  return addVisitors(
    env,
    siteId,
    window,
    filters,
    dimension,
    buildRevenueCurrencyBreakdown(groups, limit),
  );
}

/** Every order of the window in `currency`, not only a page of them. */
export async function queryRevenueDistributionFromD1(
  env: Env,
  siteId: string,
  window: QueryWindow,
  filters: FilterDocument,
  currency: string,
  conversion: RevenueConversion | null,
): Promise<RevenueOrderDistribution> {
  const rows = await queryRevenueFacts<{
    digits: number;
    step: number;
    orders: number;
    minimumMinor: number;
    maximumMinor: number;
    p50Minor: number | null;
    p90Minor: number | null;
  }>(
    env,
    siteId,
    window,
    filters,
    conversion,
    `SELECT CASE WHEN o.amount < 1 THEN 0 ELSE length(CAST(o.amount AS TEXT)) END AS digits,
  CASE WHEN substr(CAST(o.amount AS TEXT), 1, 1) >= '5' THEN 5
    WHEN substr(CAST(o.amount AS TEXT), 1, 1) >= '2' THEN 2 ELSE 1 END AS step,
  count(*) AS orders, min(o.amount) AS minimumMinor, max(o.amount) AS maximumMinor,
  min(CASE WHEN o.position * 100 >= o.total * 50 THEN o.amount END) AS p50Minor,
  min(CASE WHEN o.position * 100 >= o.total * 90 THEN o.amount END) AS p90Minor
FROM (
  SELECT CAST(f.amount AS INTEGER) AS amount,
    row_number() OVER (ORDER BY f.amount) AS position, count(*) OVER () AS total
  FROM revenue_facts f
  WHERE f.fact = 'purchase' AND f.currency = ?
) o
GROUP BY 1, 2`,
    [currency],
    true,
  );
  return buildRevenueOrderDistribution(
    rows.map(({ digits, step, ...row }) => ({
      ...row,
      fromMinor: digits === 0 ? 0 : step * 10 ** (digits - 1),
    })),
    currency,
  );
}

interface OrderCursorKey {
  readonly occurredAt: number;
  readonly pk: number;
}

function decodeOrderCursorKey(value: unknown): OrderCursorKey | null {
  if (typeof value !== "object" || value === null) return null;
  const key = value as Record<string, unknown>;
  return hasExactKeys(key, ["occurredAt", "pk"]) &&
    Number.isSafeInteger(key.occurredAt) &&
    Number.isSafeInteger(key.pk)
    ? { occurredAt: key.occurredAt as number, pk: key.pk as number }
    : null;
}

const REFUND_STATE_SQL: Readonly<Record<RevenueRefundState, string>> = {
  none: "refunded = 0",
  partial: "refunded > 0 AND refunded < amount",
  full: "refunded > 0 AND refunded >= amount",
};

/** `IDENTITY_SQL` of an order `ce` without its visit joined. */
const HAS_VISIT_SQL = `EXISTS (SELECT 1 FROM visits v
      WHERE v.site_pk = ce.site_pk AND v.visit_id = ce.visit_id)`;
const HAS_ID_SQL = "COALESCE(ce.session_id, ce.visitor_id, ce.user_id)";
const LINK_SQL: Readonly<Record<RevenueIdentity, string>> = {
  visit: HAS_VISIT_SQL,
  missing: `ce.visit_id IS NOT NULL AND NOT ${HAS_VISIT_SQL}`,
  direct: `ce.visit_id IS NULL AND ${HAS_ID_SQL} IS NOT NULL`,
  none: `ce.visit_id IS NULL AND ${HAS_ID_SQL} IS NULL`,
};

/** Sum over the refunds `r` of the order `ce` in its own currency. */
export const orderRefundsSql = (amount: string) =>
  `COALESCE((SELECT sum(${amount}) FROM events r
      WHERE r.site_pk = ce.site_pk AND r.event_name_id = ${REFUND}
        AND ${property("r", "orderId")} = ${property("ce", "orderId")}
        AND ${property("r", "currency")} = ${property("ce", "currency")}), 0)`;

export async function queryRevenueOrdersFromD1(
  env: Env,
  siteId: string,
  window: QueryWindow,
  filters: FilterDocument,
  options: {
    /** Only orders in this currency, unless they are converted. */
    readonly currency?: string;
    /** List the orders of every currency, with their converted amounts. */
    readonly conversion: RevenueConversion | null;
    readonly search?: string;
    readonly refund?: RevenueRefundState;
    readonly link?: RevenueIdentity;
    readonly page: PageRequest;
  },
): Promise<RevenueOrdersPage> {
  const { conversion, search, refund, link, page } = options;
  const currency = conversion ? undefined : options.currency;
  const binding = await paginationBinding([
    "revenue-orders",
    siteId,
    window.startMs,
    window.endExclusiveMs,
    filters,
    scopedFilterMetadata(filters)?.plan.scope,
    options.currency,
    conversion !== null,
    search,
    refund,
    link,
  ]);
  const cursor = await decodePageCursor(
    env,
    binding,
    page.cursor,
    "revenue-orders",
    decodeOrderCursorKey,
  );
  const matches = isFiltered(filters)
    ? matchingOrders(siteId, window, filters)
    : null;
  const ifRated = (sql: string) =>
    conversion ? `CASE WHEN x.factor IS NOT NULL THEN ${sql} END` : "NULL";
  const rows = await queryD1All<{
    pk: number;
    eventId: string;
    orderId: string;
    occurredAt: number;
    currency: string;
    amount: string;
    refunded: string;
    convertedAmount: string | null;
    convertedRefunded: string | null;
    kind: string | null;
    identity: RevenueIdentity;
    sessionId: string | null;
    visitorId: string | null;
    userId: string | null;
    channel: string | null;
    referrer: string | null;
    campaign: string | null;
    pathname: string | null;
    country: string | null;
    region: string | null;
    device: string | null;
    browser: string | null;
    os: string | null;
  }>(
    env,
    `${matches ? `${matches.cte},` : "WITH"}
${conversion ? `${RATES_CTE},` : ""}
revenue_orders AS (
  SELECT ce.*, ${property("ce", "currency")} AS currency,
    ${property("ce", "amountMinor")} AS amount,
    ${orderRefundsSql(property("r", "amountMinor"))} AS refunded
  FROM events ce
  WHERE ce.site_pk = ${SITE_PK_FROM_SITE_ID_SQL} AND ce.event_name_id = ${PURCHASE}
    AND ce.occurred_at >= ? AND ce.occurred_at < ?
    ${currency ? `AND ${property("ce", "currency")} = ?` : ""}
    ${matches ? "AND ce.event_id IN (SELECT event_id FROM revenue_matches)" : ""}
    ${link ? `AND ${LINK_SQL[link]}` : ""}
    ${search ? `AND instr(lower(${property("ce", "orderId")}), lower(?)) > 0` : ""}
    ${cursor ? "AND (ce.occurred_at, ce.event_pk) < (?, ?)" : ""}
), revenue_page AS MATERIALIZED (
  SELECT * FROM revenue_orders
  ${refund ? `WHERE ${REFUND_STATE_SQL[refund]}` : ""}
  ORDER BY occurred_at DESC, event_pk DESC LIMIT ?
)
SELECT o.event_pk AS pk, o.event_id AS eventId, o.orderId, o.occurred_at AS occurredAt,
  o.currency, CAST(o.amount AS TEXT) AS amount, CAST(o.refunded AS TEXT) AS refunded,
  CAST(o.converted_amount AS TEXT) AS convertedAmount,
  CAST(o.converted_refunded AS TEXT) AS convertedRefunded, o.kind, o.identity,
  NULLIF(o.session_id, '') AS sessionId, NULLIF(o.visitor_id, '') AS visitorId,
  NULLIF(o.user_id, '') AS userId, ${dimensionSql("channel")} AS channel,
  ${dimensionSql("referrer")} AS referrer, ${dimensionSql("campaign")} AS campaign,
  ${visitColumn("pathname")} AS pathname, ${dimensionSql("country")} AS country,
  ${visitColumn("region")} AS region, ${dimensionSql("device")} AS device,
  ${visitColumn("browser")} AS browser, ${visitColumn("os")} AS os
FROM (
  SELECT ce.event_pk, ce.event_id, ce.site_pk, ce.occurred_at, ce.currency, ce.amount, ce.refunded,
    ${ifRated(convertedSql("ce.amount"))} AS converted_amount,
    ${ifRated(orderRefundsSql(convertedSql(property("r", "amountMinor"))))} AS converted_refunded,
    ${property("ce", "orderId")} AS orderId, ${property("ce", "kind")} AS kind,
    ${IDENTITY_SQL} AS identity, ${EVENT_SESSION_ID_SQL} AS session_id,
    ${EVENT_VISITOR_ID_SQL} AS visitor_id, ${EVENT_USER_ID_SQL} AS user_id,
    v.visit_id IS NOT NULL AS has_visit, v.pathname, v.country, v.region,
    v.device_type, v.browser, v.os
  FROM revenue_page ce ${ORDER_VISIT_SQL}
  ${conversion ? rateJoin("ce.currency", "ce.occurred_at", "ce.amount") : ""}
) o
ORDER BY o.occurred_at DESC, o.event_pk DESC`,
    [
      ...(matches?.bindings ?? []),
      ...(conversion ? [conversion.factors] : []),
      siteId,
      window.startMs,
      window.endExclusiveMs,
      ...(currency ? [currency] : []),
      ...(search ? [search] : []),
      ...(cursor ? [cursor.occurredAt, cursor.pk] : []),
      page.limit + 1,
    ],
  );
  const result = pageResult(rows, page.limit);
  return pageResponse(
    result.rows.map(
      ({
        pk: _pk,
        amount,
        refunded,
        convertedAmount,
        convertedRefunded,
        ...row
      }) => ({
        ...row,
        exponent: currencyExponent(row.currency),
        amountMinor: amount,
        refundedMinor: refunded,
        ...(conversion && {
          converted:
            convertedAmount === null || convertedRefunded === null
              ? null
              : {
                  amountMinor: convertedAmount,
                  refundedMinor: convertedRefunded,
                },
        }),
      }),
    ),
    page.limit,
    result.hasMore && result.last
      ? await encodePageCursor<OrderCursorKey>(env, binding, {
          occurredAt: result.last.occurredAt,
          pk: result.last.pk,
        })
      : null,
  );
}
