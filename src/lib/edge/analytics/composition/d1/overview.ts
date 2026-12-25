import { typedQueryProviderFor } from "@/lib/edge/analytics/application/provider-registry";
import type {
  FilterDocument,
  OverviewReader,
  QueryTime,
} from "@/lib/edge/analytics/contract";
import { EMPTY_FILTER_DOCUMENT } from "@/lib/edge/analytics/contract";

export function overviewProvider(
  reader: OverviewReader,
  countEvents: (time: QueryTime, filters: FilterDocument) => Promise<number>,
) {
  return typedQueryProviderFor("overview", async (query) => {
    const filters = query.filters ?? EMPTY_FILTER_DOCUMENT;
    const detailInterval = query.detailInterval;
    const readCurrent = () =>
      reader.readOverview({
        time: query.time,
        filters,
        viewsBaselineTailFromMs: query.viewsBaselineTailFromMs,
        ...(detailInterval ? { detailInterval } : {}),
      });
    const readPrevious = async () =>
      query.previousTime
        ? reader.readOverview({ time: query.previousTime, filters })
        : undefined;
    const readEvents = async () =>
      query.includeEvents ? countEvents(query.time, filters) : undefined;
    // Without a filter these are short reads that mostly wait for the network.
    // With one, all scan raw records and D1 would only queue the others.
    const [current, previous, events] = filters.root
      ? [await readCurrent(), await readPrevious(), await readEvents()]
      : await Promise.all([readCurrent(), readPrevious(), readEvents()]);
    const jointDetail =
      detailInterval && current.detail?.interval === detailInterval
        ? current.detail
        : undefined;
    const detail =
      detailInterval && !jointDetail
        ? await reader.readTrend({
            time: query.time,
            filters,
            interval: detailInterval,
          })
        : undefined;
    const detailResult =
      jointDetail ??
      (detail && detailInterval
        ? { interval: detailInterval, points: detail.value }
        : undefined);

    return {
      value: {
        current: current.value,
        ...(events === undefined ? {} : { events }),
        ...(current.viewsBaseline
          ? { viewsBaseline: current.viewsBaseline }
          : {}),
        ...(previous ? { previous: previous.value } : {}),
        ...(detailResult ? { detail: detailResult } : {}),
      },
      source:
        previous && previous.source !== current.source
          ? "mixed"
          : current.source,
      approximateVisitors:
        current.approximateVisitors || Boolean(previous?.approximateVisitors),
    };
  });
}

export function trendProvider(reader: OverviewReader) {
  return typedQueryProviderFor("trend", async (query) => {
    const result = await reader.readTrend({
      time: query.time,
      filters: query.filters ?? EMPTY_FILTER_DOCUMENT,
      interval: query.interval,
    });
    return {
      value: {
        interval: query.interval,
        points: result.value,
      },
      source: result.source,
      approximateVisitors: result.approximateVisitors,
    };
  });
}
