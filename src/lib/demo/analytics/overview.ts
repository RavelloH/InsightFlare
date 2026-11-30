import { addZonedInterval } from "@/lib/analytics/time-zone";
import {
  aggregateOverviewMetrics,
  applyDemoFilters,
  buildDemoFactDataset,
} from "@/lib/demo/realtime/fact-builder";
import {
  parseDemoBoolean,
  parseDemoFilters,
  parseDemoInterval,
  parseDemoNumber,
} from "@/lib/demo/realtime/filters";
import {
  buildDemoTrendBuckets,
  parseDemoTimeZone,
} from "@/lib/demo/realtime/shared";
export function generateDemoOverview(
  siteId: string,
  params: Record<string, string | number>,
  allowBaseline = false,
): Record<string, unknown> {
  const from = parseDemoNumber(params.from, 0);
  const to = parseDemoNumber(params.to, Date.now());
  const filters = parseDemoFilters(params);
  const dataset = buildDemoFactDataset(siteId, from, to);
  const filtered = applyDemoFilters(dataset, filters);
  const data = aggregateOverviewMetrics(dataset, filtered);
  const result: Record<string, unknown> = { ok: true, data };

  if (parseDemoBoolean(params.includeChange)) {
    const span = to - from;
    const previousFrom = Math.max(0, from - span);
    const previousDataset = buildDemoFactDataset(siteId, previousFrom, from);
    const previousFiltered = applyDemoFilters(previousDataset, filters);
    const previousData = aggregateOverviewMetrics(
      previousDataset,
      previousFiltered,
    );
    result.previousData = previousData;
    const cr = (cur: number, prev: number) =>
      prev === 0 ? null : Math.round(((cur - prev) / prev) * 10000) / 10000;
    result.changeRates = {
      views: cr(data.views, previousData.views),
      sessions: cr(data.sessions, previousData.sessions),
      visitors: cr(data.visitors, previousData.visitors),
      bounces: cr(data.bounces, previousData.bounces),
      bounceRate: cr(data.bounceRate, previousData.bounceRate),
      avgDurationMs: cr(data.avgDurationMs, previousData.avgDurationMs),
    };
  }

  if (parseDemoBoolean(params.includeDetail)) {
    const interval = parseDemoInterval(params.interval);
    const timeZone = parseDemoTimeZone(params);
    result.detail = {
      interval,
      data: buildDemoTrendBuckets(
        siteId,
        from,
        to,
        interval,
        filters,
        timeZone,
      ),
    };
  }

  if (
    allowBaseline &&
    parseDemoBoolean(params.includeViewsBaseline) &&
    !filters.filterDocument?.root &&
    !siteId.startsWith("public:")
  ) {
    const tailFromMs = Number(params.viewsBaselineTailFromMs);
    if (
      Number.isSafeInteger(tailFromMs) &&
      tailFromMs >= from &&
      tailFromMs < to &&
      to - tailFromMs <= 32 * 60_000
    ) {
      const interval = parseDemoInterval(params.interval);
      const timeZone = parseDemoTimeZone(params);
      const detail = buildDemoTrendBuckets(
        siteId,
        from,
        to,
        interval,
        filters,
        timeZone,
        dataset,
        filtered,
      );
      const distribution = (field: "country" | "deviceType") => {
        const counts = new Map<string, number>();
        for (const visit of filtered.visits) {
          const label = visit[field].trim();
          counts.set(label, (counts.get(label) ?? 0) + 1);
        }
        let cumulative = 0,
          allocated = 0;
        return [...counts]
          .sort((a, b) => a[0].localeCompare(b[0]))
          .flatMap(([label, count]) => {
            cumulative += count;
            const next = Math.round(cumulative * dataset.viewWeight);
            const views = next - allocated;
            allocated = next;
            return views > 0 ? [[label, views] as const] : [];
          });
      };
      result.viewsBaseline = {
        version: 1,
        siteId,
        fromMs: from,
        tailFromMs,
        endExclusiveMs: to,
        capturedAtMs: Date.now(),
        historicalViews: data.views,
        persistedTail: [],
        trend: detail.map((row) => [
          row.timestampMs,
          addZonedInterval(row.timestampMs, interval, timeZone),
          row.views,
        ]),
        trendCalendar: { interval, timeZone },
        dimensions: {
          country: distribution("country"),
          deviceType: distribution("deviceType"),
        },
      };
    }
  }
  return result;
}
export function generateDemoTrend(
  siteId: string,
  params: Record<string, string | number>,
): Record<string, unknown> {
  const from = parseDemoNumber(params.from, 0);
  const to = parseDemoNumber(params.to, Date.now());
  const interval = parseDemoInterval(params.interval);
  const filters = parseDemoFilters(params);
  const timeZone = parseDemoTimeZone(params);
  return {
    ok: true,
    interval,
    data: buildDemoTrendBuckets(siteId, from, to, interval, filters, timeZone),
  };
}
