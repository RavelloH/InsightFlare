import {
  ATTRIBUTION_DIMENSIONS,
  ATTRIBUTION_LOOKBACKS,
  ATTRIBUTION_MODELS,
  type AttributionConversion,
  type AttributionDimension,
  type AttributionModel,
  type AttributionTotals,
  type AttributionValueCredits,
  buildAttributionReport,
  DEFAULT_ATTRIBUTION_LOOKBACK,
  parseAttributionConversion,
} from "@/lib/attribution/report";
import { findSiteProfile } from "@/lib/demo/data/site-profiles";
import { fnv1a } from "@/lib/demo/generators/utils";
import { demoBadRequest, demoNotFound } from "@/lib/demo/realtime/envelope";
import { demoEventLinked } from "@/lib/demo/realtime/events-facts";
import { parseDemoLimit } from "@/lib/demo/realtime/filters";
import { siteGoals } from "@/lib/demo/realtime/goals";
import {
  demoReporting,
  demoRevenueFacts,
  demoSiteEvents,
  demoVisitValue,
} from "@/lib/demo/realtime/revenue";
import type { DemoVisitFact } from "@/lib/demo/realtime/types";
import { buildDemoUtmLabelPool } from "@/lib/demo/realtime/utm-dimensions";
import { eventKey } from "@/lib/edge/analytics/contract/event-identity";
import type { RevenueReporting } from "@/lib/revenue/report";

type Params = Record<string, string | number>;

const DAY_MS = 86_400_000;

interface DemoConversion {
  /** Null if the visit is not known. */
  readonly visit: DemoVisitFact | null;
  readonly occurredAt: number;
  readonly currency: string | null;
  readonly amount: number;
  readonly refunded: number;
}

interface DemoConversions {
  readonly conversions: readonly DemoConversion[];
  /** All visits in the window, whatever the filter. */
  readonly visits: readonly DemoVisitFact[];
  readonly reporting: RevenueReporting | null;
}

function demoOrders(siteId: string, params: Params): DemoConversions | null {
  const source = demoRevenueFacts(siteId, params);
  if (!source) return null;
  const { facts, reporting } = demoReporting(siteId, source.facts, params);
  const refunds = new Map<string, number>();
  for (const item of facts)
    if (item.fact === "refund")
      refunds.set(
        item.orderId,
        (refunds.get(item.orderId) ?? 0) + (item.converted ?? item.amount),
      );
  return {
    conversions: facts.flatMap((item) =>
      item.fact === "purchase" &&
      (item.kind !== "renewal" || String(params.renewals) === "1")
        ? [
            {
              visit: item.identity === "visit" ? item.event.visit : null,
              occurredAt: item.event.occurredAt,
              currency:
                item.converted === null ? item.currency : reporting.currency,
              amount: item.converted ?? item.amount,
              refunded: refunds.get(item.orderId) ?? 0,
            },
          ]
        : [],
    ),
    visits: source.allVisits,
    reporting,
  };
}

/** The first time that each visitor views the page, triggers the event or
 * reaches the goal. */
function demoVisitors(
  siteId: string,
  params: Params,
  conversion: Exclude<AttributionConversion, { kind: "purchase" }>,
): DemoConversions | null {
  const source = demoSiteEvents(siteId, params);
  if (!source) return null;
  const found =
    conversion.kind === "event"
      ? source.selected
          .filter(
            (event) =>
              demoEventLinked(event) &&
              eventKey(event.eventName, Boolean(event.system)) ===
                conversion.eventKey,
          )
          .map(({ visit, occurredAt }) => ({ visit, occurredAt }))
      : source.filteredVisits
          .filter(({ visitId, pathname }) =>
            conversion.kind === "page"
              ? pathname === conversion.path
              : // Demo goals are not in the demo events; some visits reach them.
                fnv1a(`${conversion.goalId}:${visitId}`) % 8 === 0,
          )
          .map((visit) => ({ visit, occurredAt: visit.startedAt }));
  const first = new Map<string, DemoConversion>();
  for (const { visit, occurredAt } of found) {
    const known = first.get(visit.visitorId);
    if (!known || occurredAt < known.occurredAt)
      first.set(visit.visitorId, {
        visit,
        occurredAt,
        currency: null,
        amount: 0,
        refunded: 0,
      });
  }
  return {
    conversions: [...first.values()],
    visits: source.visits,
    reporting: null,
  };
}

/** The first visit of every session of these visitors, oldest first. */
function demoEntries(
  visits: readonly DemoVisitFact[],
  visitors: ReadonlySet<string>,
) {
  const sessions = new Map<string, DemoVisitFact>();
  for (const visit of visits) {
    if (!visitors.has(visit.visitorId)) continue;
    const entry = sessions.get(visit.sessionId);
    if (!entry || visit.startedAt < entry.startedAt)
      sessions.set(visit.sessionId, visit);
  }
  const byVisitor = new Map<string, DemoVisitFact[]>();
  for (const entry of sessions.values()) {
    const own = byVisitor.get(entry.visitorId);
    if (own) own.push(entry);
    else byVisitor.set(entry.visitorId, [entry]);
  }
  for (const own of byVisitor.values())
    own.sort((a, b) => a.startedAt - b.startedAt);
  return byVisitor;
}

/** Reads a dimension of a touch. Demo visits have no UTM term and content, so
 * tagged ones get them from the values of the campaign page. */
