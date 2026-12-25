import {
  type AdPlatformId,
  classifyReferrerSite,
  classifyTrafficChannel,
  type TrafficChannelId,
} from "@/lib/analytics/traffic-channel-rules";
import {
  ATTRIBUTION_PATH_STEPS,
  type BucketTotals,
  buildAttributionPathReport,
  type FlowTotals,
  PATH_DELAY_BOUNDS,
  PATH_SESSION_BOUNDS,
  type PathTotals,
} from "@/lib/attribution/paths";
import {
  ATTRIBUTION_COUNTINGS,
  ATTRIBUTION_DIMENSIONS,
  ATTRIBUTION_LOOKBACKS,
  ATTRIBUTION_MODELS,
  type AttributionConversion,
  type AttributionCounting,
  type AttributionDimension,
  type AttributionModel,
  type AttributionTotals,
  type AttributionValueCredits,
  buildAttributionReport,
  DEFAULT_ATTRIBUTION_COUNTING,
  DEFAULT_ATTRIBUTION_LOOKBACK,
  parseAttributionConversion,
  parseAttributionMatch,
} from "@/lib/attribution/report";
import { findSiteProfile } from "@/lib/demo/data/site-profiles";
import { fnv1a } from "@/lib/demo/generators/utils";
import { demoBadRequest, demoNotFound } from "@/lib/demo/realtime/envelope";
import { demoEventLinked } from "@/lib/demo/realtime/events-facts";
import { parseDemoLimit } from "@/lib/demo/realtime/filters";
import { siteGoals } from "@/lib/demo/realtime/goals";
import {
  demoComparableVisits,
  demoReporting,
  demoRevenueBuckets,
  demoRevenueFacts,
  demoSiteEvents,
  demoVisitValue,
  distinctVisitors,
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
  /** Null if the filter leaves no comparable visitors. */
  readonly comparable: readonly DemoVisitFact[] | null;
  readonly from: number;
  readonly to: number;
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
    comparable: source.visits,
    from: source.from,
    to: source.to,
    reporting,
  };
}

/** The IDs of the events or visits that a condition selects. */
function demoConditionMatches(
  siteId: string,
  { from, to }: Params,
  filterDsl: string,
): ReadonlySet<string> | null {
  const matches = demoSiteEvents(siteId, {
    from,
    to,
    __filterDsl: filterDsl,
    resolvedScope: "event",
  });
  if (!matches) return null;
  return new Set(
    demoComparableVisits(matches.filteredVisits, matches.filters)
      ? matches.filteredVisits.map(({ visitId }) => visitId)
      : matches.selected.map(({ eventId }) => eventId),
  );
}

/** Each time a visitor views the page, triggers the event or reaches the
 * goal, or only the first time of a visitor or session. */
