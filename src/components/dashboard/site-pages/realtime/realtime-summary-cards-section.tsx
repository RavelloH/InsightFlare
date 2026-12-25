import { memo, useMemo, useState } from "react";

import { OverviewPagesSection } from "@/components/dashboard/site-pages/overview/pages-section";
import {
  type ClientDimensionCardTab,
  type GeoDimensionCardTab,
  type OverviewPagesSectionLazyCardData,
  type PageCardTab,
  type SourceCardTab,
} from "@/components/dashboard/site-pages/overview/types";
import {
  buildLocalityLocationValue,
  buildRegionLocationValue,
  parseGeoLocationValue,
} from "@/lib/analytics/geo-location";
import type { OverviewTabRows } from "@/lib/dashboard/client/data/index";
import { parseFilterDocumentFromSearchParams } from "@/lib/dashboard/query-state";
import type { FilterDocument } from "@/lib/filter-contract/index";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
import type { RealtimeVisit } from "@/lib/realtime/types";
const DIRECT_REFERRER_FILTER_VALUE = "__direct__";
interface RealtimeSummaryCardsSectionProps {
  locale: Locale;
  messages: AppMessages;
  siteId: string;
  siteDomain: string;
  visits: RealtimeVisit[];
  filters: FilterDocument;
}
interface SessionBoundary {
  entryPath: string;
  exitPath: string;
  visitorId: string;
}
function sessionKeyOf(visit: RealtimeVisit): string {
  return (
    visit.sessionId.trim() || visit.visitId.trim() || visit.visitorId.trim()
  );
}
function compareVisitStart(left: RealtimeVisit, right: RealtimeVisit): number {
  if (left.startedAt !== right.startedAt) {
    return left.startedAt - right.startedAt;
  }
  return left.visitId.localeCompare(right.visitId);
}
function compareVisitEnd(left: RealtimeVisit, right: RealtimeVisit): number {
  if (left.lastActivityAt !== right.lastActivityAt) {
    return right.lastActivityAt - left.lastActivityAt;
  }
  return left.visitId.localeCompare(right.visitId);
}
function buildSessionBoundaries(
  visits: RealtimeVisit[],
): Map<string, SessionBoundary> {
  const boundaryBySession = new Map<
    string,
    {
      entryVisit: RealtimeVisit;
      exitVisit: RealtimeVisit;
    }
  >();

  for (const visit of visits) {
    const sessionKey = sessionKeyOf(visit);
    const existing = boundaryBySession.get(sessionKey);
    if (!existing) {
      boundaryBySession.set(sessionKey, {
        entryVisit: visit,
        exitVisit: visit,
      });
      continue;
    }

    if (compareVisitStart(visit, existing.entryVisit) < 0) {
      existing.entryVisit = visit;
    }
    if (compareVisitEnd(visit, existing.exitVisit) < 0) {
      existing.exitVisit = visit;
    }
  }

  return new Map(
    Array.from(boundaryBySession.entries()).map(([key, value]) => [
      key,
      {
        entryPath: value.entryVisit.pathname.trim() || "/",
        exitPath: value.exitVisit.pathname.trim() || "/",
        visitorId: value.entryVisit.visitorId.trim(),
      },
    ]),
  );
}
function resolveParsedRegionValue(value: string | null | undefined): string {
  const parsed = parseGeoLocationValue(value);
  if (!parsed?.regionCode && !parsed?.regionName) return "";
  return buildRegionLocationValue(
    parsed.countryCode,
    parsed.regionCode ?? parsed.regionName ?? "",
    parsed.regionName ?? parsed.regionCode ?? "",
  );
}
function resolveParsedLocalityValue(value: string | null | undefined): string {
  const parsed = parseGeoLocationValue(value);
  if (parsed?.level !== "locality" || !parsed.localityName) return "";
  return buildLocalityLocationValue(
    parsed.countryCode,
    parsed.regionCode ?? parsed.regionName ?? "",
    parsed.regionName ?? parsed.regionCode ?? "",
    parsed.localityName,
  );
}
function resolveVisitRegionValue(visit: RealtimeVisit): string {
  const encodedRegion = resolveParsedRegionValue(visit.region);
  if (encodedRegion) return encodedRegion;

  const encodedCityRegion = resolveParsedRegionValue(visit.city);
  if (encodedCityRegion) return encodedCityRegion;

  const country = visit.country.trim().toUpperCase();
  if (!country) return "";
  return buildRegionLocationValue(country, visit.regionCode, visit.region);
}
function resolveVisitCityValue(visit: RealtimeVisit): string {
  const encodedCity = resolveParsedLocalityValue(visit.city);
  if (encodedCity) return encodedCity;

  const country = visit.country.trim().toUpperCase();
  if (!country) return "";
  return buildLocalityLocationValue(
    country,
    visit.regionCode,
    visit.region,
    visit.city,
  );
}
interface VisitDimensionSpec {
  getValue: (visit: RealtimeVisit) => string;
  emptyLabel: string;
  emptyKey?: string;
  resolveLabel?: (value: string) => string;
}
interface VisitDimensionBucket {
  label: string;
  views: number;
  sessionIds: Set<string>;
  visitorIds: Set<string>;
}
function finalizeVisitDimensionBuckets(
  buckets: Map<string, VisitDimensionBucket>,
): OverviewTabRows {
  return Array.from(buckets.entries())
    .map(([key, bucket]) => ({
      label: bucket.label || key,
      views: bucket.views,
      sessions: bucket.sessionIds.size,
      visitors: bucket.visitorIds.size,
    }))
    .sort((left, right) => {
      if (right.views !== left.views) return right.views - left.views;
      if (right.sessions !== left.sessions)
        return right.sessions - left.sessions;
      return left.label.localeCompare(right.label);
    });
}
function aggregateVisitDimension(
  visits: RealtimeVisit[],
  spec: VisitDimensionSpec,
): OverviewTabRows {
  const buckets = new Map<string, VisitDimensionBucket>();

  for (const visit of visits) {
    const sessionKey = sessionKeyOf(visit);
    const visitorId = visit.visitorId.trim();
    const value = spec.getValue(visit).trim();
    const key = value || spec.emptyKey || "__empty__";

    const bucket = buckets.get(key) ?? {
      label: value,
      views: 0,
      sessionIds: new Set<string>(),
      visitorIds: new Set<string>(),
    };
    bucket.label = spec.resolveLabel
      ? spec.resolveLabel(value)
      : value || spec.emptyLabel;
    bucket.views += 1;
    bucket.sessionIds.add(sessionKey);
    if (visitorId) bucket.visitorIds.add(visitorId);
    buckets.set(key, bucket);
  }

  return finalizeVisitDimensionBuckets(buckets);
}
function aggregateSessionBoundaryRows(
  sessionKeys: Iterable<string>,
  sessionBoundaries: Map<string, SessionBoundary>,
  getValue: (boundary: SessionBoundary) => string,
  options: {
    emptyLabel: string;
    emptyKey?: string;
    resolveLabel?: (value: string) => string;
  },
): OverviewTabRows {
  const buckets = new Map<
    string,
    {
      label: string;
      views: number;
      sessionIds: Set<string>;
      visitorIds: Set<string>;
    }
  >();

  for (const sessionKey of sessionKeys) {
    const boundary = sessionBoundaries.get(sessionKey);
    if (!boundary) continue;

    const value = getValue(boundary).trim();
    const key = value || options.emptyKey || "__empty__";
    const bucket = buckets.get(key) ?? {
      label: value,
      views: 0,
      sessionIds: new Set<string>(),
      visitorIds: new Set<string>(),
    };

    bucket.label = options.resolveLabel
      ? options.resolveLabel(value)
      : value || options.emptyLabel;
    bucket.views += 1;
    bucket.sessionIds.add(sessionKey);
    const visitorId = boundary.visitorId;
    if (visitorId) bucket.visitorIds.add(visitorId);
    buckets.set(key, bucket);
  }

  return Array.from(buckets.values())
    .map((bucket) => ({
      label: bucket.label,
      views: bucket.views,
      sessions: bucket.sessionIds.size,
      visitors: bucket.visitorIds.size,
    }))
    .sort((left, right) => {
      if (right.views !== left.views) return right.views - left.views;
      if (right.sessions !== left.sessions)
        return right.sessions - left.sessions;
      return left.label.localeCompare(right.label);
    });
}
let nextRealtimeCardDataResolverKey = 0;

