import type { OverviewGeoPointsData } from "@/lib/dashboard-api/contract/types/overview";

import type { PostCutProjector } from "./post-cut-projection";

type Point = OverviewGeoPointsData["data"][number];
type Country = OverviewGeoPointsData["countryCounts"][number];
export interface GeoPostCutDelta {
  readonly countryViews: readonly (readonly [string, number])[];
  readonly points: readonly Point[];
  readonly countryDistinct?: readonly (readonly [string, number, number])[];
}
const MAX_POINTS = 1024;
const MAX_POINT_BYTES = 192 * 1024;
const MAX_DISTINCT_BYTES = 256 * 1024;
const normalize = (s: unknown) => (typeof s === "string" ? s.trim() : "");
const countryCode = (s: unknown) => normalize(s).toUpperCase();
const round = (n: number) =>
  (Math.sign(n) * Math.round(Math.abs(n) * 1000)) / 1000 || 0;
const keyOf = (p: Point) =>
  JSON.stringify([
    p.latitude,
    p.longitude,
    countryCode(p.country),
    normalize(p.region),
    countryCode(p.regionCode),
    normalize(p.city),
  ]);

/** Only the active map and country views are maintained. Historical
 * distinct visitor/session totals cannot be incremented without membership. */
export function createGeoPostCutProjector(
  history?: readonly Country[],
): PostCutProjector<GeoPostCutDelta> {
  const historical = new Map(
    history?.map((row) => [countryCode(row.country), row]),
  );
  const complete = history === undefined || history.length < 300;
  const countries = new Map<string, number>();
  const points = new Map<string, Point>();
  const distinct = new Map<
    string,
    { visitors: Set<string>; sessions: Set<string> }
  >();
  let distinctBytes = 0,
    distinctValid = true;
  function addIdentity(ids: Set<string>, id: unknown) {
    if (typeof id !== "string" || !id.trim()) return true;
    if (id.length > 128) return false;
    if (ids.has(id)) return true;
    const cost = 64 + id.length * 2;
    if (distinctBytes + cost > MAX_DISTINCT_BYTES) return false;
    distinctBytes += cost;
    ids.add(id);
    return true;
  }
  let bytes = 0,
    dirty = true,
    cached: GeoPostCutDelta = { countryViews: [], points: [] };
  return {
    accept(event, at) {
      const country = countryCode(event.country);
      if (
        country.length > 16 ||
        (!countries.has(country) && countries.size >= 300)
      )
        return false;
      countries.set(country, (countries.get(country) ?? 0) + 1);
      const base = historical.get(country);
      const trackVisitors = base ? base.visitors === 0 : complete;
      const trackSessions = base ? base.sessions === 0 : complete;
      if (distinctValid && (trackVisitors || trackSessions)) {
        let row = distinct.get(country);
        if (!row) {
          row = { visitors: new Set(), sessions: new Set() };
          distinct.set(country, row);
        }
        if (
          (trackVisitors && !addIdentity(row.visitors, event.visitorId)) ||
          (trackSessions && !addIdentity(row.sessions, event.sessionId))
        ) {
          distinct.clear();
          distinctValid = false;
        }
      }
      dirty = true;
      const latitude = event.latitude,
        longitude = event.longitude;
      if (
        typeof latitude !== "number" ||
        typeof longitude !== "number" ||
        !Number.isFinite(latitude) ||
        !Number.isFinite(longitude) ||
        Math.abs(latitude) > 90 ||
        Math.abs(longitude) > 180
      )
        return true;
      const point: Point = {
        latitude: round(latitude),
        longitude: round(longitude),
        country,
        region: normalize(event.region),
        regionCode: countryCode(event.regionCode),
        city: normalize(event.city),
        timestampMs: at,
        pointCount: 1,
      };
      const key = keyOf(point),
        old = points.get(key);
      if (!old) {
        const cost = key.length * 2 + 160;
        if (points.size >= MAX_POINTS || bytes + cost > MAX_POINT_BYTES)
          return false;
        bytes += cost;
      }
      points.set(
        key,
        old
          ? {
              ...old,
              pointCount: (old.pointCount ?? 1) + 1,
              timestampMs: Math.max(at, old.timestampMs),
            }
          : point,
      );
      return true;
    },
    read() {
      if (dirty) {
        cached = {
          countryViews: [...countries],
          points: [...points.values()],
          ...(distinctValid
            ? {
                countryDistinct: [...distinct].map(
                  ([country, row]) =>
                    [country, row.visitors.size, row.sessions.size] as const,
                ),
              }
            : {}),
        };
        dirty = false;
      }
      return cached;
    },
    dispose() {
      countries.clear();
      distinct.clear();
      points.clear();
      bytes = 0;
      cached = { countryViews: [], points: [] };
      dirty = false;
    },
  };
}

/** Add a disjoint suffix at the exact server coordinate grouping. Prefer
 * newest points when the existing map limit is reached. */
export function mergeGeoPostCutPoints(
  history: Point[],
  delta: readonly Point[],
  limit: number,
): Point[] {
  if (!delta.length) return history;
  const index = new Map<string, Point>();
  for (const p of history) index.set(keyOf(p), p);
  for (const p of delta) {
    const key = keyOf(p),
      old = index.get(key);
    index.set(
      key,
      old
        ? {
            ...old,
            pointCount: (old.pointCount ?? 1) + (p.pointCount ?? 1),
            timestampMs: Math.max(old.timestampMs, p.timestampMs),
          }
        : p,
    );
  }
  return [...index.values()]
    .sort((a, b) => b.timestampMs - a.timestampMs)
    .slice(0, limit);
}
export function mergeGeoPostCutCountries(
  history: Country[],
  delta: readonly (readonly [string, number])[],
  distinct?: GeoPostCutDelta["countryDistinct"],
): Country[] {
  if (!delta.length) return history;
  const adds = new Map(delta.map(([key, n]) => [countryCode(key), n]));
  const counts = new Map(
    distinct?.map(([k, v, s]) => [
      countryCode(k),
      { visitors: v, sessions: s },
    ]),
  );
  const rows = history.map((row) => {
    const key = countryCode(row.country),
      n = adds.get(key) ?? 0;
    adds.delete(key);
    if (!n) return row;
    const hot = counts.get(key);
    return {
      ...row,
      views: row.views + n,
      visitors: row.visitors === 0 && hot ? hot.visitors : row.visitors,
      sessions: row.sessions === 0 && hot ? hot.sessions : row.sessions,
    };
  });
  // Only a complete historical country domain permits a new row.
  // Unavailable distinct metrics remain unknown, never fabricated zeros.
  if (history.length < 300)
    for (const [country, views] of adds) {
      if (!/^[A-Z]{2}$/.test(country)) continue;
      const hot = counts.get(country);
      rows.push({
        country,
        views,
        visitors: hot?.visitors ?? Number.NaN,
        sessions: hot?.sessions ?? Number.NaN,
      });
    }
  return rows;
}
