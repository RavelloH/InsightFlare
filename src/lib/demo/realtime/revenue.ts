import {
  currencyExponent,
  isRevenueCurrency,
} from "@insightflare/sdk-core/currencies";

import { classifyTrafficChannel } from "@/lib/analytics/traffic-channel-rules";
import { fnv1a } from "@/lib/demo/generators/utils";
import { demoBadRequest } from "@/lib/demo/realtime/envelope";
import {
  createDemoSiteEventFacts,
  type DemoCustomEventFact,
} from "@/lib/demo/realtime/events-facts";
import { filterDemoCustomEventsByPayload } from "@/lib/demo/realtime/events-payload-filter";
import {
  applyDemoFilters,
  buildDemoFactDataset,
} from "@/lib/demo/realtime/fact-builder";
import {
  parseDemoFilters,
  parseDemoInterval,
  parseDemoLimit,
} from "@/lib/demo/realtime/filters";
import {
  demoCursorRequestBinding,
  demoPage,
} from "@/lib/demo/realtime/pagination";
import {
  buildDemoTimeBuckets,
  findDemoTimeBucketIndex,
  parseDemoTimeZone,
} from "@/lib/demo/realtime/shared";
import type {
  DemoQueryFilters,
  DemoVisitFact,
} from "@/lib/demo/realtime/types";
import { demoOperatingSystemLabel } from "@/lib/demo/realtime/visit-helpers";
import type { FilterExpression } from "@/lib/filter-contract";
import {
  buildRevenueBreakdown,
  buildRevenueBreakdownTrend,
  buildRevenueReport,
  REVENUE_DIMENSIONS,
  REVENUE_REFUND_STATES,
  type RevenueDimension,
  type RevenueIdentity,
  type RevenueOrder,
  withRevenueVisitors,
} from "@/lib/revenue/report";

type Params = Record<string, string | number>;

interface DemoRevenueFact {
  readonly event: DemoCustomEventFact;
  readonly fact: "purchase" | "refund";
  readonly identity: RevenueIdentity;
  readonly orderId: string;
  readonly currency: string;
  readonly amount: number;
  readonly kind: string | null;
}

/** A few orders arrive without a usable visit ID, as on a real site. */
function demoOrderIdentity(orderId: string): RevenueIdentity {
  const score = fnv1a(`identity:${orderId}`) % 40;
  return score === 0 ? "none" : score === 1 ? "missing" : "visit";
}

/** Whether the filter reads only the event, never its visit. */
function readsEventOnly(expression: FilterExpression): boolean {
  if (expression.kind === "condition")
    return (
      expression.target.kind === "event-payload" ||
      (expression.target.kind === "field" &&
        expression.target.field.startsWith("event."))
    );
  if (expression.kind === "not") return readsEventOnly(expression.child);
  return expression.children.every(readsEventOnly);
}

function keepsOrdersWithoutVisit(filters: DemoQueryFilters): boolean {
  if (filters.scope === "session" || filters.scope === "visitor") return false;
  const root = filters.filterDocument?.root;
  return !root || readsEventOnly(root);
}

/** Null if a condition on events leaves only visitors with such an event. */
function demoVisitors(
  visits: readonly DemoVisitFact[],
  filters: DemoQueryFilters,
): readonly DemoVisitFact[] | null {
  const root = filters.filterDocument?.root;
  const readsEvent = (expression: FilterExpression): boolean =>
    expression.kind === "condition"
      ? readsEventOnly(expression)
      : expression.kind === "not"
        ? readsEvent(expression.child)
        : expression.children.some(readsEvent);
  const entity = filters.scope === "session" || filters.scope === "visitor";
  return root && !entity && readsEvent(root) ? null : visits;
}

const distinctVisitors = (visits: readonly DemoVisitFact[]) =>
  new Set(visits.map((visit) => visit.visitorId)).size;

