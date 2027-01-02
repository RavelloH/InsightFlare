import { describe, expect, it, vi } from "vitest";

import {
  demoRetentionMembers,
  generateDemoRetention,
} from "@/lib/demo/analytics/retention";
import type * as FactBuilder from "@/lib/demo/realtime/fact-builder";
import type {
  DemoFactDataset,
  DemoFilteredFacts,
  DemoVisitFact,
} from "@/lib/demo/realtime/types";
const { mockApplyDemoFilters, mockBuildDemoFactDataset, mockSiteEvents } =
  vi.hoisted(() => ({
    mockApplyDemoFilters: vi.fn(),
    mockBuildDemoFactDataset: vi.fn(),
    mockSiteEvents: vi.fn(),
  }));
vi.mock("@/lib/demo/realtime/events-facts", () => ({
  createDemoSiteEventFacts: mockSiteEvents,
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
describe("mock/analytics-retention coverage", () => {
  it("builds event cohorts from the start event and counts only return events", () => {
    const visits = [
      makeVisit({ visitId: "u1", visitorId: "u1", startedAt: 1_000 }),
      makeVisit({ visitId: "u2", visitorId: "u2", sessionId: "s2" }),
      makeVisit({ visitId: "u3", visitorId: "u3", sessionId: "s3" }),
    ];
    const event = (name: string, visit: DemoVisitFact, occurredAt: number) => ({
      eventId: `${name}-${visit.visitId}-${occurredAt}`,
      eventName: name,
      occurredAt,
      receivedAt: occurredAt,
      sequence: 0,
      visit,
    });
    mockBuildDemoFactDataset.mockReturnValue(makeDataset(visits));
    mockApplyDemoFilters.mockReturnValue(makeFiltered(visits));
    mockSiteEvents.mockReturnValue([
      event("signup", visits[0]!, 1_000),
      event("purchase", visits[0]!, 3_600_000 + 1_000),
      event("signup", visits[1]!, 2_000),
      event("purchase", visits[2]!, 3_000),
    ]);

    expect(
      generateDemoRetention("site", {
        from: 0,
        to: 2 * 3_600_000,
        granularity: "hour",
        timeZone: "UTC",
        startEvent: "custom:signup",
        returnEvent: "custom:purchase",
      }),
    ).toEqual({
      ok: true,
      granularity: "hour",
      cohorts: [
        {
          bucket: 0,
          size: 2,
          periods: [{ index: 1, visitors: 1, rate: 0.5, lastVisitors: 1 }],
        },
      ],
    });
  });

  it("filters same-bucket event retention returns and members by earliest start timestamp", () => {
    const visits = [
      makeVisit({ visitId: "v-pre", visitorId: "u-pre", startedAt: 100 }),
      makeVisit({
        visitId: "v-post",
        visitorId: "u-post",
        sessionId: "s2",
        startedAt: 100,
      }),
      makeVisit({
        visitId: "v-same",
        visitorId: "u-same",
        sessionId: "s3",
        startedAt: 100,
      }),
      makeVisit({
        visitId: "v-ooo",
        visitorId: "u-ooo",
        sessionId: "s4",
        startedAt: 100,
      }),
      makeVisit({
        visitId: "v-ooo-pre",
        visitorId: "u-ooo-pre",
        sessionId: "s5",
        startedAt: 100,
      }),
    ];
    const event = (name: string, visit: DemoVisitFact, occurredAt: number) => ({
      eventId: `${name}-${visit.visitId}-${occurredAt}`,
      eventName: name,
      occurredAt,
      receivedAt: occurredAt,
      sequence: 0,
      visit,
    });
    mockBuildDemoFactDataset.mockReturnValue(makeDataset(visits));
    mockApplyDemoFilters.mockReturnValue(makeFiltered(visits));
    mockSiteEvents.mockReturnValue([
      event("purchase", visits[0]!, 100),
      event("signup", visits[0]!, 200),
      event("signup", visits[1]!, 200),
      event("purchase", visits[1]!, 300),
      event("signup", visits[2]!, 250),
      event("purchase", visits[2]!, 250),
      event("signup", visits[3]!, 500),
      event("purchase", visits[3]!, 400),
      event("signup", visits[3]!, 300),
      event("signup", visits[4]!, 500),
      event("purchase", visits[4]!, 250),
      event("signup", visits[4]!, 300),
    ]);

    const baseParams = {
      from: 0,
      to: 2 * 3_600_000,
      granularity: "hour",
      timeZone: "UTC",
      startEvent: "custom:signup",
      returnEvent: "custom:purchase",
    };

    expect(generateDemoRetention("site", baseParams)).toEqual({
      ok: true,
      granularity: "hour",
      cohorts: [
        {
          bucket: 0,
          size: 5,
          periods: [{ index: 0, visitors: 3, rate: 0.6, lastVisitors: 3 }],
        },
      ],
    });

    const returned = demoRetentionMembers("site", {
      ...baseParams,
      retentionCohort: 0,
      retentionPeriod: 0,
      analysisOutcome: "returned",
    });
    expect([...returned].sort()).toEqual(["u-ooo", "u-post", "u-same"]);

    const notReturned = demoRetentionMembers("site", {
      ...baseParams,
      retentionCohort: 0,
      retentionPeriod: 0,
      analysisOutcome: "notReturned",
    });
    expect([...notReturned].sort()).toEqual(["u-ooo-pre", "u-pre"]);

    const returnedOnOrAfter = demoRetentionMembers("site", {
      ...baseParams,
      retentionCohort: 0,
      retentionPeriod: 0,
      retentionMode: "onOrAfter",
      analysisOutcome: "returned",
    });
    expect([...returnedOnOrAfter].sort()).toEqual([
      "u-ooo",
      "u-post",
      "u-same",
    ]);
  });

  it("ignores retention event params that are not event keys", () => {
    const visits = [makeVisit({ visitorId: "u1", startedAt: 1_000 })];
    mockBuildDemoFactDataset.mockReturnValue(makeDataset(visits));
    mockApplyDemoFilters.mockReturnValue(makeFiltered(visits));
    mockSiteEvents.mockClear();

    generateDemoRetention("site", {
      from: 0,
      to: 3_600_000,
      granularity: "hour",
      timeZone: "UTC",
      startEvent: "signup",
    });
    expect(mockSiteEvents).not.toHaveBeenCalled();
  });

  it("builds retention cohorts from first visitor bucket and weighted visitors", () => {
    const visits = [
      makeVisit({ visitId: "u1-a", visitorId: "u1", startedAt: 1_000 }),
      makeVisit({
        visitId: "u1-b",
        visitorId: "u1",
        sessionId: "s2",
        startedAt: 3_600_000 + 1_000,
      }),
      makeVisit({
        visitId: "u2-a",
        visitorId: "u2",
        sessionId: "s3",
        startedAt: 3_600_000 + 2_000,
      }),
      makeVisit({
        visitId: "blank",
        visitorId: "   ",
        sessionId: "s4",
        startedAt: 2_000,
      }),
    ];
    const dataset = makeDataset(visits);
    dataset.visitors.get("u1")!.weight = 2;
    dataset.visitors.get("u2")!.weight = 3;
    mockBuildDemoFactDataset.mockReturnValue(dataset);
    mockApplyDemoFilters.mockReturnValue(makeFiltered(visits));

    expect(
      generateDemoRetention("site", {
        from: 0,
        to: 2 * 3_600_000,
        granularity: "hour",
        timeZone: "UTC",
      }),
    ).toEqual({
      ok: true,
      granularity: "hour",
      cohorts: [
        {
          bucket: 0,
          size: 2,
          periods: [
            { index: 0, visitors: 2, rate: 1 },
            { index: 1, visitors: 2, rate: 1, lastVisitors: 2 },
          ],
        },
        {
          bucket: 3_600_000,
          size: 3,
          periods: [{ index: 0, visitors: 3, rate: 1, lastVisitors: 3 }],
        },
      ],
    });
  });

  it("uses the earliest bucket when filtered visits are not chronological", () => {
    const visits = [
      makeVisit({
        visitId: "u1-later",
        visitorId: "u1",
        startedAt: 60_000 + 1_000,
      }),
      makeVisit({
        visitId: "u1-earlier",
        visitorId: "u1",
        sessionId: "s2",
        startedAt: 1_000,
      }),
    ];
    const dataset = makeDataset(visits);
    mockBuildDemoFactDataset.mockReturnValue(dataset);
    mockApplyDemoFilters.mockReturnValue(makeFiltered(visits));

    expect(
      generateDemoRetention("site", {
        from: 0,
        to: 2 * 60_000,
        granularity: "minute",
        timeZone: "UTC",
      }),
    ).toEqual({
      ok: true,
      granularity: "minute",
      cohorts: [
        {
          bucket: 0,
          size: 1,
          periods: [
            { index: 0, visitors: 1, rate: 1 },
            { index: 1, visitors: 1, rate: 1, lastVisitors: 1 },
          ],
        },
      ],
    });
  });

  it("accepts every explicit granularity and filters zero-weight cohorts", () => {
    const visits = [
      makeVisit({ visitId: "inside", visitorId: "u1", startedAt: 1_000 }),
      makeVisit({
        visitId: "outside-minute-window",
        visitorId: "u2",
        sessionId: "s2",
        startedAt: 2 * 60_000,
      }),
    ];
    const dataset = makeDataset(visits);
    dataset.visitors.clear();
    mockBuildDemoFactDataset.mockReturnValue(dataset);
    mockApplyDemoFilters.mockReturnValue(makeFiltered(visits));

    for (const granularity of ["minute", "day", "week", "month"] as const) {
      expect(
        generateDemoRetention("site", {
          from: 0,
          to: 60_000,
          granularity,
          timeZone: "UTC",
        }),
      ).toEqual({
        ok: true,
        granularity,
        cohorts: [],
      });
    }
  });

  it("falls back to week granularity and omits empty cohorts", () => {
    mockBuildDemoFactDataset.mockReturnValue(makeDataset([]));
    mockApplyDemoFilters.mockReturnValue(makeFiltered([]));

    expect(
      generateDemoRetention("site", {
        from: 0,
        to: 1,
        granularity: "century",
      }),
    ).toEqual({
      ok: true,
      granularity: "week",
      cohorts: [],
    });
  });

  it("skips visits whose start time falls outside the generated buckets", () => {
    const visits = [
      makeVisit({ visitId: "in-range", visitorId: "u1", startedAt: 1_000 }),
      makeVisit({
        visitId: "after-window",
        visitorId: "u2",
        sessionId: "s-late",
        startedAt: 60 * 60 * 1000, // beyond `to`
      }),
    ];
    const dataset = makeDataset(visits);
    mockBuildDemoFactDataset.mockReturnValue(dataset);
    mockApplyDemoFilters.mockReturnValue(makeFiltered(visits));

    expect(
      generateDemoRetention("site", {
        from: 0,
        to: 1_000,
        granularity: "hour",
        timeZone: "UTC",
      }),
    ).toMatchObject({
      ok: true,
      cohorts: [
        expect.objectContaining({
          bucket: 0,
          size: 1,
          periods: [expect.objectContaining({ index: 0, visitors: 1 })],
        }),
      ],
    });
  });
});
function makeDataset(visits: DemoVisitFact[]): DemoFactDataset {
  const dataset: DemoFactDataset = {
    from: 0,
    to: 1,
    viewWeight: 1,
    visits,
    sessions: new Map(),
    visitors: new Map(),
  };
  for (const visit of visits) {
    dataset.sessions.set(visit.sessionId, {
      sessionId: visit.sessionId,
      visitorId: visit.visitorId.trim(),
      entryPath: visit.pathname,
      exitPath: visit.pathname,
      weight: 1,
    });
    const visitorId = visit.visitorId.trim();
    if (visitorId) {
      dataset.visitors.set(visitorId, { visitorId, weight: 1 });
    }
  }
  return dataset;
}
function makeFiltered(visits: DemoVisitFact[]): DemoFilteredFacts {
  const sessions = new Set(visits.map((visit) => visit.sessionId));
  const visitors = new Set(
    visits.map((visit) => visit.visitorId.trim()).filter(Boolean),
  );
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
    regionCode: "",
    regionName: "",
    region: "",
    cityName: "",
    city: "",
    continent: "North America",
    timezone: "UTC",
    organization: "Example ISP",
    latitude: 0,
    longitude: 0,
    eventType: "pageview",
    durationMs: 1000,
    ...overrides,
  };
}
