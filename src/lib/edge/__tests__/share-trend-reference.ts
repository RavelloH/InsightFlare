import type { FilterDocument } from "@/lib/edge/analytics/contract";
import {
  buildTimeBuckets,
  buildVisitFilterSql,
  buildVisitSourceCte,
  type Interval,
  queryD1All,
  type QueryWindow,
  sessionEntryValueSql,
  SHARE_TREND_OTHER_KEY,
  SHARE_TREND_OTHER_LABEL,
  shareTrendSeriesKey,
  usesSessionEntryAttribution,
  visitSourceBindings,
} from "@/lib/edge/analytics/providers/d1/internal/core";
import type { ShareTrendResult } from "@/lib/edge/analytics/providers/d1/internal/technology/share-trend";
import type { Env } from "@/lib/edge/types";

interface Visit {
  visitId: string;
  visitorId: string;
  sessionId: string;
  startedAt: number;
  label: string;
}

const distinct = (visits: readonly Visit[], key: "visitorId" | "sessionId") =>
  new Set(visits.map((visit) => visit[key]).filter(Boolean)).size;

const counts = (visits: readonly Visit[]) => ({
  views: visits.length,
  visitors: distinct(visits, "visitorId"),
  sessions: distinct(visits, "sessionId"),
});

const groupBy = (
  visits: readonly Visit[],
  key: (visit: Visit) => string,
): Map<string, Visit[]> => {
  const groups = new Map<string, Visit[]>();
  for (const visit of visits)
    groups.set(key(visit), [...(groups.get(key(visit)) ?? []), visit]);
  return groups;
};

/** The definition of a share trend, computed visit by visit in memory. */
export async function shareTrendReference(
  env: Env,
  siteId: string,
  window: QueryWindow,
  interval: Interval,
  filters: FilterDocument,
  limit: number,
  labelExpr: string,
  fallbackKeyBase: string,
): Promise<ShareTrendResult> {
  const ofSession = usesSessionEntryAttribution(labelExpr);
  const filter = buildVisitFilterSql(filters, "visit_source", { window });
  const all = await queryD1All<Visit>(
    env,
    `WITH ${buildVisitSourceCte()}
    SELECT visit_id AS visitId, visitor_id AS visitorId,
      session_id AS sessionId, started_at AS startedAt,
      ${ofSession ? sessionEntryValueSql("visit_source", labelExpr, labelExpr) : labelExpr} AS label
    FROM visit_source ${filter.clause}`,
    [...visitSourceBindings(siteId, window), ...filter.bindings],
  );
  // Later visits come last, so the last one of a group is the latest.
  all.sort(
    (a, b) => a.startedAt - b.startedAt || (a.visitId < b.visitId ? -1 : 1),
  );
  const known = all.filter((visit) => visit.visitorId);
  const ofVisitor = groupBy(known, (visit) => visit.visitorId);
  const reported = ofSession
    ? all
    : known.map((visit) => ({
        ...visit,
        label: ofVisitor.get(visit.visitorId)!.at(-1)!.label,
      }));
  const top = [...groupBy(reported, (visit) => visit.label)]
    .filter(([label]) => label)
    .map(([label, visits]) => ({ label, ...counts(visits) }))
    .sort(
      (a, b) =>
        b.visitors - a.visitors ||
        b.views - a.views ||
        b.sessions - a.sessions ||
        (a.label < b.label ? -1 : 1),
    )
    .slice(0, limit);
  const usedKeys = new Set([SHARE_TREND_OTHER_KEY]);
  const series: ShareTrendResult["series"] = top.map((row) => ({
    key: shareTrendSeriesKey(row.label, usedKeys, fallbackKeyBase),
    ...row,
  }));
  const keys = new Map(series.map((row) => [row.label, row.key]));
  const keyOf = (label: string) => keys.get(label) ?? SHARE_TREND_OTHER_KEY;
  const buckets = buildTimeBuckets(window, interval);
  const data = buckets.map((bucket) => {
    const visitors = groupBy(
      known.filter(
        ({ startedAt }) =>
          startedAt >= bucket.startMs && startedAt < bucket.endExclusiveMs,
      ),
      (visit) => visit.visitorId,
    );
    const visitorsBySeries: Record<string, number> = {};
    for (const visits of visitors.values()) {
      const key = keyOf(visits.at(-1)!.label);
      visitorsBySeries[key] = (visitorsBySeries[key] ?? 0) + 1;
    }
    return {
      bucket: bucket.index,
      timestampMs: bucket.timestampMs,
      totalVisitors: visitors.size,
      visitorsBySeries,
    };
  });
  const others = reported.filter((visit) => !keys.has(visit.label));
  if (
    others.length ||
    data.some((point) => SHARE_TREND_OTHER_KEY in point.visitorsBySeries)
  )
    series.push({
      key: SHARE_TREND_OTHER_KEY,
      label: SHARE_TREND_OTHER_LABEL,
      ...counts(others),
      isOther: true,
    });
  if (!series.length) return { series: [], data: [] };
  const none = Object.fromEntries(series.map(({ key }) => [key, 0]));
  return {
    series,
    data: data.map((point) => ({
      ...point,
      visitorsBySeries: { ...none, ...point.visitorsBySeries },
    })),
  };
}