function demoRevenueFacts(siteId: string, params: Params) {
  const now = Date.now();
  const from = Number(params.from ?? now - 86_400_000);
  const to = Number(params.to ?? now);
  if (!Number.isFinite(from) || !Number.isFinite(to) || from < 0 || to <= from)
    return null;
  const filters = parseDemoFilters(params);
  const dataset = buildDemoFactDataset(siteId, from, to);
  const filtered = applyDemoFilters(dataset, { ...filters, siteId });
  const all = createDemoSiteEventFacts(siteId, filtered.visits, from, to);
  const orderOf = (event: DemoCustomEventFact) =>
    String(event.properties?.orderId);
  // The filter selects orders; refunds follow their order.
  const kinds = new Map<string, string | null>();
  for (const event of filterDemoCustomEventsByPayload(all, filters, {
    allVisits: dataset.visits,
    matchingEventIds: filtered.matchingEventIds,
  }))
    if (event.system && event.eventName === "@purchase")
      kinds.set(
        orderOf(event),
        (event.properties?.kind as string | undefined) ?? null,
      );
  const withoutVisit = keepsOrdersWithoutVisit(filters);
  const facts = all.flatMap((event): DemoRevenueFact[] => {
    const orderId = orderOf(event);
    if (!event.system || !kinds.has(orderId)) return [];
    const identity = demoOrderIdentity(orderId);
    if (identity !== "visit" && !withoutVisit) return [];
    return [
      {
        event,
        fact: event.eventName === "@purchase" ? "purchase" : "refund",
        identity,
        orderId,
        currency: String(event.properties?.currency),
        amount: Number(event.properties?.amountMinor),
        kind: kinds.get(orderId) ?? null,
      },
    ];
  });
  return {
    from,
    to,
    facts,
    visits: demoVisitors(filtered.visits, filters),
    filtered: Boolean(filters.filterDocument?.root),
  };
}

function demoDimension(
  { event: { visit }, identity, kind }: DemoRevenueFact,
  dimension: RevenueDimension,
): string | null {
  if (dimension === "kind") return kind ?? "";
  return identity === "visit" ? demoVisitValue(visit, dimension) : null;
}

function demoVisitValue(
  visit: DemoVisitFact,
  dimension: Exclude<RevenueDimension, "kind">,
): string {
  switch (dimension) {
    case "channel":
      return classifyTrafficChannel({
        referrerHost: visit.referrerHost,
        utmSource: visit.utmSource,
        utmMedium: visit.utmMedium,
        utmCampaign: visit.utmCampaign,
      });
    case "referrer":
      return visit.referrerHost;
    case "campaign":
      return visit.utmCampaign ?? "";
    case "country":
      return visit.country;
    case "device":
      return visit.deviceType;
  }
}

/** Trend buckets of the request, and the bucket of a time. */
function demoRevenueBuckets(
  { from, to }: { readonly from: number; readonly to: number },
  params: Params,
) {
  const buckets = buildDemoTimeBuckets(
    from,
    to - 1,
    parseDemoInterval(params.interval),
    parseDemoTimeZone(params),
  );
  return {
    timestamps: buckets.map((bucket) => bucket.timestampMs),
    bucketOf: (time: number) =>
      Math.max(0, findDemoTimeBucketIndex(buckets, time) ?? 0),
  };
}

export function generateDemoRevenueReport(siteId: string, params: Params) {
  const source = demoRevenueFacts(siteId, params);
  if (!source) return demoBadRequest("Invalid time window");
  const { timestamps, bucketOf } = demoRevenueBuckets(source, params);
  const seen = new Set<string>();
  const firstOrder = (item: DemoRevenueFact) => {
    const key = `${item.currency}:${item.event.visit.visitorId}`;
    if (item.fact !== "purchase" || item.identity !== "visit" || seen.has(key))
      return 0;
    seen.add(key);
    return 1;
  };
  return {
    ok: true,
    data: buildRevenueReport(
      source.facts.map((item) => ({
        fact: item.fact,
        facts: 1,
        amount: BigInt(item.amount),
        currency: item.currency,
        bucket: bucketOf(item.event.occurredAt),
        identity: item.identity,
        buyers: firstOrder(item),
      })),
      timestamps,
      source.visits && distinctVisitors(source.visits),
      source.filtered
        ? null
        : {
            unmatchedRefunds: 0,
            currencyMismatchedRefunds: 0,
            overRefundedOrders: 0,
          },
    ),
  };
}

