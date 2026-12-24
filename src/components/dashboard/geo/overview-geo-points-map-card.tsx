import { memo, useMemo } from "react";
import { Card, CardTitle } from "@insightflare/ui/card";
import { RiCopyrightLine, RiMapPin2Line } from "@remixicon/react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";

import {
  type GeoPointsMapCountryCount,
  GeoPointsMapIsland,
  type GeoPointsMapPoint,
} from "@/components/dashboard/geo/geo-points-map-island";
import { overviewGeoPointsFilters } from "@/lib/dashboard/client/data/geo";
import {
  emptyOverviewGeoPointsData,
  fetchOverviewGeoPoints,
} from "@/lib/dashboard/client/data/index";
import type { PrivateReadTransport } from "@/lib/dashboard/client/data/types";
import { filterQueryKey } from "@/lib/dashboard/filter-query-key";
import type { TimeWindow } from "@/lib/dashboard/query-state";
import type { FilterDocument, FilterScope } from "@/lib/filter-contract/index";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
import {
  type FixedDimensionDeltas,
  type FixedGeoPoint,
  fixedGeoPointKey,
} from "@/lib/realtime/dimension-deltas";
/** Full report country views, not a Top-N of additional events. Never
 * invent distinct visitor/session totals for a newly observed country. */
export function mergeOverviewGeoCountryViews(
  snapshot: GeoPointsMapCountryCount[],
  live: readonly (readonly [string, number])[] | undefined,
): GeoPointsMapCountryCount[] {
  if (!live) return snapshot;
  const normalize = (country: string) => country.trim().toUpperCase();
  const previous = new Map<string, GeoPointsMapCountryCount | null>();
  for (const row of snapshot) {
    const key = normalize(row.country);
    previous.set(key, previous.has(key) ? null : row);
  }
  const totals = new Map<string, number>();
  for (const [country, views] of live) {
    const key = normalize(country);
    totals.set(key, (totals.get(key) ?? 0) + views);
  }
  return [...totals].map(([country, views]) => ({
    country,
    views,
    visitors: previous.get(country)?.visitors ?? Number.NaN,
    sessions: previous.get(country)?.sessions ?? Number.NaN,
  }));
}
/** The source map already truncates to recent coordinate groups. Merge at the
 * displayed lat/lon/country granularity; newest live groups have priority. */
