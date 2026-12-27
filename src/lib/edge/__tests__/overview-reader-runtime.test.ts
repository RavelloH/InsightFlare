import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/edge/analytics/providers/d1/internal/overview", () => ({
  queryLatestSiteActivity: vi.fn(),
  queryOverviewAggregate: vi.fn(),
  queryTrendAggregate: vi.fn(),
}));

import { overviewProvider } from "@/lib/edge/analytics/composition/d1/overview";
import { siteQueryContext } from "@/lib/edge/analytics/contract";
import {
  queryLatestSiteActivity,
  queryOverviewAggregate,
  queryTrendAggregate,
} from "@/lib/edge/analytics/providers/d1/internal/overview";
import {
  createOverviewReader,
  readLatestSiteActivity,
  toQueryTime,
} from "@/lib/edge/analytics/providers/d1/operations/overview-reader";

const env = {} as never;
const window = {
  startMs: 100,
  endExclusiveMs: 200,
  nowMs: 200,
  timeZone: "UTC",
};
const filters = { version: 1 as const, root: null };

const countEvents = vi.fn(async () => 7);
describe("D1 overview reader", () => {
  beforeEach(() => vi.clearAllMocks());

  it("maps canonical overview and timeseries values without query context", async () => {
    vi.mocked(queryOverviewAggregate).mockResolvedValue({
      value: {
        views: 4,
        sessions: 2,
        visitors: 3,
        bounces: 1,
        totalDuration: 80,
        durationViews: 2,
      },
      diagnosticSource: "rollup",
      approximateVisitors: true,
    } as never);
    vi.mocked(queryTrendAggregate).mockResolvedValue({
      value: [
        {
          bucket: 0,
          timestampMs: 100,
          views: 4,
          sessions: 2,
          visitors: 3,
          bounces: 1,
          totalDuration: 80,
          durationViews: 2,
        },
      ],
    } as never);

    const reader = createOverviewReader(env, "site-1");
    await expect(
      reader.readOverview({ time: toQueryTime(window), filters }),
    ).resolves.toMatchObject({
      value: { views: 4, totalDurationMs: 80 },
      source: "rollup",
      approximateVisitors: true,
    });
    await expect(
      reader.readTrend({ time: toQueryTime(window), filters, interval: "day" }),
    ).resolves.toMatchObject({
      value: [{ bucket: 0, totalDurationMs: 80 }],
      source: "raw",
    });
    expect(queryOverviewAggregate).toHaveBeenCalledWith(
      env,
      "site-1",
      window,
      filters,
      expect.anything(),
      undefined,
    );
  });

  it("reuses a joint trend result without a second provider read, including empty detail", async () => {
    const value = {
      views: 4,
      sessions: 2,
      visitors: 3,
      bounces: 1,
      totalDuration: 80,
      durationViews: 2,
    };
    const baseline = {
      version: 1,
      siteId: "site-1",
      fromMs: 100,
      tailFromMs: 150,
      endExclusiveMs: 200,
      capturedAtMs: 200,
      historicalViews: 4,
      persistedTail: [],
    };
    vi.mocked(queryOverviewAggregate).mockResolvedValue({
      value,
      diagnosticSource: "rollup",
      approximateVisitors: false,
      viewsBaseline: baseline,
      detailRows: [],
    } as never);
    const provider = overviewProvider(
      createOverviewReader(env, "site-1"),
      countEvents,
    );
    const query = {
      context: siteQueryContext("site-1", "private-dashboard"),
      time: toQueryTime(window),
      filters,
      viewsBaselineTailFromMs: 150,
      detailInterval: "hour" as const,
    };
    await expect(provider.execute(query)).resolves.toMatchObject({
      value: {
        current: { views: 4 },
        viewsBaseline: baseline,
        detail: { interval: "hour", points: [] },
      },
    });
    expect(countEvents).not.toHaveBeenCalled();
    expect(queryOverviewAggregate).toHaveBeenCalledTimes(1);
    expect(queryOverviewAggregate).toHaveBeenCalledWith(
      env,
      "site-1",
      window,
      filters,
      expect.anything(),
      { viewsBaselineTailFromMs: 150, detailInterval: "hour" },
    );
    expect(queryTrendAggregate).not.toHaveBeenCalled();
    vi.mocked(queryOverviewAggregate).mockResolvedValue({
      value,
      diagnosticSource: "rollup",
      approximateVisitors: false,
      viewsBaseline: baseline,
    } as never);
    vi.mocked(queryTrendAggregate).mockResolvedValue({
      value: [],
      diagnosticSource: "raw",
    } as never);
    await expect(provider.execute(query)).resolves.toMatchObject({
      value: { detail: { interval: "hour", points: [] } },
    });
    expect(queryTrendAggregate).toHaveBeenCalledTimes(1);
    await expect(
      provider.execute({ ...query, includeEvents: true }),
    ).resolves.toMatchObject({ value: { current: { views: 4 }, events: 7 } });
  });

  it.each([
    ["at once without a filter", null, 2],
    [
      "one after the other with a filter",
      { kind: "group", operator: "and", children: [] },
      1,
    ],
  ])("reads both periods %s", async (_label, root, started) => {
    const answers: (() => void)[] = [];
    vi.mocked(queryOverviewAggregate).mockImplementation(
      () =>
        new Promise((resolve) =>
          answers.push(() =>
            resolve({
              value: {
                views: 4,
                sessions: 2,
                visitors: 3,
                bounces: 1,
                totalDuration: 80,
                durationViews: 2,
              },
              diagnosticSource: "rollup",
              approximateVisitors: false,
              // Only hourly totals answer both questions in one read.
              ...(root ? {} : { detailRows: [] }),
            } as never),
          ),
        ),
    );
    vi.mocked(queryTrendAggregate).mockResolvedValue({
      value: [],
      diagnosticSource: "raw",
    } as never);
    const result = overviewProvider(
      createOverviewReader(env, "site-1"),
      countEvents,
    ).execute({
      context: siteQueryContext("site-1", "private-dashboard"),
      time: toQueryTime(window),
      previousTime: toQueryTime({
        ...window,
        startMs: 0,
        endExclusiveMs: 100,
      }),
      filters: { version: 1, root } as never,
      detailInterval: "hour",
    });
    await vi.waitFor(() => expect(answers.length).toBeGreaterThan(0));
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(answers).toHaveLength(started);
    answers[0]!();
    await vi.waitFor(() => expect(answers).toHaveLength(2));
    answers[1]!();
    await expect(result).resolves.toMatchObject({
      value: {
        current: { views: 4 },
        previous: { views: 4 },
        detail: { interval: "hour", points: [] },
      },
    });
    expect(
      vi.mocked(queryOverviewAggregate).mock.calls.map((call) => call[5]),
    ).toEqual([
      {
        viewsBaselineTailFromMs: undefined,
        detailInterval: "hour",
        // Offered, but this reader does not answer it.
        ...(root
          ? { previousWindow: { ...window, startMs: 0, endExclusiveMs: 100 } }
          : {}),
      },
      undefined,
    ]);
    expect(queryTrendAggregate).toHaveBeenCalledTimes(root ? 1 : 0);
  });

  it("does not read the previous period again when both came together", async () => {
    const value = {
      views: 4,
      sessions: 2,
      visitors: 3,
      bounces: 1,
      totalDuration: 80,
      durationViews: 2,
    };
    vi.mocked(queryOverviewAggregate).mockResolvedValue({
      value,
      previous: { ...value, views: 9 },
      detailRows: [],
      diagnosticSource: "raw",
      approximateVisitors: false,
    } as never);
    await expect(
      overviewProvider(
        createOverviewReader(env, "site-1"),
        countEvents,
      ).execute({
        context: siteQueryContext("site-1", "private-dashboard"),
        time: toQueryTime(window),
        previousTime: toQueryTime({
          ...window,
          startMs: 0,
          endExclusiveMs: 100,
        }),
        filters: {
          version: 1,
          root: { kind: "group", operator: "and", children: [] },
        } as never,
        detailInterval: "hour",
      }),
    ).resolves.toMatchObject({
      value: { current: { views: 4 }, previous: { views: 9 } },
    });
    expect(queryOverviewAggregate).toHaveBeenCalledTimes(1);
  });

  it("delegates latest activity through the same pure provider boundary", async () => {
    vi.mocked(queryLatestSiteActivity).mockResolvedValue(175);
    await expect(
      readLatestSiteActivity(env, "site-1", window, filters),
    ).resolves.toBe(175);
    expect(queryLatestSiteActivity).toHaveBeenCalledWith(
      env,
      "site-1",
      window,
      filters,
      expect.anything(),
    );
  });
});