export interface RealtimeCardDataResolver extends OverviewPagesSectionLazyCardData {
  readonly key: string;
}

export function createRealtimeCardDataResolver(
  visits: RealtimeVisit[],
  messages: AppMessages,
): RealtimeCardDataResolver {
  const key = `realtime:${++nextRealtimeCardDataResolverKey}`;
  const pageCache = new Map<PageCardTab, OverviewTabRows>();
  const sourceCache = new Map<SourceCardTab, OverviewTabRows | undefined>();
  const clientCache = new Map<ClientDimensionCardTab, OverviewTabRows>();
  const geoCache = new Map<GeoDimensionCardTab, OverviewTabRows>();
  let sessionBoundaries: Map<string, SessionBoundary> | null = null;

  const getSessionBoundaries = () => {
    sessionBoundaries ??= buildSessionBoundaries(visits);
    return sessionBoundaries;
  };

  const getPageRows = (tab: PageCardTab): OverviewTabRows => {
    const cached = pageCache.get(tab);
    if (cached) return cached;

    let rows: OverviewTabRows;
    switch (tab) {
      case "path":
        rows = aggregateVisitDimension(visits, {
          getValue: (visit) => visit.pathname,
          emptyLabel: "/",
          resolveLabel: (value) => value || "/",
        });
        break;
      case "query":
        rows = [];
        break;
      case "title":
        rows = aggregateVisitDimension(visits, {
          getValue: (visit) => visit.title,
          emptyLabel: messages.common.unknown,
        });
        break;
      case "hostname":
        rows = aggregateVisitDimension(visits, {
          getValue: (visit) => visit.hostname,
          emptyLabel: messages.common.unknown,
        });
        break;
      case "entry": {
        const boundaries = getSessionBoundaries();
        rows = aggregateSessionBoundaryRows(
          boundaries.keys(),
          boundaries,
          (boundary) => boundary.entryPath,
          {
            emptyLabel: "/",
            resolveLabel: (value) => value || "/",
          },
        );
        break;
      }
      case "exit": {
        const boundaries = getSessionBoundaries();
        rows = aggregateSessionBoundaryRows(
          boundaries.keys(),
          boundaries,
          (boundary) => boundary.exitPath,
          {
            emptyLabel: "/",
            resolveLabel: (value) => value || "/",
          },
        );
        break;
      }
    }

    pageCache.set(tab, rows);
    return rows;
  };

  const getSourceRows = (tab: SourceCardTab): OverviewTabRows | undefined => {
    if (sourceCache.has(tab)) return sourceCache.get(tab);

    let rows: OverviewTabRows | undefined;
    switch (tab) {
      case "domain":
        rows = aggregateVisitDimension(visits, {
          getValue: (visit) => visit.referrerHost,
          emptyLabel: messages.overview.direct,
          emptyKey: DIRECT_REFERRER_FILTER_VALUE,
          resolveLabel: (value) => value || messages.overview.direct,
        });
        break;
      case "link":
        rows = aggregateVisitDimension(visits, {
          getValue: (visit) => visit.referrerUrl,
          emptyLabel: messages.overview.direct,
          emptyKey: DIRECT_REFERRER_FILTER_VALUE,
          resolveLabel: (value) => value || messages.overview.direct,
        });
        break;
      case "channel":
        rows = undefined;
        break;
    }

    sourceCache.set(tab, rows);
    return rows;
  };

  const getClientRows = (tab: ClientDimensionCardTab): OverviewTabRows => {
    const cached = clientCache.get(tab);
    if (cached) return cached;

    let rows: OverviewTabRows;
    switch (tab) {
      case "browser":
        rows = aggregateVisitDimension(visits, {
          getValue: (visit) => visit.browser,
          emptyLabel: messages.common.unknown,
        });
        break;
      case "osVersion":
        rows = aggregateVisitDimension(visits, {
          getValue: (visit) => visit.osVersion,
          emptyLabel: messages.common.unknown,
        });
        break;
      case "deviceType":
        rows = aggregateVisitDimension(visits, {
          getValue: (visit) => visit.deviceType,
          emptyLabel: messages.common.unknown,
        });
        break;
      case "language":
        rows = aggregateVisitDimension(visits, {
          getValue: (visit) => visit.language,
          emptyLabel: messages.common.unknown,
        });
        break;
      case "screenSize":
        rows = aggregateVisitDimension(visits, {
          getValue: (visit) => visit.screenSize,
          emptyLabel: messages.common.unknown,
        });
        break;
    }

    clientCache.set(tab, rows);
    return rows;
  };

  const getGeoRows = (tab: GeoDimensionCardTab): OverviewTabRows => {
    const cached = geoCache.get(tab);
    if (cached) return cached;

    let rows: OverviewTabRows;
    switch (tab) {
      case "country":
        rows = aggregateVisitDimension(visits, {
          getValue: (visit) => visit.country,
          emptyLabel: messages.common.unknown,
        });
        break;
      case "region":
        rows = aggregateVisitDimension(visits, {
          getValue: resolveVisitRegionValue,
          emptyLabel: messages.common.unknown,
        });
        break;
      case "city":
        rows = aggregateVisitDimension(visits, {
          getValue: resolveVisitCityValue,
          emptyLabel: messages.common.unknown,
        });
        break;
      case "continent":
        rows = aggregateVisitDimension(visits, {
          getValue: (visit) => visit.continent,
          emptyLabel: messages.common.unknown,
        });
        break;
      case "timezone":
        rows = aggregateVisitDimension(visits, {
          getValue: (visit) => visit.timezone,
          emptyLabel: messages.common.unknown,
        });
        break;
      case "organization":
        rows = aggregateVisitDimension(visits, {
          getValue: (visit) => visit.organization,
          emptyLabel: messages.common.unknown,
        });
        break;
    }

    geoCache.set(tab, rows);
    return rows;
  };

  return {
    key,
    hasSourceChannel: false,
    getPageRows,
    getSourceRows,
    getClientRows,
    getGeoRows,
  };
}
function sameVisitArrayReferences(
  left: readonly RealtimeVisit[],
  right: readonly RealtimeVisit[],
): boolean {
  if (left === right) return true;
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i++) {
    if (left[i] !== right[i]) return false;
  }
  return true;
}

