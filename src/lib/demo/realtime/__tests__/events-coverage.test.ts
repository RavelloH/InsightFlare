import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  generateDemoEventRecordDetail,
  generateDemoEventsRecords,
  generateDemoEventsSummary,
  generateDemoEventsTrend,
  generateDemoEventTypeDetail,
  generateDemoEventTypeFieldValues,
  generateDemoEventTypes,
} from "@/lib/demo/realtime/events";
import type * as FactBuilder from "@/lib/demo/realtime/fact-builder";
import {
  generateDemoRevenueCurrencyBreakdown,
  generateDemoRevenueOrders,
  generateDemoRevenueReport,
} from "@/lib/demo/realtime/revenue";
import type {
  DemoFactDataset,
  DemoFilteredFacts,
  DemoVisitFact,
} from "@/lib/demo/realtime/types";
const { mockApplyDemoFilters, mockBuildDemoFactDataset } = vi.hoisted(() => ({
  mockApplyDemoFilters: vi.fn(),
  mockBuildDemoFactDataset: vi.fn(),
}));
vi.mock("@/lib/demo/realtime/fact-builder", async () => {
  const actual = await vi.importActual<typeof FactBuilder>(
    "@/lib/demo/realtime/fact-builder",
  );
  return {
    ...actual,
    buildDemoFactDataset: mockBuildDemoFactDataset,
    applyDemoFilters: mockApplyDemoFilters,
  };
});
describe("mock/events coverage", () => {
  beforeEach(() => {
    mockBuildDemoFactDataset.mockReset();
    mockApplyDemoFilters.mockReset();
  });

  it("summarizes custom events with weighted session and visitor counts", () => {
    const visits = [
      makeVisit({ visitId: "signup", eventType: "signup", sessionId: "s1" }),
      makeVisit({
        visitId: "purchase",
        eventType: "purchase",
        sessionId: "s2",
        visitorId: "u2",
      }),
      makeVisit({ visitId: "page", eventType: "pageview" }),
    ];
    const dataset = makeDataset(visits);
    dataset.sessions.get("s1")!.weight = 2;
    dataset.sessions.get("s2")!.weight = 3;
    dataset.visitors.get("u1")!.weight = 4;
    dataset.visitors.get("u2")!.weight = 5;
    mockBuildDemoFactDataset.mockReturnValue(dataset);
    mockApplyDemoFilters.mockReturnValue(makeFiltered(visits));

    const result = generateDemoEventsSummary("site", { from: 0, to: 10_000 });

    expect(result).toMatchObject({
      ok: true,
      summary: {
        events: 2,
        eventTypes: 2,
        sessions: 5,
        visitors: 9,
        avgEventsPerSession: 0.4,
      },
    });
    expect(result.cards).toMatchObject({
      event: {
        name: [
          { label: "purchase", views: 1, sessions: 3, visitors: 5 },
          { label: "signup", views: 1, sessions: 2, visitors: 4 },
        ],
      },
      page: {
        path: [{ label: "/home", views: 2, sessions: 5, visitors: 9 }],
      },
    });
  });

  it("builds event trend series with an Other bucket and bucketed points", () => {
    const visits = [
      makeVisit({
        visitId: "a1",
        eventType: "alpha",
        startedAt: 1_000,
        sessionId: "s1",
      }),
      makeVisit({
        visitId: "a2",
        eventType: "alpha",
        startedAt: 3_600_000 + 1_000,
        sessionId: "s2",
        visitorId: "u2",
      }),
      makeVisit({
        visitId: "b1",
        eventType: "beta",
        startedAt: 3_600_000 + 2_000,
        sessionId: "s3",
        visitorId: "u3",
      }),
    ];
    const dataset = makeDataset(visits);
    mockBuildDemoFactDataset.mockReturnValue(dataset);
    mockApplyDemoFilters.mockReturnValue(makeFiltered(visits));

    const result = generateDemoEventsTrend("site", {
      from: 0,
      to: 2 * 3_600_000,
      interval: "hour",
      limit: 1,
      timeZone: "UTC",
    }) as any;

    expect(result.ok).toBe(true);
    expect(result.data.interval).toBe("hour");
    expect(result.data.series).toEqual([
      expect.objectContaining({
        key: "alpha",
        eventName: "alpha",
        events: 2,
      }),
      expect.objectContaining({
        key: "other",
        eventName: "Other",
        events: 1,
        isOther: true,
      }),
    ]);
    expect(result.data.data.map((point: any) => point.totalEvents)).toEqual([
      1, 2, 0,
    ]);
    expect(result.data.data[0].eventsBySeries).toMatchObject({
      alpha: 1,
      other: 0,
    });
    expect(result.data.data[1].eventsBySeries).toMatchObject({
      alpha: 1,
      other: 1,
    });
  });

  it("returns empty trend series and zeroed buckets when no events match", () => {
    const visits = [
      makeVisit({
        visitId: "page",
        eventType: "pageview",
        startedAt: 1_000,
      }),
      makeVisit({
        visitId: "signup",
        eventType: "signup",
        startedAt: 2_000,
      }),
    ];
    const dataset = makeDataset(visits);
    mockBuildDemoFactDataset.mockReturnValue(dataset);
    mockApplyDemoFilters.mockReturnValue(makeFiltered(visits));

    const result = generateDemoEventsTrend("site", {
      from: 0,
      to: 2 * 3_600_000,
      interval: "hour",
      eventName: "purchase",
      timeZone: "UTC",
    }) as any;

    expect(result.ok).toBe(true);
    expect(result.data.series).toEqual([]);
    expect(result.data.data).toEqual([
      { bucket: 0, timestampMs: 0, totalEvents: 0, eventsBySeries: {} },
      {
        bucket: 1,
        timestampMs: 3_600_000,
        totalEvents: 0,
        eventsBySeries: {},
      },
      {
        bucket: 2,
        timestampMs: 2 * 3_600_000,
        totalEvents: 0,
        eventsBySeries: {},
      },
    ]);
  });

  it("filters, searches, sorts, and paginates event records", () => {
    const visits = [
      makeVisit({
        visitId: "older",
        eventType: "signup",
        startedAt: 1_000,
        pathname: "/signup",
      }),
      makeVisit({
        visitId: "newer",
        eventType: "signup",
        startedAt: 2_000,
        pathname: "/pricing",
        sessionId: "s2",
      }),
      makeVisit({
        visitId: "other",
        eventType: "purchase",
        startedAt: 3_000,
        pathname: "/checkout",
        sessionId: "s3",
      }),
    ];
    const dataset = makeDataset(visits);
    mockBuildDemoFactDataset.mockReturnValue(dataset);
    mockApplyDemoFilters.mockReturnValue(makeFiltered(visits));

    const result = generateDemoEventsRecords("site", {
      from: 0,
      to: 10_000,
      eventName: "signup",
      search: "pricing",
      sortBy: "pathname",
      sortDir: "asc",
      limit: 1,
    }) as any;

    expect(result.data.pagination).toEqual({
      limit: 1,
      returned: 1,
      hasMore: false,
      nextCursor: null,
    });
    expect(result.data.items).toEqual([
      expect.objectContaining({
        eventId: "newer:signup",
        eventName: "signup",
        pathname: "/pricing",
      }),
    ]);
  });

  it("reports and consumes a cursor when event records have another page", () => {
    const visits = [
      makeVisit({ visitId: "first", eventType: "signup", startedAt: 1_000 }),
      makeVisit({
        visitId: "second",
        eventType: "signup",
        startedAt: 2_000,
        sessionId: "s2",
      }),
      makeVisit({
        visitId: "third",
        eventType: "signup",
        startedAt: 3_000,
        sessionId: "s3",
        visitorId: "u3",
        userId: "account-42",
      }),
    ];
    const dataset = makeDataset(visits);
    mockBuildDemoFactDataset.mockReturnValue(dataset);
    mockApplyDemoFilters.mockReturnValue(makeFiltered(visits));

    const result = generateDemoEventsRecords("site", {
      from: 0,
      to: 10_000,
      limit: 2,
      sortBy: "occurredAt",
      sortDir: "desc",
    }) as any;

    expect(result.data.pagination).toEqual({
      limit: 2,
      returned: 2,
      hasMore: true,
      nextCursor: expect.any(String),
    });
    expect(result.data.items.map((row: any) => row.eventId)).toEqual([
      "third:signup",
      "second:signup",
    ]);

    expect(result.data.items[0]).toMatchObject({
      userId: "account-42",
      visitorId: "u3",
    });
    const nextPage = generateDemoEventsRecords("site", {
      from: 0,
      to: 10_000,
      cursor: result.data.pagination.nextCursor,
      limit: 2,
      sortBy: "occurredAt",
      sortDir: "desc",
    }) as any;

    expect(nextPage.data.pagination).toEqual({
      limit: 2,
      returned: 1,
      hasMore: false,
      nextCursor: null,
    });
    expect(nextPage.data.items.map((row: any) => row.eventId)).toEqual([
      "first:signup",
    ]);
  });

  it("returns no event records when event name and search filters reject matches", () => {
    const visits = [
      makeVisit({
        visitId: "signup",
        eventType: "signup",
        pathname: "/signup",
      }),
      makeVisit({
        visitId: "purchase",
        eventType: "purchase",
        pathname: "/checkout",
        sessionId: "s2",
      }),
    ];
    const dataset = makeDataset(visits);
    mockBuildDemoFactDataset.mockReturnValue(dataset);
    mockApplyDemoFilters.mockReturnValue(makeFiltered(visits));

    expect(
      generateDemoEventsRecords("site", {
        from: 0,
        to: 10_000,
        eventName: "signup",
        search: "checkout",
        limit: 20,
      }),
    ).toEqual({
      ok: true,
      data: {
        items: [],
        pagination: {
          limit: 20,
          returned: 0,
          hasMore: false,
          nextCursor: null,
        },
      },
    });
  });

  it("returns event type detail with trend, breakdowns, cards, and fields", () => {
    const visits = [
      makeVisit({
        visitId: "signup-1",
        eventType: "signup",
        startedAt: 1_000,
        pathname: "/signup",
      }),
      makeVisit({
        visitId: "signup-2",
        eventType: "signup",
        startedAt: 3_600_000 + 1_000,
        pathname: "/signup",
        sessionId: "s2",
        visitorId: "u2",
      }),
      makeVisit({
        visitId: "purchase-1",
        eventType: "purchase",
        startedAt: 3_600_000 + 2_000,
        pathname: "/checkout",
        sessionId: "s3",
        visitorId: "u3",
      }),
    ];
    const dataset = makeDataset(visits, { viewWeight: 2 });
    dataset.sessions.get("s1")!.weight = 3;
    dataset.sessions.get("s2")!.weight = 4;
    dataset.visitors.get("u1")!.weight = 5;
    dataset.visitors.get("u2")!.weight = 6;
    mockBuildDemoFactDataset.mockReturnValue(dataset);
    mockApplyDemoFilters.mockReturnValue(makeFiltered(visits));

    const result = generateDemoEventTypeDetail("site", {
      from: 0,
      to: 2 * 3_600_000,
      interval: "hour",
      eventName: "signup",
      timeZone: "UTC",
    }) as any;

    expect(result.summary).toMatchObject({
      events: 4,
      eventTypes: 1,
      sessions: 7,
      visitors: 11,
      avgEventsPerSession: 4 / 7,
      shareOfAllEvents: 2 / 3,
    });
    expect(result.trend.data.map((point: any) => point.events)).toEqual([
      2, 2, 0,
    ]);
    expect(result.breakdowns.pages).toEqual([
      { label: "/signup", views: 4, sessions: 7, visitors: 11 },
    ]);
    expect(result.cards).toMatchObject({
      page: {
        path: [{ label: "/signup", views: 4, sessions: 7, visitors: 11 }],
      },
    });
  });

  it("keeps Demo revenue, business identities and record payloads consistent", () => {
    const visits = Array.from({ length: 35 }, (_, i) =>
      makeVisit({
        visitId: "order-" + i,
        eventType: "purchase",
        startedAt: 1000 + i * 100,
      }),
    );
    visits.push(
      makeVisit({ visitId: "legacy", eventType: "@purchase", startedAt: 6000 }),
    );
    const dataset = makeDataset(visits);
    mockBuildDemoFactDataset.mockReturnValue(dataset);
    mockApplyDemoFilters.mockReturnValue(makeFiltered(visits));
    const params = { from: 0, to: 10000 };
    const site = "demo-site-002";
    const summary = generateDemoRevenueReport(site, params) as any;
    expect(summary.ok).toBe(true);
    expect(summary.data.currencies).toHaveLength(3);
    const breakdown = generateDemoRevenueCurrencyBreakdown(site, {
      ...params,
      dimension: "country",
    }) as any;
    const orders = (rows: any[]) =>
      Object.fromEntries(
        rows.map(({ currency, items, other, orders }) => [
          currency,
          orders ??
            [...items, ...(other ? [other] : [])].reduce(
              (sum: number, row: any) => sum + row.orders,
              0,
            ),
        ]),
      );
    // Every currency keeps its own places and orders.
    expect(orders(breakdown.data.currencies)).toEqual(
      orders(summary.data.currencies),
    );
    const [first] = breakdown.data.currencies;
    expect(
      (
        generateDemoRevenueCurrencyBreakdown(site, {
          ...params,
          dimension: "country",
          currency: first.currency,
        }) as any
      ).data.currencies,
    ).toEqual([first]);
    expect(
      generateDemoRevenueCurrencyBreakdown(site, {
        ...params,
        dimension: "nothing",
      }),
    ).toMatchObject({ ok: false, error: { message: "Invalid dimension" } });
    const totals = new Map<
      string,
      { gross: bigint; refunds: bigint; orders: number; refundCount: number }
    >();
    for (const key of ["system:@purchase", "system:@refund"]) {
      const records = generateDemoEventsRecords(site, {
        ...params,
        eventKey: key,
        limit: 100,
      }) as any;
      expect(records.data.items.length).toBeGreaterThan(0);
      for (const record of records.data.items) {
        expect(record).toMatchObject({
          system: true,
          kind: "business",
          eventKey: key,
        });
        const detail = generateDemoEventRecordDetail(site, {
          ...params,
          eventId: record.eventId,
        }) as any;
        const { currency, amountMinor, orderId } = detail.data.eventData;
        expect(orderId).toEqual(expect.any(String));
        expect(Number.isSafeInteger(amountMinor)).toBe(true);
        const row = totals.get(currency) ?? {
          gross: 0n,
          refunds: 0n,
          orders: 0,
          refundCount: 0,
        };
        if (key === "system:@purchase") {
          row.gross += BigInt(amountMinor);
          row.orders++;
        } else {
          row.refunds += BigInt(amountMinor);
          row.refundCount++;
        }
        totals.set(currency, row);
      }
    }
    for (const row of summary.data.currencies) {
      const actual = totals.get(row.currency)!;
      expect(row).toMatchObject({
        grossMinor: actual.gross.toString(),
        refundsMinor: actual.refunds.toString(),
        netMinor: (actual.gross - actual.refunds).toString(),
        orders: actual.orders,
        refunds: actual.refundCount,
      });
    }
    expect(generateDemoEventTypes(site, params)).toMatchObject({
      data: {
        items: expect.arrayContaining([
          expect.objectContaining({
            eventKey: "system:@purchase",
            kind: "business",
            views: 35,
          }),
          expect.objectContaining({
            eventKey: "custom:@purchase",
            kind: "custom",
            views: 1,
          }),
        ]),
      },
    });
    expect(
      generateDemoEventsRecords(site, { ...params, eventName: "@purchase" }),
    ).toMatchObject({
      data: {
        items: [
          expect.objectContaining({
            eventKey: "custom:@purchase",
            system: false,
          }),
        ],
      },
    });
    expect(
      generateDemoEventTypeDetail(site, {
        ...params,
        eventKey: "system:@purchase",
      }),
    ).toMatchObject({ eventName: "@purchase", summary: { events: 35 } });
    expect(generateDemoRevenueReport("demo-site-001", params)).toMatchObject({
      ok: true,
      data: { currencies: [] },
    });
    expect(
      generateDemoRevenueOrders(site, { ...params, currency: "BAD" }),
    ).toMatchObject({ ok: false, error: { message: "Invalid currency" } });
  });

  it("returns empty event type detail fallbacks for a missing event name", () => {
    const visits = [
      makeVisit({
        visitId: "signup",
        eventType: "signup",
        startedAt: 1_000,
      }),
    ];
    const dataset = makeDataset(visits);
    mockBuildDemoFactDataset.mockReturnValue(dataset);
    mockApplyDemoFilters.mockReturnValue(makeFiltered(visits));

    const result = generateDemoEventTypeDetail("site", {
      from: 0,
      to: 3_600_000,
      interval: "hour",
      timeZone: "UTC",
    }) as any;

    expect(result.eventName).toBe("");
    expect(result.summary).toMatchObject({
      events: 0,
      eventTypes: 0,
      sessions: 0,
      visitors: 0,
      avgEventsPerSession: 0,
      shareOfAllEvents: 0,
    });
    expect(result.trend.data).toEqual([
      { bucket: 0, timestampMs: 0, events: 0, visitors: 0 },
      { bucket: 1, timestampMs: 3_600_000, events: 0, visitors: 0 },
    ]);
    expect(result.breakdowns).toEqual({
      pages: [],
      countries: [],
      devices: [],
      browsers: [],
    });
    expect(result.cards.page.path).toEqual([]);
    expect(result.cards.source.domain).toEqual([]);
    expect(result.cards.client.browser).toEqual([]);
    expect(result.cards.geo.country).toEqual([]);
  });

  it("returns field values across event types when no event name is provided", () => {
    const visits = [
      makeVisit({ visitId: "one", eventType: "signup" }),
      makeVisit({ visitId: "two", eventType: "signup", sessionId: "s2" }),
    ];
    const dataset = makeDataset(visits);
    mockBuildDemoFactDataset.mockReturnValue(dataset);
    mockApplyDemoFilters.mockReturnValue(makeFiltered(visits));

    const allEventTypes = generateDemoEventTypeFieldValues("site", {
      eventName: "",
      fieldPath: "/plan",
      fieldValueType: "string",
    }) as any;
    expect(allEventTypes).toMatchObject({
      ok: true,
      fieldPath: "/plan",
      fieldValueType: "string",
    });
    expect(allEventTypes.data.items.length).toBeGreaterThan(0);

    const result = generateDemoEventTypeFieldValues("site", {
      eventName: "signup",
      fieldPath: "/plan",
      fieldValueType: "string",
      limit: 5,
    }) as any;
    expect(result.ok).toBe(true);
    expect(result.data.items.length).toBeGreaterThan(0);
    expect(result.data.items[0]).toEqual(
      expect.objectContaining({
        value: expect.any(String),
        events: expect.any(Number),
      }),
    );
  });

  it("short-circuits field values for each missing required field param", () => {
    mockBuildDemoFactDataset.mockReturnValue(
      makeDataset([makeVisit({ visitId: "one", eventType: "signup" })]),
    );

    expect(
      generateDemoEventTypeFieldValues("site", {
        eventName: "signup",
        fieldPath: "",
        fieldValueType: "string",
      }),
    ).toEqual({
      ok: true,
      fieldPath: "",
      fieldValueType: "string",
      data: {
        items: [],
        pagination: {
          limit: 25,
          returned: 0,
          hasMore: false,
          nextCursor: null,
        },
      },
    });
    expect(
      generateDemoEventTypeFieldValues("site", {
        eventName: "signup",
        fieldPath: "/plan",
        fieldValueType: "",
      }),
    ).toEqual({
      ok: true,
      fieldPath: "/plan",
      fieldValueType: "",
      data: {
        items: [],
        pagination: {
          limit: 25,
          returned: 0,
          hasMore: false,
          nextCursor: null,
        },
      },
    });
    expect(mockApplyDemoFilters).not.toHaveBeenCalled();
  });

  it("returns empty field values when the requested type has no scalar matches", () => {
    const visits = [
      makeVisit({ visitId: "one", eventType: "signup" }),
      makeVisit({ visitId: "two", eventType: "signup", sessionId: "s2" }),
    ];
    const dataset = makeDataset(visits);
    mockBuildDemoFactDataset.mockReturnValue(dataset);
    mockApplyDemoFilters.mockReturnValue(makeFiltered(visits));

    expect(
      generateDemoEventTypeFieldValues("site", {
        eventName: "signup",
        fieldPath: "/plan",
        fieldValueType: "number",
      }),
    ).toEqual({
      ok: true,
      fieldPath: "/plan",
      fieldValueType: "number",
      data: {
        items: [],
        pagination: {
          limit: 25,
          returned: 0,
          hasMore: false,
          nextCursor: null,
        },
      },
    });
  });

  it("returns a requested record detail and keeps unknown IDs empty", () => {
    const visits = [
      makeVisit({ visitId: "first", eventType: "signup", startedAt: 1_000 }),
      makeVisit({
        visitId: "second",
        eventType: "purchase",
        startedAt: 2_000,
        sessionId: "s2",
      }),
    ];
    const dataset = makeDataset(visits);
    mockBuildDemoFactDataset.mockReturnValue(dataset);

    expect(
      generateDemoEventRecordDetail("site", {
        from: 0,
        to: 10_000,
        eventId: "first:signup",
      }),
    ).toMatchObject({
      ok: true,
      data: {
        event: { eventId: "first:signup", eventName: "signup" },
        context: { visitId: "first", sessionId: "s1" },
        eventData: { page: { path: "/home" } },
      },
    });

    expect(
      generateDemoEventRecordDetail("site", {
        from: 0,
        to: 10_000,
        eventId: "missing",
      }),
    ).toEqual({ ok: true, data: null });
  });

  it("returns null record detail when the dataset has no custom events", () => {
    mockBuildDemoFactDataset.mockReturnValue(
      makeDataset([makeVisit({ eventType: "pageview" })]),
    );

    expect(generateDemoEventRecordDetail("site", { from: 0, to: 1 })).toEqual({
      ok: true,
      data: null,
    });
  });

  it("maps event records with region fallback and operating system labels", () => {
    const visits = [
      makeVisit({
        visitId: "linux-event",
        eventType: "download",
        regionName: "",
        region: "DE::BE::Berlin",
        osVersion: "Ubuntu 24.04",
      }),
    ];
    const dataset = makeDataset(visits);
    mockBuildDemoFactDataset.mockReturnValue(dataset);
    mockApplyDemoFilters.mockReturnValue(makeFiltered(visits));

    const result = generateDemoEventsRecords("site", {
      from: 0,
      to: 10_000,
    }) as any;

    expect(result.data.items).toEqual([
      expect.objectContaining({
        eventId: "linux-event:download",
        region: "DE::BE::Berlin",
        os: "Ubuntu",
        osVersion: "Ubuntu 24.04",
        nodeCount: 18,
        valueCount: 13,
      }),
    ]);
  });
});
function makeDataset(
  visits: DemoVisitFact[],
  options: { viewWeight?: number } = {},
): DemoFactDataset {
  const dataset: DemoFactDataset = {
    from: 0,
    to: 1,
    viewWeight: options.viewWeight ?? 1,
    visits,
    sessions: new Map(),
    visitors: new Map(),
  };
  for (const visit of visits) {
    dataset.sessions.set(visit.sessionId, {
      sessionId: visit.sessionId,
      visitorId: visit.visitorId,
      entryPath: visit.pathname,
      exitPath: visit.pathname,
      weight: 1,
    });
    dataset.visitors.set(visit.visitorId, {
      visitorId: visit.visitorId,
      weight: 1,
    });
  }
  return dataset;
}
function makeFiltered(visits: DemoVisitFact[]): DemoFilteredFacts {
  const sessions = new Set(visits.map((visit) => visit.sessionId));
  const visitors = new Set(visits.map((visit) => visit.visitorId));
  const visitsBySession = new Map<string, number>();
  for (const visit of visits) {
    visitsBySession.set(
      visit.sessionId,
      (visitsBySession.get(visit.sessionId) ?? 0) + 1,
    );
  }
  return { visits, sessions, visitors, visitsBySession };
}
function makeVisit(overrides: Partial<DemoVisitFact> = {}): DemoVisitFact {
  return {
    visitId: "v1",
    sessionId: "s1",
    visitorId: "u1",
    startedAt: 0,
    pathname: "/home",
    title: "Home",
    hostname: "example.test",
    referrerHost: "",
    referrerUrl: "",
    browser: "Chrome",
    browserVersion: "138",
    osVersion: "Windows 11",
    deviceType: "Desktop",
    language: "en-US",
    screenSize: "1920x1080",
    country: "US",
    regionCode: "CA",
    regionName: "California",
    region: "US::CA::California",
    cityName: "San Francisco",
    city: "US::CA::California::San Francisco",
    continent: "North America",
    timezone: "UTC",
    organization: "Example ISP",
    latitude: 0,
    longitude: 0,
    eventType: "signup",
    durationMs: 1000,
    ...overrides,
  };
}