export function generateDemoRevenueBreakdown(siteId: string, params: Params) {
  const source = demoRevenueFacts(siteId, params);
  if (!source) return demoBadRequest("Invalid time window");
  if (!isRevenueCurrency(params.currency))
    return demoBadRequest("Invalid currency");
  const dimension = REVENUE_DIMENSIONS.find(
    (item) => item === params.dimension,
  );
  if (!dimension) return demoBadRequest("Invalid dimension");
  const { timestamps, bucketOf } = demoRevenueBuckets(source, params);
  const groups = source.facts
    .filter((item) => item.currency === params.currency)
    .map((item) => ({
      fact: item.fact,
      facts: 1,
      amount: BigInt(item.amount),
      value: demoDimension(item, dimension),
      bucket: bucketOf(item.event.occurredAt),
    }));
  const limit = parseDemoLimit(params.limit, 50, 1, 200);
  if (params.interval !== undefined)
    return {
      ok: true,
      data: buildRevenueBreakdownTrend(groups, limit, timestamps),
    };
  const breakdown = buildRevenueBreakdown(groups, limit);
  if (dimension === "kind" || !source.visits)
    return { ok: true, data: breakdown };
  const visitors = new Map<string, number>();
  for (const { value } of breakdown.items)
    if (value !== null)
      visitors.set(
        value,
        distinctVisitors(
          source.visits.filter(
            (visit) => demoVisitValue(visit, dimension) === value,
          ),
        ),
      );
  return { ok: true, data: withRevenueVisitors(breakdown, visitors) };
}

export function generateDemoRevenueOrders(siteId: string, params: Params) {
  const source = demoRevenueFacts(siteId, params);
  if (!source) return demoBadRequest("Invalid time window");
  const { currency } = params;
  if (!isRevenueCurrency(currency)) return demoBadRequest("Invalid currency");
  const state = REVENUE_REFUND_STATES.find((item) => item === params.refund);
  if (params.refund !== undefined && !state)
    return demoBadRequest("Invalid refund state");
  const facts = source.facts.filter((item) => item.currency === currency);
  const refunded = new Map<string, number>();
  for (const { fact, orderId, amount } of facts)
    if (fact === "refund")
      refunded.set(orderId, (refunded.get(orderId) ?? 0) + amount);
  const orders = facts
    .filter((item) => {
      if (item.fact !== "purchase") return false;
      const back = refunded.get(item.orderId) ?? 0;
      return (
        !state ||
        state ===
          (back === 0 ? "none" : back < item.amount ? "partial" : "full")
      );
    })
    .map((item): RevenueOrder => {
      const visit = item.identity === "visit" ? item.event.visit : null;
      return {
        eventId: item.event.eventId,
        orderId: item.orderId,
        occurredAt: item.event.occurredAt,
        currency,
        exponent: currencyExponent(currency),
        amountMinor: String(item.amount),
        refundedMinor: String(refunded.get(item.orderId) ?? 0),
        kind: item.kind,
        identity: item.identity,
        sessionId: visit?.sessionId ?? null,
        visitorId: visit?.visitorId ?? null,
        userId: visit?.userId || null,
        channel: demoDimension(item, "channel"),
        referrer: demoDimension(item, "referrer"),
        campaign: demoDimension(item, "campaign"),
        pathname: visit?.pathname ?? null,
        country: demoDimension(item, "country"),
        region: visit ? visit.regionName || visit.region : null,
        device: demoDimension(item, "device"),
        browser: visit?.browser ?? null,
        os: visit ? demoOperatingSystemLabel(visit.osVersion) : null,
      };
    });
  return {
    ok: true,
    data: demoPage(
      orders,
      params,
      ["revenue-orders", siteId, demoCursorRequestBinding(params)],
      50,
      200,
      true,
      { getSearchValues: (order) => [order.orderId] },
    ),
  };
}