function areOverviewTabRowsEqual(
  left: OverviewTabRows | undefined,
  right: OverviewTabRows | undefined,
): boolean {
  if (left === right) return true;
  if (!left || !right || left.length !== right.length) return false;
  for (let i = 0; i < left.length; i++) {
    const a = left[i]!;
    const b = right[i]!;
    if (
      a.label !== b.label ||
      a.views !== b.views ||
      a.sessions !== b.sessions ||
      a.visitors !== b.visitors
    ) {
      return false;
    }
  }
  return true;
}

export function createRealtimeCardRevisionController() {
  let lastVisits: RealtimeVisit[] | null = null;
  let lastMessages: AppMessages | null = null;
  let currentKey = "";
  let currentOverride: OverviewPagesSectionLazyCardData | null = null;
  let requestedPageTabs = new Map<PageCardTab, OverviewTabRows>();
  let requestedSourceTabs = new Map<
    SourceCardTab,
    OverviewTabRows | undefined
  >();
  let requestedClientTabs = new Map<ClientDimensionCardTab, OverviewTabRows>();
  let requestedGeoTabs = new Map<GeoDimensionCardTab, OverviewTabRows>();

  const wrapResolver = (
    resolver: RealtimeCardDataResolver,
  ): OverviewPagesSectionLazyCardData => ({
    hasSourceChannel: resolver.hasSourceChannel,
    getPageRows(tab) {
      const rows = resolver.getPageRows(tab);
      requestedPageTabs.set(tab, rows);
      return rows;
    },
    getSourceRows(tab) {
      const rows = resolver.getSourceRows(tab);
      requestedSourceTabs.set(tab, rows);
      return rows;
    },
    getClientRows(tab) {
      const rows = resolver.getClientRows(tab);
      requestedClientTabs.set(tab, rows);
      return rows;
    },
    getGeoRows(tab) {
      const rows = resolver.getGeoRows(tab);
      requestedGeoTabs.set(tab, rows);
      return rows;
    },
  });

  const haveRequestedTabsChanged = (
    nextResolver: RealtimeCardDataResolver,
  ): boolean => {
    for (const [tab, prevRows] of requestedPageTabs) {
      if (!areOverviewTabRowsEqual(prevRows, nextResolver.getPageRows(tab))) {
        return true;
      }
    }
    for (const [tab, prevRows] of requestedSourceTabs) {
      if (!areOverviewTabRowsEqual(prevRows, nextResolver.getSourceRows(tab))) {
        return true;
      }
    }
    for (const [tab, prevRows] of requestedClientTabs) {
      if (!areOverviewTabRowsEqual(prevRows, nextResolver.getClientRows(tab))) {
        return true;
      }
    }
    for (const [tab, prevRows] of requestedGeoTabs) {
      if (!areOverviewTabRowsEqual(prevRows, nextResolver.getGeoRows(tab))) {
        return true;
      }
    }
    return false;
  };

  return {
    resolve(
      visits: RealtimeVisit[],
      messages: AppMessages,
    ): {
      cardDataOverride: OverviewPagesSectionLazyCardData;
      cardDataOverrideKey: string;
    } {
      if (
        currentOverride &&
        lastMessages === messages &&
        lastVisits !== null &&
        sameVisitArrayReferences(lastVisits, visits)
      ) {
        lastVisits = visits;
        return {
          cardDataOverride: currentOverride,
          cardDataOverrideKey: currentKey,
        };
      }

      const nextResolver = createRealtimeCardDataResolver(visits, messages);
      const shouldKeepKey =
        currentOverride !== null &&
        lastMessages === messages &&
        !haveRequestedTabsChanged(nextResolver);

      if (!shouldKeepKey) {
        currentKey = nextResolver.key;
        requestedPageTabs = new Map();
        requestedSourceTabs = new Map();
        requestedClientTabs = new Map();
        requestedGeoTabs = new Map();
      }

      lastVisits = visits;
      lastMessages = messages;
      currentOverride = wrapResolver(nextResolver);
      return {
        cardDataOverride: currentOverride,
        cardDataOverrideKey: currentKey,
      };
    },
  };
}

export const RealtimeSummaryCardsSection = memo(
  function RealtimeSummaryCardsSection({
    locale,
    messages,
    siteId,
    siteDomain,
    visits,
    filters,
  }: RealtimeSummaryCardsSectionProps) {
    const [revisionController] = useState(createRealtimeCardRevisionController);
    const { cardDataOverride, cardDataOverrideKey } = useMemo(
      () => revisionController.resolve(visits, messages),
      [messages, revisionController, visits],
    );

    return (
      <OverviewPagesSection
        locale={locale}
        messages={messages}
        siteId={siteId}
        siteDomain={siteDomain}
        pathname=""
        filters={filters}
        cardDataOverride={cardDataOverride}
        cardDataOverrideKey={cardDataOverrideKey}
        comparisonEnabled={false}
        tableContentTransitionKey="realtime"
      />
    );
  },
);
export function parseRealtimeCardFilters(
  searchParams: URLSearchParams,
): FilterDocument {
  return parseFilterDocumentFromSearchParams(searchParams);
}