function indexOverviewGeoPoints(history: readonly GeoPointsMapPoint[]) {
  const groups = new Map<string, GeoPointsMapPoint>();
  for (const point of history) {
    const key = fixedGeoPointKey(point),
      old = groups.get(key);
    groups.set(
      key,
      old
        ? {
            ...old,
            pointCount: (old.pointCount ?? 1) + (point.pointCount ?? 1),
          }
        : point,
    );
  }
  return groups;
}
export function mergeOverviewGeoPointDeltas(
  history: GeoPointsMapPoint[],
  live: readonly FixedGeoPoint[] | undefined,
  limit = 5000,
  indexed?: ReadonlyMap<string, GeoPointsMapPoint>,
): GeoPointsMapPoint[] {
  if (!live?.length) return history;
  const byKey = new Map<string, GeoPointsMapPoint>();
  for (const point of [...live].sort((a, b) => b.timestampMs - a.timestampMs)) {
    const key = fixedGeoPointKey(point);
    byKey.set(key, {
      latitude: point.latitude,
      longitude: point.longitude,
      country: point.country,
      pointCount: point.pointCount,
    });
  }
  for (const [key, point] of indexed ?? indexOverviewGeoPoints(history)) {
    const old = byKey.get(key);
    if (old)
      byKey.set(key, {
        ...old,
        pointCount: (old.pointCount ?? 1) + (point.pointCount ?? 1),
      });
    else if (byKey.size < limit) byKey.set(key, point);
  }
  return [...byKey.values()].slice(0, limit);
}
export function mergeOverviewGeoCountryDeltas(
  snapshot: GeoPointsMapCountryCount[],
  fullViews: readonly (readonly [string, number])[] | undefined,
  delta: FixedDimensionDeltas | undefined,
): GeoPointsMapCountryCount[] {
  const base = mergeOverviewGeoCountryViews(snapshot, fullViews);
  if (!delta?.rows.country?.length) return base;
  const norm = (s: string) => s.trim().toUpperCase();
  const adds = new Map(delta.rows.country.map(([k, v]) => [norm(k), v]));
  const visitors = new Map(
    delta.visitorRows?.country?.map(([k, all, novel]) => [
      norm(k),
      { all, novel },
    ]),
  );
  const known = new Map(snapshot.map((row) => [norm(row.country), row]));
  const seen = new Set<string>();
  const result = base.map((row) => {
    const key = norm(row.country),
      n = adds.get(key) ?? 0,
      vis = visitors.get(key);
    seen.add(key);
    const views = fullViews ? row.views : row.views + n;
    const old = known.get(key);
    return {
      ...row,
      views,
      visitors:
        old && Number.isFinite(old.visitors)
          ? Math.min(views, old.visitors + (vis?.novel ?? 0))
          : row.visitors,
    };
  });
  // Country counts normally cover the complete ISO domain; do not create
  // an apparently exact new total if the server's bounded result is full.
  if (!fullViews && snapshot.length < 300)
    for (const [country, views] of adds) {
      if (seen.has(country)) continue;
      result.push({
        country,
        views,
        visitors: visitors.get(country)?.all ?? Number.NaN,
        sessions: Number.NaN,
      });
    }
  return result;
}
interface OverviewGeoPointsMapCardProps {
  liveCountryViews?: readonly (readonly [string, number])[];
  liveDimensionDeltas?: FixedDimensionDeltas;
  locale: Locale;
  messages: AppMessages;
  siteId: string;
  window: TimeWindow;
  filters: FilterDocument;
  resolvedScope?: FilterScope;
  transport?: PrivateReadTransport;
  queryEnabled?: boolean;
  selectedCountryCode?: string | null;
  onCountrySelect?: (countryCode: string | null) => void;
}
export const OverviewGeoPointsMapCard = memo(function OverviewGeoPointsMapCard({
  locale,
  messages,
  siteId,
  window,
  filters,
  resolvedScope,
  transport,
  queryEnabled = true,
  selectedCountryCode,
  liveCountryViews,
  liveDimensionDeltas,
  onCountrySelect,
}: OverviewGeoPointsMapCardProps) {
  const emptyGeoPointsData = useMemo(() => emptyOverviewGeoPointsData(), []);
  const requestFilters = useMemo(
    () => overviewGeoPointsFilters(filters),
    [filters],
  );
  const requestFiltersKey = useMemo(
    () =>
      `${filterQueryKey(requestFilters)}:resolvedScope=${resolvedScope ?? "auto"}`,
    [requestFilters, resolvedScope],
  );

  const {
    data: geoPointsData = emptyGeoPointsData,
    isFetching,
    isPending,
    isPlaceholderData,
  } = useQuery({
    queryKey: [
      "dashboard",
      "overview-geo-points",
      siteId,
      window.from,
      window.to,
      window.interval,
      window.timeZone,
      requestFiltersKey,
    ],
    queryFn: ({ signal }) =>
      fetchOverviewGeoPoints(siteId, window, requestFilters, {
        limit: 5000,
        signal,
        resolvedScope,
        batchOverview: true,
        ...(transport ? { transport } : {}),
      }),
    enabled: typeof window !== "undefined" && queryEnabled,
    placeholderData: keepPreviousData,
  });

  const delta =
    !isPending &&
    !isPlaceholderData &&
    !filters.root &&
    liveDimensionDeltas?.fromMs === window.to
      ? liveDimensionDeltas
      : undefined;
  const historyPoints = useMemo<GeoPointsMapPoint[]>(
    () =>
      geoPointsData.data.map((item) => ({
        latitude: Number(item.latitude),
        longitude: Number(item.longitude),
        country: String(item.country ?? ""),
        pointCount: Math.max(1, Number(item.pointCount ?? 1)),
      })),
    [geoPointsData.data],
  );
  const indexedPoints = useMemo(
    () => indexOverviewGeoPoints(historyPoints),
    [historyPoints],
  );
  const points = useMemo(
    () =>
      mergeOverviewGeoPointDeltas(
        historyPoints,
        delta?.points,
        5000,
        indexedPoints,
      ),
    [historyPoints, delta?.points, indexedPoints],
  );
  const countryCounts = useMemo<GeoPointsMapCountryCount[]>(
    () =>
      mergeOverviewGeoCountryDeltas(
        geoPointsData.countryCounts.map((row) => ({
          country: String(row.country ?? ""),
          views: Number(row.views ?? 0),
          sessions: Number(row.sessions ?? 0),
          visitors: Number(row.visitors ?? 0),
        })),
        !isPending && !isPlaceholderData ? liveCountryViews : undefined,
        delta,
      ),
    [
      geoPointsData.countryCounts,
      delta,
      isPending,
      isPlaceholderData,
      liveCountryViews,
    ],
  );

  return (
    <Card className="gap-0 overflow-hidden py-0">
      <div className="border-b">
        <div className="flex min-h-10 items-center justify-between gap-2 px-3">
          <CardTitle className="inline-flex items-center gap-2">
            <RiMapPin2Line className="size-4" />
            {messages.geo.mapTitle}
          </CardTitle>
          <div className="flex items-center gap-1 text-xs text-muted-foreground">
            <RiCopyrightLine aria-hidden="true" size="1em" />
            <span>OpenStreetMap contributors</span>
            <span aria-hidden="true">·</span>
            <RiCopyrightLine aria-hidden="true" size="1em" />
            <span>CARTO</span>
          </div>
        </div>
      </div>
      <div className="relative min-h-0">
        <GeoPointsMapIsland
          locale={locale}
          messages={messages}
          loading={isPending || (isFetching && isPlaceholderData)}
          points={points}
          countryCounts={countryCounts}
          selectedCountryCode={selectedCountryCode}
          onCountrySelect={onCountrySelect}
          heightClassName="h-[460px]"
          bordered={false}
          deferUntilVisible
        />
      </div>
    </Card>
  );
});