function demoTouchReader(siteId: string, dimension: AttributionDimension) {
  const pool =
    dimension === "term" || dimension === "content"
      ? buildDemoUtmLabelPool(findSiteProfile(siteId), dimension)
      : [];
  return (visit: DemoVisitFact): string => {
    switch (dimension) {
      case "channel":
      case "referrer":
      case "campaign":
        return demoVisitValue(visit, dimension);
      case "landing":
        return visit.pathname;
      case "source":
        return visit.utmSource ?? "";
      case "medium":
        return visit.utmMedium ?? "";
      case "term":
      case "content":
        return visit.utmCampaign
          ? pool[fnv1a(`${dimension}:${visit.sessionId}`) % pool.length]!
          : "";
    }
  };
}

type Mutable<T> = { -readonly [K in keyof T]: T[K] };
type Credit = Mutable<AttributionValueCredits["models"][AttributionModel]>;

function attribute(
  { conversions, visits }: DemoConversions,
  readValue: (visit: DemoVisitFact) => string,
  lookbackMs: number,
) {
  const totals = new Map<string | null, Mutable<AttributionTotals>>();
  const visitorsOf = new Map<string | null, Set<string>>();
  const credits = new Map<
    string,
    {
      currency: string | null;
      value: string | null;
      models: Record<AttributionModel, Credit>;
    }
  >();
  const entries = demoEntries(
    visits,
    new Set(
      conversions.flatMap(({ visit }) => (visit ? [visit.visitorId] : [])),
    ),
  );
  for (const conversion of conversions) {
    const { visit, currency, amount, refunded } = conversion;
    const touches: (DemoVisitFact | null)[] = visit
      ? (entries.get(visit.visitorId) ?? []).filter(
          (entry) =>
            entry.startedAt <= visit.startedAt &&
            (entry.sessionId === visit.sessionId ||
              entry.startedAt >= visit.startedAt - lookbackMs),
        )
      : [];
    const first = touches[0];
    const total = totals.get(currency) ?? {
      currency,
      conversions: 0,
      visitors: 0,
      attributed: 0,
      gross: 0n,
      refunds: 0n,
      touches: 0,
      delayMs: 0,
    };
    totals.set(currency, total);
    total.conversions += 1;
    total.gross += BigInt(amount);
    total.refunds += BigInt(refunded);
    if (visit) {
      const visitors = visitorsOf.get(currency) ?? new Set<string>();
      visitorsOf.set(currency, visitors.add(visit.visitorId));
      total.visitors = visitors.size;
    }
    if (first) {
      total.attributed += 1;
      total.touches += touches.length;
      total.delayMs += Math.max(0, conversion.occurredAt - first.startedAt);
    } else touches.push(null);

    const count = touches.length;
    const nonDirect = touches.reduce(
      (found, touch, index) =>
        touch && demoVisitValue(touch, "channel") !== "direct" ? index : found,
      -1,
    );
    const credited = {
      last_non_direct: nonDirect < 0 ? count - 1 : nonDirect,
      last: count - 1,
      first: 0,
    };
    touches.forEach((touch, index) => {
      const value = touch && readValue(touch);
      const key = JSON.stringify([currency, value]);
      const row = credits.get(key) ?? {
        currency,
        value,
        models: Object.fromEntries(
          ATTRIBUTION_MODELS.map((model) => [
            model,
            { conversions: 0, gross: 0n, refunds: 0n },
          ]),
        ) as Record<AttributionModel, Credit>,
      };
      credits.set(key, row);
      // The first touches share what an amount leaves over.
      const share = (sum: number) =>
        BigInt(Math.floor(sum / count) + (index < sum % count ? 1 : 0));
      for (const model of ATTRIBUTION_MODELS) {
        const credit = row.models[model];
        if (model === "linear") {
          credit.conversions += 1 / count;
          credit.gross += share(amount);
          credit.refunds += share(refunded);
        } else if (credited[model] === index) {
          credit.conversions += 1;
          credit.gross += BigInt(amount);
          credit.refunds += BigInt(refunded);
        }
      }
    });
  }
  return { totals: [...totals.values()], credits: [...credits.values()] };
}

/** The demo knows no visits before the window, so journeys start in it. */
export function generateDemoAttributionReport(siteId: string, params: Params) {
  const conversion = parseAttributionConversion(
    String(params.conversion ?? "purchase"),
  );
  if (!conversion) return demoBadRequest("Invalid conversion");
  const dimension = ATTRIBUTION_DIMENSIONS.find(
    (item) => item === (params.dimension ?? "channel"),
  );
  if (!dimension) return demoBadRequest("Invalid dimension");
  const lookback = ATTRIBUTION_LOOKBACKS.find(
    (item) => item === Number(params.lookback ?? DEFAULT_ATTRIBUTION_LOOKBACK),
  );
  if (!lookback) return demoBadRequest("Invalid lookback");
  if (
    conversion.kind === "goal" &&
    !siteGoals(siteId).some((goal) => goal.id === conversion.goalId)
  )
    return demoNotFound("Goal not found");
  const source =
    conversion.kind === "purchase"
      ? demoOrders(siteId, params)
      : demoVisitors(siteId, params, conversion);
  if (!source) return demoBadRequest("Invalid time window");
  const { totals, credits } = attribute(
    source,
    demoTouchReader(siteId, dimension),
    lookback * DAY_MS,
  );
  return {
    ok: true,
    data: buildAttributionReport(
      totals,
      credits,
      source.reporting,
      parseDemoLimit(params.limit, 200, 1, 200),
    ),
  };
}