function demoVisitors(
  siteId: string,
  params: Params,
  conversion: Exclude<AttributionConversion, { kind: "purchase" }>,
  counting: AttributionCounting,
): DemoConversions | null {
  const source = demoSiteEvents(siteId, params);
  if (!source) return null;
  const matches =
    conversion.kind === "filter"
      ? demoConditionMatches(siteId, params, conversion.filterDsl)
      : null;
  const events = source.selected.filter(
    (event) =>
      demoEventLinked(event) &&
      (conversion.kind === "event"
        ? eventKey(event.eventName, Boolean(event.system)) ===
          conversion.eventKey
        : matches?.has(event.eventId)),
  );
  const visits = source.filteredVisits.filter(({ visitId, pathname }) =>
    conversion.kind === "page"
      ? pathname === conversion.path
      : conversion.kind === "goal"
        ? // Demo goals are not in the demo events; some visits reach them.
          fnv1a(`${conversion.goalId}:${visitId}`) % 8 === 0
        : matches?.has(visitId),
  );
  const found = [
    ...events.map(({ visit, occurredAt }) => ({ visit, occurredAt })),
    ...visits.map((visit) => ({ visit, occurredAt: visit.startedAt })),
  ];
  const first = new Map<string, DemoConversion>();
  for (const [index, { visit, occurredAt }] of found.entries()) {
    const key = {
      visitor: visit.visitorId,
      session: visit.sessionId,
      every: String(index),
    }[counting];
    const known = first.get(key);
    if (!known || occurredAt < known.occurredAt)
      first.set(key, {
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
    comparable: demoComparableVisits(source.filteredVisits, source.filters),
    from: source.from,
    to: source.to,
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

const DEMO_AD_PLATFORMS: Partial<
  Record<TrafficChannelId, readonly AdPlatformId[]>
> = {
  paid_search: ["google", "google", "microsoft", "baidu"],
  paid_social: ["meta", "tiktok", "linkedin"],
  display: ["google"],
};

/** Demo visits have no query string that names the platform of an ad. */
function demoAdPlatform(visit: DemoVisitFact): string {
  const platforms = DEMO_AD_PLATFORMS[classifyTrafficChannel(visit)] ?? [];
  return platforms.length
    ? platforms[fnv1a(`platform:${visit.sessionId}`) % platforms.length]!
    : "";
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
      case "country":
      case "device":
        return demoVisitValue(visit, dimension);
      case "referrer_site":
        return classifyReferrerSite(demoVisitValue(visit, "referrer"));
      case "platform":
        return demoAdPlatform(visit);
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

/**
 * Sessions from before the window, oldest first. The demo has no visits there,
 * so some visitors get them, with the sources of other visits in the window.
 */
function demoEarlierEntries(
  visitor: DemoVisitFact,
  visits: readonly DemoVisitFact[],
  from: number,
): DemoVisitFact[] {
  const random = (name: string) => fnv1a(`${name}:${visitor.visitorId}`);
  const chance = random("earlier") % 100;
  const count = chance < 50 ? 0 : 1 + (random("sessions") % 6);
  return Array.from({ length: count }, (_, index) => {
    const { pathname, referrerHost, referrerUrl, ...source } =
      visits[random(`source-${index}`) % visits.length]!;
    return {
      ...visitor,
      pathname,
      referrerHost,
      referrerUrl,
      utmSource: source.utmSource,
      utmMedium: source.utmMedium,
      utmCampaign: source.utmCampaign,
      visitId: `${visitor.visitorId}:earlier-${index}`,
      sessionId: `${visitor.visitorId}:earlier-${index}`,
      startedAt: from - 1 - (random(`time-${index}`) % (12 * DAY_MS)),
    };
  }).sort((a, b) => a.startedAt - b.startedAt);
}

/** Each conversion with its touches, oldest first. */
function demoJourneys(
  { conversions, visits, from }: DemoConversions,
  lookbackMs: number,
) {
  const entries = demoEntries(
    visits,
    new Set(
      conversions.flatMap(({ visit }) => (visit ? [visit.visitorId] : [])),
    ),
  );
  return conversions.map((conversion) => {
    const { visit } = conversion;
    const touches = visit
      ? [
          ...demoEarlierEntries(visit, visits, from),
          ...(entries.get(visit.visitorId) ?? []),
        ].filter(
          (entry) =>
            entry.startedAt <= visit.startedAt &&
            (entry.sessionId === visit.sessionId ||
              entry.startedAt >= visit.startedAt - lookbackMs),
        )
      : [];
    const first = touches[0];
    return {
      conversion,
      touches,
      delayMs: first ? Math.max(0, conversion.occurredAt - first.startedAt) : 0,
    };
  });
}

type Mutable<T> = { -readonly [K in keyof T]: T[K] };
type Credit = Mutable<AttributionValueCredits["models"][AttributionModel]>;

function attribute(
  source: DemoConversions,
  readValue: (visit: DemoVisitFact) => string,
  lookbackMs: number,
  bucketOf: (time: number) => number,
  /** The touches whose credits count. The others still take part. */
  matches: ((visit: DemoVisitFact) => boolean) | null,
) {
  const totals = new Map<string | null, Mutable<AttributionTotals>>();
  const visitorsOf = new Map<string | null, Set<string>>();
  const credits = new Map<
    string,
    {
      currency: string | null;
      value: string | null;
      bucket: number;
      models: Record<AttributionModel, Credit>;
    }
  >();
  for (const journey of demoJourneys(source, lookbackMs)) {
    const { conversion, delayMs } = journey;
    const { visit, currency, amount, refunded } = conversion;
    const touches: (DemoVisitFact | null)[] = [...journey.touches];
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
    if (touches.length) {
      total.attributed += 1;
      total.touches += touches.length;
      total.delayMs += delayMs;
    } else touches.push(null);

    const bucket = bucketOf(conversion.occurredAt);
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
      if (matches && !(touch && matches(touch))) return;
      const value = touch && readValue(touch);
      const key = JSON.stringify([currency, value, bucket]);
      const row = credits.get(key) ?? {
        currency,
        value,
        bucket,
        models: Object.fromEntries(
          ATTRIBUTION_MODELS.map((model) => [
            model,
            { conversions: 0, gross: 0n, refunds: 0n },
          ]),
        ) as Record<AttributionModel, Credit>,
      };
      credits.set(key, row);
      // The first touch gets what an amount leaves over.
      const share = (sum: number) =>
        BigInt(Math.floor(sum / count) + (index ? 0 : sum % count));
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

/** Paths beyond the limit in every order are added up. */
function limitPaths(paths: readonly PathTotals[], limit: number): PathTotals[] {
  const currencies = new Set(paths.map(({ currency }) => currency));
  return [...currencies].flatMap((currency) => {
    const own = paths.filter((path) => path.currency === currency);
    const known = own.filter(({ steps }) => steps?.length);
    const sizes: ((path: PathTotals) => number)[] = [
      ({ conversions }) => conversions,
      ({ gross }) => Number(gross),
      ({ gross, refunds }) => Number(gross - refunds),
    ];
    const kept = new Set(
      sizes.flatMap((size) =>
        [...known]
          .sort((a, b) => size(b) - size(a))
          .slice(0, limit)
          .filter((path) => size(path) > 0),
      ),
    );
    const rest = known.filter((path) => !kept.has(path));
    const other = rest.reduce<PathTotals | null>(
      (sum, path) => ({
        currency,
        steps: null,
        earlier: false,
        paths: (sum?.paths ?? 0) + 1,
        conversions: (sum?.conversions ?? 0) + path.conversions,
        gross: (sum?.gross ?? 0n) + path.gross,
        refunds: (sum?.refunds ?? 0n) + path.refunds,
        delayMs: (sum?.delayMs ?? 0) + path.delayMs,
      }),
      null,
    );
    return [
      ...own.filter((path) => !path.steps?.length || kept.has(path)),
      ...(other ? [other] : []),
    ];
  });
}

/** Counts the last touches before each conversion, in order. */
function demoPaths(
  source: DemoConversions,
  readValue: (visit: DemoVisitFact) => string,
  lookbackMs: number,
) {
  const paths = new Map<string, Mutable<PathTotals>>();
  const flows = new Map<string, Mutable<FlowTotals>>();
  const buckets = new Map<string, Mutable<BucketTotals>>();
  /** The totals of a key, which start with these values. */
  const at = <Total>(
    totals: Map<string, Total>,
    key: readonly unknown[],
    empty: Total,
  ): Total => {
    const id = JSON.stringify(key);
    const known = totals.get(id);
    if (known) return known;
    totals.set(id, empty);
    return empty;
  };
  for (const { conversion, touches, delayMs } of demoJourneys(
    source,
    lookbackMs,
  )) {
    const { currency } = conversion;
    const amount = BigInt(conversion.amount);
    const steps = touches.slice(-ATTRIBUTION_PATH_STEPS).map(readValue);
    const earlier = touches.length > ATTRIBUTION_PATH_STEPS;
    const path = at(paths, [currency, steps, earlier], {
      currency,
      steps,
      earlier,
      paths: 1,
      conversions: 0,
      gross: 0n,
      refunds: 0n,
      delayMs: 0,
    });
    path.conversions += 1;
    path.gross += amount;
    path.refunds += BigInt(conversion.refunded);
    path.delayMs += delayMs;
    if (!touches.length) continue;
    const named = [...(earlier ? [null] : []), ...steps];
    named.forEach((from, index) => {
      const position = named.length - index;
      const target = named[index + 1] ?? null;
      const flow = at(flows, [currency, position, from, target], {
        currency,
        position,
        source: from,
        target,
        conversions: 0,
        gross: 0n,
      });
      flow.conversions += 1;
      flow.gross += amount;
    });
    for (const [kind, bounds, value] of [
      ["sessions", PATH_SESSION_BOUNDS, touches.length],
      ["delays", PATH_DELAY_BOUNDS, delayMs],
    ] as const) {
      const index = bounds.filter((bound) => bound <= value).length - 1;
      at(buckets, [currency, kind, index], {
        currency,
        kind,
        index,
        conversions: 0,
      }).conversions += 1;
    }
  }
  return {
    paths: [...paths.values()],
    flows: [...flows.values()],
    buckets: [...buckets.values()],
  };
}

/** What both reports are about, or a response that says what is wrong. */
function readDemoRequest(siteId: string, params: Params) {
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
  const counting = ATTRIBUTION_COUNTINGS.find(
    (item) => item === (params.counting ?? DEFAULT_ATTRIBUTION_COUNTING),
  );
  if (!counting) return demoBadRequest("Invalid counting");
  if (
    conversion.kind === "goal" &&
    !siteGoals(siteId).some((goal) => goal.id === conversion.goalId)
  )
    return demoNotFound("Goal not found");
  const source =
    conversion.kind === "purchase"
      ? demoOrders(siteId, params)
      : demoVisitors(siteId, params, conversion, counting);
  if (!source) return demoBadRequest("Invalid time window");
  return {
    source,
    dimension,
    readValue: demoTouchReader(siteId, dimension),
    lookbackMs: lookback * DAY_MS,
    limit: parseDemoLimit(params.limit, 200, 1, 200),
  };
}

export function generateDemoAttributionPaths(siteId: string, params: Params) {
  const request = readDemoRequest(siteId, params);
  if (!("source" in request)) return request;
  const { source, readValue, lookbackMs } = request;
  const { paths, buckets, flows } = demoPaths(source, readValue, lookbackMs);
  return {
    ok: true,
    data: buildAttributionPathReport(
      limitPaths(paths, request.limit),
      buckets,
      request.dimension === "channel" ? flows : null,
      source.reporting,
      lookbackMs,
    ),
  };
}

export function generateDemoAttributionReport(siteId: string, params: Params) {
  const request = readDemoRequest(siteId, params);
  if (!("source" in request)) return request;
  const { source, readValue, lookbackMs, limit } = request;
  const match =
    params.credited === undefined
      ? undefined
      : parseAttributionMatch(String(params.credited));
  if (match === null) return demoBadRequest("Invalid credited sessions");
  const readMatched = match && demoTouchReader(siteId, match.dimension);
  const buckets =
    params.interval === undefined ? null : demoRevenueBuckets(source, params);
  const { totals, credits } = attribute(
    source,
    readValue,
    lookbackMs,
    buckets ? buckets.bucketOf : () => 0,
    readMatched ? (visit) => readMatched(visit) === match.value : null,
  );
  return {
    ok: true,
    data: buildAttributionReport(
      totals,
      credits,
      source.reporting,
      limit,
      buckets
        ? {
            timestamps: buckets.timestamps,
            visitors: source.comparable && distinctVisitors(source.comparable),
          }
        : undefined,
    ),
  };
}
