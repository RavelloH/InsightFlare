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
    const readPrevious = async () =>
      query.previousTime
        ? reader.readOverview({ time: query.previousTime, filters })
        : undefined;
    const readEvents = async () =>
      query.includeEvents ? countEvents(query.time, filters) : undefined;
    const read = {
      time: query.time,
      filters,
      viewsBaselineTailFromMs: query.viewsBaselineTailFromMs,
      ...(detailInterval ? { detailInterval } : {}),
    };
    // Without a filter these are short reads that mostly wait for the network.
    const readEach = () =>
      Promise.all([reader.readOverview(read), readPrevious(), readEvents()]);
    // With one, all scan raw records and D1 would only queue the others. Both
    // periods go in one request, so that D1 cannot refuse the previous one
    // after it has read the current one for nothing.
    const readFiltered = async () => {
      const { previousTime } = query;
      const both = await reader.readOverview({
        ...read,
        ...(previousTime ? { previousTime } : {}),
      });
      const previous = both.previous
        ? { ...both, value: both.previous }
        : await readPrevious();
      return [both, previous, await readEvents()] as const;
    };
    const [current, previous, events] = await (filters.root
      ? readFiltered()
      : readEach());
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
