import type { StoredEventSource } from "@insightflare/sdk-core/registry";

import { DEMO_REVENUE_PROFILES } from "@/lib/demo/data/revenue-profiles";
import { fnv1a } from "@/lib/demo/generators/utils";
import type { DemoVisitFact } from "@/lib/demo/realtime/types";
import { eventKey } from "@/lib/edge/analytics/contract/event-identity";
import type { RevenueIdentity } from "@/lib/revenue/report";

export interface DemoCustomEventFact {
  eventId: string;
  eventName: string;
  system?: boolean;
  source?: StoredEventSource;
  properties?: Readonly<Record<string, unknown>>;
  occurredAt: number;
  receivedAt: number;
  sequence: number;
  visit: DemoVisitFact;
}

/** Seeded custom facts are browser events; generated system purchases/refunds are server events. */
export function demoEventFilterFields(
  event: Pick<DemoCustomEventFact, "eventName" | "system" | "source">,
) {
  return {
    "event.name": event.system ? undefined : event.eventName,
    "event.key": eventKey(event.eventName, Boolean(event.system)),
    "event.source": event.source ?? (event.system ? "server" : "browser"),
  };
}

function demoCustomEventOccurredAt(visit: DemoVisitFact): number {
  // The seeded inverse-CDF sampler can produce fractional milliseconds.
  // Match the real event-record API contract used by strict list refresh.
  return Math.floor(
    Math.min(
      visit.startedAt + 1000,
      visit.startedAt + Math.max(1000, visit.durationMs),
    ),
  );
}

export function createDemoCustomEventFacts(
  visits: DemoVisitFact[],
): DemoCustomEventFact[] {
  const eventCounters = new Map<string, number>();
  return visits
    .filter((visit) => visit.eventType.trim().toLowerCase() !== "pageview")
    .map((visit) => {
      const sequence = (eventCounters.get(visit.visitId) ?? 0) + 1;
      eventCounters.set(visit.visitId, sequence);
      const occurredAt = demoCustomEventOccurredAt(visit);
      return {
        eventId: `${visit.visitId}:${visit.eventType}`,
        eventName: visit.eventType,
        occurredAt,
        receivedAt: occurredAt + 120,
        sequence,
        visit,
      };
    })
    .sort(
      (left, right) =>
        right.occurredAt - left.occurredAt ||
        right.eventId.localeCompare(left.eventId),
    );
}

/** A few orders arrive without a usable visit ID, as on a real site. */
export function demoOrderIdentity(orderId: string): RevenueIdentity {
  const score = fnv1a(`identity:${orderId}`) % 40;
  return score === 0 ? "none" : score === 1 ? "missing" : "visit";
}

/** Whether the visit of the event is known. */
export const demoEventLinked = ({ system, properties }: DemoCustomEventFact) =>
  !system || demoOrderIdentity(String(properties?.orderId)) === "visit";

/** Trusted business facts of what a demo site sells. These are separate events
 * associated with existing visits, never additional page views. The ordinary
 * browser purchase remains an ordinary event. */
export function createDemoSiteEventFacts(
  siteId: string,
  visits: DemoVisitFact[],
  from: number,
  to: number,
  includeSystem = true,
): DemoCustomEventFact[] {
  const events = createDemoCustomEventFacts(visits);
  const profile = DEMO_REVENUE_PROFILES[siteId];
  if (!profile || !includeSystem) return events;
  for (const purchase of [...events]) {
    if (purchase.eventName !== profile.eventName) continue;
    const score = fnv1a(purchase.eventId);
    if (Math.floor(score / 65_536) % profile.every !== 0) continue;
    const { currency, min, span } =
      profile.prices[score % profile.prices.length]!;
    const amountMinor = min + (score % span);
    const orderId = "order-" + purchase.visit.visitId;
    const kind = profile.kinds[Math.floor(score / 256) % profile.kinds.length];
    const fact = {
      ...purchase,
      eventId: purchase.eventId + ":system:purchase",
      eventName: "@purchase",
      system: true,
      properties: {
        orderId,
        currency,
        amountMinor,
        ...(kind ? { kind } : {}),
        // Extra properties of the site itself.
        productId: `sku_${score % 97}`,
        paymentMethod: ["card", "paypal", "apple_pay"][score % 3],
        ...(score % 4 === 0 ? { coupon: "WELCOME10" } : {}),
      },
    };
    if (fact.occurredAt >= from && fact.occurredAt < to) events.push(fact);
    if (score % 7 === 0) {
      const occurredAt = fact.occurredAt + 120;
      if (occurredAt >= from && occurredAt < to)
        events.push({
          ...fact,
          eventId: purchase.eventId + ":system:refund",
          eventName: "@refund",
          occurredAt,
          receivedAt: occurredAt + 120,
          sequence: fact.sequence + 1,
          properties: {
            orderId,
            currency,
            amountMinor:
              score % 14 === 0 ? amountMinor : Math.floor(amountMinor / 2),
            refundId: "refund-" + purchase.visit.visitId,
          },
        });
    }
    // A few refunds do not add up, so that the data checks have something.
    const extra =
      score % 70 === 0
        ? { orderId, refundId: "refund-again-" + purchase.visit.visitId }
        : score % 53 === 7
          ? {
              orderId: orderId + "-unknown",
              refundId: "refund-unknown-" + purchase.visit.visitId,
            }
          : null;
    const extraAt = fact.occurredAt + 240;
    if (extra && extraAt >= from && extraAt < to)
      events.push({
        ...fact,
        eventId: purchase.eventId + ":system:refund-check",
        eventName: "@refund",
        occurredAt: extraAt,
        receivedAt: extraAt + 120,
        sequence: fact.sequence + 2,
        properties: {
          ...extra,
          currency,
          amountMinor: Math.floor(amountMinor / 2),
        },
      });
  }
  return events.sort(
    (a, b) => b.occurredAt - a.occurredAt || b.eventId.localeCompare(a.eventId),
  );
}

/** The orders and refunds that a site links to these visits. */
export const createDemoLinkedOrderFacts = (
  siteId: string,
  visits: DemoVisitFact[],
): DemoCustomEventFact[] =>
  createDemoSiteEventFacts(siteId, visits, -Infinity, Infinity).filter(
    (event) => event.system && demoEventLinked(event),
  );
