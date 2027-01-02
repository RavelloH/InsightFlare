import {
  currencyExponent,
  isRevenueCurrency,
} from "@insightflare/sdk-core/currencies";

import { classifyTrafficChannel } from "@/lib/analytics/traffic-channel-rules";
import { getDemoSiteConfig } from "@/lib/demo/admin/users";
import { demoBadRequest } from "@/lib/demo/realtime/envelope";
import {
  createDemoSiteEventFacts,
  type DemoCustomEventFact,
  demoOrderIdentity,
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
  buildRevenueOrderDistribution,
  revenueAmountGroups,
} from "@/lib/revenue/distribution";
import {
  buildRevenueBreakdown,
  buildRevenueBreakdownTrend,
  buildRevenueCurrencyBreakdown,
  buildRevenueReport,
  REFUND_ISSUE_LIMIT,
  REVENUE_DIMENSIONS,
  REVENUE_IDENTITIES,
  REVENUE_REFUND_STATES,
  REVENUE_SORT_KEYS,
  type RevenueDimension,
  type RevenueIdentity,
  type RevenueIssue,
  type RevenueOrder,
  type RevenueReporting,
  withRevenueVisitors,
} from "@/lib/revenue/report";

type Params = Record<string, string | number>;

export interface DemoRevenueFact {
  readonly event: DemoCustomEventFact;
  readonly fact: "purchase" | "refund";
  readonly identity: RevenueIdentity;
  readonly orderId: string;
  /** The first path of the session that ordered. */
  readonly entryPath: string;
  readonly currency: string;
  readonly amount: number;
  /** In the report currency; null without a conversion or a rate. */
  readonly converted: number | null;
  readonly kind: string | null;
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
export function demoComparableVisits(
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

export const distinctVisitors = (visits: readonly DemoVisitFact[]) =>
  new Set(visits.map((visit) => visit.visitorId)).size;

/** The events of the site in the window, and those that the filter selects. */
export function demoSiteEvents(siteId: string, params: Params) {
  const now = Date.now();
  const from = Number(params.from ?? now - 86_400_000);
  const to = Number(params.to ?? now);
  if (!Number.isFinite(from) || !Number.isFinite(to) || from < 0 || to <= from)
    return null;
  const filters = parseDemoFilters(params);
  const dataset = buildDemoFactDataset(siteId, from, to);
  const filtered = applyDemoFilters(dataset, {
    ...filters,
    siteId,
    eventDomain: true,
  });
  const all = createDemoSiteEventFacts(siteId, filtered.visits, from, to);
  return {
    from,
    to,
    filters,
    /** Every visit, whatever the filter. */
    visits: dataset.visits,
    filteredVisits: filtered.visits,
    all,
    selected: filterDemoCustomEventsByPayload(all, filters, {
      allVisits: dataset.visits,
      matchingEventIds: filtered.matchingEventIds,
    }),
  };
}

export function demoRevenueFacts(siteId: string, params: Params) {
  const events = demoSiteEvents(siteId, params);
  if (!events) return null;
  const { from, to, filters, all, selected } = events;
  const orderOf = (event: DemoCustomEventFact) =>
    String(event.properties?.orderId);
  // The filter selects orders; refunds follow their order.
  const kinds = new Map<string, string | null>();
  for (const event of selected)
    if (event.system && event.eventName === "@purchase")
      kinds.set(
        orderOf(event),
        (event.properties?.kind as string | undefined) ?? null,
      );
  const withoutVisit = keepsOrdersWithoutVisit(filters);
  const entries = new Map<string, DemoVisitFact>();
  for (const visit of events.visits) {
    const first = entries.get(visit.sessionId);
    if (!first || visit.startedAt < first.startedAt)
      entries.set(visit.sessionId, visit);
  }
  const entryPathOf = (visit: DemoVisitFact) =>
    entries.get(visit.sessionId)?.pathname ?? visit.pathname;
  const facts = all.flatMap((event): DemoRevenueFact[] => {
    const orderId = orderOf(event);
    // Without a filter, refunds without an order count too.
    const unmatched =
      !filters.filterDocument?.root && orderId.endsWith("-unknown");
    if (!event.system || (!kinds.has(orderId) && !unmatched)) return [];
    const identity = demoOrderIdentity(orderId);
    if (identity !== "visit" && !withoutVisit) return [];
    return [
      {
        event,
        fact: event.eventName === "@purchase" ? "purchase" : "refund",
        identity,
        orderId,
        entryPath: entryPathOf(event.visit),
        currency: String(event.properties?.currency),
        amount: Number(event.properties?.amountMinor),
        converted: null,
        kind: kinds.get(orderId) ?? null,
      },
    ];
  });
  return {
    from,
    to,
    facts,
    visits: demoComparableVisits(events.filteredVisits, filters),
    allVisits: events.visits,
    entryPathOf,
    filtered: Boolean(filters.filterDocument?.root),
  };
}

/** The refunds that do not add up with their order, latest first. */
function demoRefundIssues(facts: readonly DemoRevenueFact[]): RevenueIssue[] {
  const paid = new Map<string, number>();
  const refunds = new Map<string, DemoRevenueFact[]>();
  for (const item of facts)
    if (item.fact === "purchase") paid.set(item.orderId, item.amount);
    else
      refunds.set(item.orderId, [...(refunds.get(item.orderId) ?? []), item]);
  return [...refunds]
    .flatMap(([orderId, items]): RevenueIssue[] => {
      const issue = (
        kind: RevenueIssue["issue"],
        { event, currency }: DemoRevenueFact,
        amount: number,
      ): RevenueIssue => ({
        issue: kind,
        eventId: event.eventId,
        orderId,
        currency,
        exponent: currencyExponent(currency),
        amountMinor: String(amount),
        occurredAt: event.occurredAt,
        recorded: null,
        conflictId: null,
      });
      const price = paid.get(orderId);
      if (price === undefined)
        return items.map((item) => issue("unmatched", item, item.amount));
      const total = items.reduce((sum, item) => sum + item.amount, 0);
      const latest = items.reduce((a, b) =>
        b.event.occurredAt > a.event.occurredAt ? b : a,
      );
      return total > price ? [issue("over_refunded", latest, total)] : [];
    })
    .sort((a, b) => b.occurredAt - a.occurredAt);
}

/** Fixed units per US dollar: the demo makes no requests. */
const DEMO_RATES: Readonly<Record<string, number>> = {
  USD: 1,
  AUD: 1.52,
  BRL: 5.4,
  CAD: 1.38,
  CHF: 0.8,
  CNY: 7.1,
  CZK: 21,
  DKK: 6.4,
  EUR: 0.86,
  GBP: 0.75,
  HKD: 7.8,
  HUF: 335,
  IDR: 16_600,
  ILS: 3.3,
  INR: 88.5,
  JPY: 152,
  KRW: 1430,
  MXN: 18.4,
  MYR: 4.2,
  NOK: 10,
  NZD: 1.75,
  PHP: 58,
  PLN: 3.65,
  SEK: 9.4,
  SGD: 1.3,
  THB: 32.5,
  TRY: 42,
  TWD: 31,
  VND: 26_300,
  ZAR: 17.3,
};

/** Null if there is no rate to convert to this currency. */
function convertDemoFacts(
  facts: readonly DemoRevenueFact[],
  target: string,
): DemoRevenueFact[] | null {
  const to = DEMO_RATES[target];
  if (!to) return null;
  const unit = (currency: string) => 10 ** (currencyExponent(currency) ?? 0);
  return facts.map((item) => {
    const from = DEMO_RATES[item.currency];
    return {
      ...item,
      converted: from
        ? Math.round(
            (item.amount * to * unit(target)) / (from * unit(item.currency)),
          )
        : null,
    };
  });
}

/** The orders in `currency`, or all of them with their converted amounts. */
function demoCurrencyFacts(
  facts: readonly DemoRevenueFact[],
  { currency, convert }: Params,
) {
  if (convert === undefined) {
    if (!isRevenueCurrency(currency)) return null;
    return {
      currency,
      converted: false,
      facts: facts.filter((item) => item.currency === currency),
    };
  }
  if (!isRevenueCurrency(convert)) return null;
  const converted = convertDemoFacts(facts, convert);
  return converted && { currency: convert, converted: true, facts: converted };
}

export function demoReporting(
  siteId: string,
  facts: readonly DemoRevenueFact[],
  { currency, convert }: Params,
): { facts: readonly DemoRevenueFact[]; reporting: RevenueReporting } {
  const saved = getDemoSiteConfig(siteId).revenueReportCurrency;
  const siteCurrency = isRevenueCurrency(saved) ? saved : null;
  const target =
    convert ??
    (currency === undefined ? (siteCurrency ?? undefined) : undefined);
  const converted =
    target === undefined ? null : convertDemoFacts(facts, String(target));
  return {
    facts: converted ?? facts,
    reporting: {
      siteCurrency,
      currency: converted ? String(target) : null,
      originals: converted
        ? [...new Set(facts.map((item) => item.currency))].sort()
        : [],
      provisional: false,
      unavailable: target !== undefined && !converted,
    },
  };
}

function demoDimension(
  { event: { visit }, identity, kind, entryPath }: DemoRevenueFact,
  dimension: RevenueDimension,
): string | null {
  if (dimension === "kind") return kind ?? "";
  if (identity !== "visit") return null;
  return dimension === "entryPage"
    ? entryPath
    : demoVisitValue(visit, dimension);
}

/** The groups of each value, with their buyers counted once. */
function demoBreakdownGroups(
  facts: readonly DemoRevenueFact[],
  dimension: RevenueDimension,
  currencyOf: (item: DemoRevenueFact) => string,
) {
  const groups = new Map<
    string,
    ReturnType<typeof demoRevenueValueGroup> & {
      currency: string;
      buyers: Set<string>;
      conversionBuyers: Set<string>;
    }
  >();
  for (const item of facts) {
    const next = demoRevenueValueGroup(item, dimension);
    const currency = currencyOf(item);
    const key = JSON.stringify([next.fact, currency, next.value]);
    let group = groups.get(key);
    if (group) {
      group.facts += 1;
      group.amount += next.amount;
    } else {
      group = {
        ...next,
        currency,
        buyers: new Set(),
        conversionBuyers: new Set(),
      };
      groups.set(key, group);
    }
    if (item.fact !== "purchase" || item.identity !== "visit") continue;
    group.buyers.add(item.event.visit.visitorId);
    if (item.kind !== "renewal")
      group.conversionBuyers.add(item.event.visit.visitorId);
  }
  return [...groups.values()].map((group) => ({
    ...group,
    buyers: group.buyers.size,
    conversionBuyers: group.conversionBuyers.size,
  }));
}

function demoRevenueValueGroup(
  item: DemoRevenueFact,
  dimension: RevenueDimension,
) {
  return {
    fact: item.fact,
    facts: 1,
    amount: BigInt(item.converted ?? item.amount),
    value: demoDimension(item, dimension),
  };
}

export function demoVisitValue(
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
    case "utmSource":
      return visit.utmSource ?? "";
    case "utmMedium":
      return visit.utmMedium ?? "";
    // The demo sends no content or term.
    case "utmContent":
    case "utmTerm":
      return "";
    case "entryPage":
    case "purchasePage":
      return visit.pathname;
    case "hostname":
      return visit.hostname;
    case "country":
      return visit.country;
    case "device":
      return visit.deviceType;
  }
}

/** Trend buckets of the request, and the bucket of a time. */
export function demoRevenueBuckets(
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
  const { facts, reporting } = demoReporting(siteId, source.facts, params);
  const currencyOf = (item: DemoRevenueFact) =>
    item.converted === null ? item.currency : reporting.currency!;
  const seen = new Set<string>();
  const firstOrder = (item: DemoRevenueFact) => {
    const key = `${currencyOf(item)}:${item.event.visit.visitorId}`;
    if (item.fact !== "purchase" || item.identity !== "visit" || seen.has(key))
      return 0;
    seen.add(key);
    return 1;
  };
  const seenNew = new Set<string>();
  const firstNewOrder = (item: DemoRevenueFact) => {
    const key = `${currencyOf(item)}:${item.event.visit.visitorId}`;
    if (
      item.fact !== "purchase" ||
      item.identity !== "visit" ||
      item.kind === "renewal" ||
      seenNew.has(key)
    )
      return 0;
    seenNew.add(key);
    return 1;
  };
  const seenInBucket = new Set<string>();
  /** As `firstOrder` and `firstNewOrder`, once in each bucket. */
  const firstInBucket = (item: DemoRevenueFact, renewals: boolean) => {
    if (
      item.fact !== "purchase" ||
      item.identity !== "visit" ||
      (!renewals && item.kind === "renewal")
    )
      return 0;
    const key = [
      renewals,
      currencyOf(item),
      bucketOf(item.event.occurredAt),
      item.event.visit.visitorId,
    ].join(":");
    if (seenInBucket.has(key)) return 0;
    seenInBucket.add(key);
    return 1;
  };
  const refunds = source.filtered ? [] : demoRefundIssues(source.facts);
  // One order reported again with another amount, as a retry might.
  const retried = source.filtered
    ? undefined
    : source.facts.find((item) => item.fact === "purchase");
  const conflicts: RevenueIssue[] = retried
    ? [
        {
          issue: "conflicting_report",
          conflictId: 1,
          eventId: retried.event.eventId,
          orderId: retried.orderId,
          currency: retried.currency,
          exponent: currencyExponent(retried.currency),
          amountMinor: String(retried.amount + 100),
          occurredAt: retried.event.occurredAt,
          recorded: {
            currency: retried.currency,
            exponent: currencyExponent(retried.currency),
            amountMinor: String(retried.amount),
          },
        },
      ]
    : [];
  const issues = [...refunds, ...conflicts].sort(
    (a, b) => b.occurredAt - a.occurredAt,
  );
  const count = (kind: RevenueIssue["issue"]) =>
    issues.filter(({ issue }) => issue === kind).length;
  return {
    ok: true,
    data: buildRevenueReport(
      facts.map((item) => ({
        fact: item.fact,
        facts: 1,
        amount: BigInt(item.converted ?? item.amount),
        currency: currencyOf(item),
        bucket: bucketOf(item.event.occurredAt),
        identity: item.identity,
        buyers: firstOrder(item),
        conversionBuyers: firstNewOrder(item),
        bucketBuyers: firstInBucket(item, true),
        bucketConversionBuyers: firstInBucket(item, false),
        ordersWithoutVisitor:
          item.fact === "purchase" && item.identity !== "visit" ? 1 : 0,
      })),
      timestamps,
      source.visits && distinctVisitors(source.visits),
      source.visits &&
        timestamps.map((_, bucket) =>
          distinctVisitors(
            source.visits!.filter(
              (visit) => bucketOf(visit.startedAt) === bucket,
            ),
          ),
        ),
      source.filtered
        ? null
        : {
            unmatchedRefunds: count("unmatched"),
            currencyMismatchedRefunds: 0,
            overRefundedOrders: count("over_refunded"),
            conflictingReports: conflicts.length,
            issues: issues.slice(0, REFUND_ISSUE_LIMIT),
          },
      reporting,
    ),
  };
}

export function generateDemoRevenueBreakdown(siteId: string, params: Params) {
  const source = demoRevenueFacts(siteId, params);
  if (!source) return demoBadRequest("Invalid time window");
  const selected = demoCurrencyFacts(source.facts, params);
  if (!selected) return demoBadRequest("Invalid currency");
  const dimension = REVENUE_DIMENSIONS.find(
    (item) => item === params.dimension,
  );
  if (!dimension) return demoBadRequest("Invalid dimension");
  const { timestamps, bucketOf } = demoRevenueBuckets(source, params);
  const facts = selected.facts.filter(
    (item) => !selected.converted || item.converted !== null,
  );
  const limit = parseDemoLimit(params.limit, 50, 1, 200);
  if (params.interval !== undefined)
    return {
      ok: true,
      data: buildRevenueBreakdownTrend(
        facts.map((item) => ({
          ...demoRevenueValueGroup(item, dimension),
          bucket: bucketOf(item.event.occurredAt),
        })),
        limit,
        timestamps,
      ),
    };
  const groups = demoBreakdownGroups(facts, dimension, () => selected.currency);
  const visitorsOf = (values: readonly (string | null)[]) => {
    if (dimension === "kind" || !source.visits) return undefined;
    const visitors = new Map<string, number>();
    for (const value of values)
      if (value !== null)
        visitors.set(
          value,
          distinctVisitors(
            source.visits.filter(
              (visit) =>
                (dimension === "entryPage"
                  ? source.entryPathOf(visit)
                  : demoVisitValue(visit, dimension)) === value,
            ),
          ),
        );
    return visitors;
  };
  const key = REVENUE_SORT_KEYS.find((item) => item === params.sort);
  const breakdown = buildRevenueBreakdown(
    groups,
    limit,
    key && {
      sort: { key, direction: params.direction === "asc" ? "asc" : "desc" },
      visitors: visitorsOf([...new Set(groups.map((group) => group.value))]),
    },
  );
  const visitors = visitorsOf(breakdown.items.map((row) => row.value));
  return {
    ok: true,
    data: visitors ? withRevenueVisitors(breakdown, visitors) : breakdown,
  };
}

export function generateDemoRevenueCurrencyBreakdown(
  siteId: string,
  params: Params,
) {
  const source = demoRevenueFacts(siteId, params);
  if (!source) return demoBadRequest("Invalid time window");
  const dimension = REVENUE_DIMENSIONS.find(
    (item) => item === params.dimension,
  );
  if (!dimension) return demoBadRequest("Invalid dimension");
  const { facts, reporting } = demoReporting(siteId, source.facts, params);
  if (reporting.unavailable) return demoBadRequest("Revenue rates unavailable");
  const groups = demoBreakdownGroups(
    facts.filter(
      (item) =>
        params.currency === undefined || item.currency === params.currency,
    ),
    dimension,
    (item) => (item.converted === null ? item.currency : reporting.currency!),
  );
  return {
    ok: true as const,
    data: {
      converted:
        reporting.currency === null
          ? null
          : {
              originals: reporting.originals,
              provisional: reporting.provisional,
            },
      currencies: buildRevenueCurrencyBreakdown(
        groups,
        parseDemoLimit(params.limit, 20, 1, 100),
      ),
    },
  };
}

export function generateDemoRevenueDistribution(
  siteId: string,
  params: Params,
) {
  const source = demoRevenueFacts(siteId, params);
  if (!source) return demoBadRequest("Invalid time window");
  const selected = demoCurrencyFacts(source.facts, params);
  if (!selected) return demoBadRequest("Invalid currency");
  const amounts = selected.facts
    .filter(
      (item) =>
        item.fact === "purchase" &&
        (!selected.converted || item.converted !== null),
    )
    .map((item) => item.converted ?? item.amount);
  return {
    ok: true,
    data: buildRevenueOrderDistribution(
      revenueAmountGroups(amounts),
      selected.currency,
    ),
  };
}

export function generateDemoRevenueOrders(siteId: string, params: Params) {
  const source = demoRevenueFacts(siteId, params);
  if (!source) return demoBadRequest("Invalid time window");
  const selected = demoCurrencyFacts(source.facts, params);
  if (!selected) return demoBadRequest("Invalid currency");
  const state = REVENUE_REFUND_STATES.find((item) => item === params.refund);
  if (params.refund !== undefined && !state)
    return demoBadRequest("Invalid refund state");
  const link = REVENUE_IDENTITIES.find((item) => item === params.link);
  if (params.link !== undefined && !link)
    return demoBadRequest("Invalid link status");
  const { facts } = selected;
  const refunded = new Map<string, number>();
  const convertedRefunds = new Map<string, number>();
  const add = (map: Map<string, number>, orderId: string, amount: number) =>
    map.set(orderId, (map.get(orderId) ?? 0) + amount);
  for (const { fact, orderId, amount, converted } of facts) {
    if (fact !== "refund") continue;
    add(refunded, orderId, amount);
    add(convertedRefunds, orderId, converted ?? 0);
  }
  const orders = facts
    .filter((item) => {
      if (item.fact !== "purchase" || (link && item.identity !== link))
        return false;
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
        currency: item.currency,
        exponent: currencyExponent(item.currency),
        amountMinor: String(item.amount),
        refundedMinor: String(refunded.get(item.orderId) ?? 0),
        ...(selected.converted && {
          converted:
            item.converted === null
              ? null
              : {
                  amountMinor: String(item.converted),
                  refundedMinor: String(
                    convertedRefunds.get(item.orderId) ?? 0,
                  ),
                },
        }),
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
