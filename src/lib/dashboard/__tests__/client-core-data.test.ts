import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  createFunnel,
  deleteFunnel,
  fetchEventRecordDetail,
  fetchEventsRecords,
  fetchEventsSummary,
  fetchEventsTrend,
  fetchEventTypeContextCards,
  fetchEventTypeDetail,
  fetchEventTypeFields,
  fetchEventTypeFieldValues,
  fetchFunnelDetail,
  fetchFunnels,
  fetchJourneyEventDetail,
  fetchPerformance,
  fetchSessionDetail,
  fetchSessions,
  fetchVisitorDetail,
  fetchVisitors,
} from "@/lib/dashboard/client/data/core";
import {
  emptyEventFieldValues,
  emptyEventRecordDetail,
  emptyEventsRecords,
  emptyEventsSummary,
  emptyEventsTrend,
  emptyEventTypeDetail,
  emptyJourneyEventDetail,
  emptyPerformance,
  emptySessionDetail,
  emptySessions,
  emptyVisitorDetail,
  emptyVisitors,
} from "@/lib/dashboard/client/data/empty";
import {
  sessionsListQueryOptions,
  startSessionsInitialReads,
} from "@/lib/dashboard/client/data/sessions";
import type { PrivateReadTransport } from "@/lib/dashboard/client/data/types";
import {
  startVisitorsInitialReads,
  visitorsListQueryOptions,
} from "@/lib/dashboard/client/data/visitors";
import {
  dashboardFilterDocumentFromPresentation,
  EMPTY_DASHBOARD_FILTER_DOCUMENT,
} from "@/lib/dashboard/filter-state";
vi.mock("@/lib/dashboard/client/request", () => ({
  fetchPrivateJson: vi.fn(),
  fetchPrivateJsonMutate: vi.fn(),
}));
vi.mock("@/lib/dashboard/client/utils", async (original) => ({
  ...(await original<object>()),
  normalizePaginatedCollection: vi.fn((value: unknown) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new Error("pagination_contract_violation");
    }
    const record = value as Record<string, unknown>;
    if (
      Object.keys(record).length !== 2 ||
      !Array.isArray(record.items) ||
      !record.pagination ||
      typeof record.pagination !== "object" ||
      Array.isArray(record.pagination)
    ) {
      throw new Error("pagination_contract_violation");
    }
    const pagination = record.pagination as Record<string, unknown>;
    if (
      Object.keys(pagination).length !== 4 ||
      typeof pagination.limit !== "number" ||
      pagination.limit < 1 ||
      pagination.returned !== record.items.length ||
      typeof pagination.hasMore !== "boolean" ||
      (pagination.nextCursor !== null &&
        typeof pagination.nextCursor !== "string") ||
      pagination.hasMore !== (pagination.nextCursor !== null)
    ) {
      throw new Error("pagination_contract_violation");
    }
    return { items: record.items, pagination };
  }),
  withFilters: vi.fn(
    (
      params: Record<string, unknown>,
      _filters: unknown,
      resolvedScope?: string,
    ) => (resolvedScope ? { ...params, scope: resolvedScope } : params),
  ),
  withPagination: vi.fn(
    (
      params: Record<string, unknown>,
      options?: { limit?: number; cursor?: string | null },
      defaultLimit?: number,
    ) => ({
      ...params,
      ...(options?.limit !== undefined
        ? { limit: options.limit }
        : defaultLimit !== undefined
          ? { limit: defaultLimit }
          : {}),
      ...(options?.cursor ? { cursor: options.cursor } : {}),
    }),
  ),
}));
import {
  fetchPrivateJson,
  fetchPrivateJsonMutate,
} from "@/lib/dashboard/client/request";
const fetchPrivateJsonMock = vi.mocked(fetchPrivateJson);
const fetchPrivateJsonMutateMock = vi.mocked(fetchPrivateJsonMutate);
const window = {
  preset: "custom" as const,
  from: 1000,
  to: 2000,
  timeZone: "UTC",
  interval: "day" as const,
};
beforeEach(() => {
  fetchPrivateJsonMock.mockReset();
  fetchPrivateJsonMutateMock.mockReset();
  fetchPrivateJsonMock.mockResolvedValue({
    ok: true,
    data: {
      items: [],
      pagination: {
        limit: 1,
        returned: 0,
        hasMore: false,
        nextCursor: null,
      },
    },
  } as any);
});
describe("strict realtime list refresh and pagination", () => {
  it("returns successful strict list responses and rejects invalid ones", async () => {
    const visitors = emptyVisitors(),
      sessions = emptySessions();
    fetchPrivateJsonMock
      .mockResolvedValueOnce(visitors)
      .mockResolvedValueOnce(sessions)
      .mockResolvedValueOnce({ ok: false } as any)
      .mockResolvedValueOnce({ ok: false } as any);
    expect(
      await fetchVisitors("site-1", window, undefined, { strict: true }),
    ).toEqual(visitors);
    expect(
      await fetchSessions("site-1", window, undefined, { strict: true }),
    ).toEqual(sessions);
    await expect(
      fetchVisitors("site-1", window, undefined, { strict: true }),
    ).rejects.toThrow("List refresh failed");
    await expect(
      fetchSessions("site-1", window, undefined, { strict: true }),
    ).rejects.toThrow("List refresh failed");
  });
  it("advances list cursors only when the page has more rows", () => {
    const input = {
      siteId: "site-1",
      window,
      filters: EMPTY_DASHBOARD_FILTER_DOCUMENT,
    };
    const vo = visitorsListQueryOptions(input),
      so = sessionsListQueryOptions(input);
    const v = emptyVisitors(),
      s = emptySessions();
    expect(vo.getNextPageParam(v, [v], null, [null])).toBeUndefined();
    expect(so.getNextPageParam(s, [s], null, [null])).toBeUndefined();
    const next = { hasMore: true, nextCursor: "cursor", limit: 1, returned: 1 };
    expect(
      vo.getNextPageParam(
        { ...v, data: { ...v.data, pagination: next } },
        [v],
        null,
        [null],
      ),
    ).toBe("cursor");
    expect(
      so.getNextPageParam(
        { ...s, data: { ...s.data, pagination: next } },
        [s],
        null,
        [null],
      ),
    ).toBe("cursor");
  });
  it("handles aborted initial reads without an unhandled rejection", async () => {
    const abort = new Error("aborted");
    abort.name = "AbortError";
    fetchPrivateJsonMock.mockRejectedValue(abort);
    const transport = vi.fn() as unknown as PrivateReadTransport;
    startVisitorsInitialReads(
      "site-1",
      window,
      new URLSearchParams(),
      transport,
    );
    startSessionsInitialReads(
      "site-1",
      window,
      new URLSearchParams(),
      transport,
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(fetchPrivateJsonMock).toHaveBeenCalledTimes(2);
  });
});
describe("fetchVisitors", () => {
  it("assembles pagination options correctly", async () => {
    fetchPrivateJsonMock.mockResolvedValueOnce({
      ok: true,
      visitors: [],
    } as any);

    await fetchVisitors("site-1", window, undefined, {
      cursor: "visitor-cursor",
      limit: 25,
      sortBy: "lastSeenAt",
      sortDir: "desc",
      search: "test",
    });

    expect(fetchPrivateJsonMock).toHaveBeenCalledWith(
      "/api/private/visitors",
      expect.objectContaining({
        cursor: "visitor-cursor",
        limit: 25,
        sortBy: "lastSeenAt",
        sortDir: "desc",
        search: "test",
      }),
    );
  });

  it("uses default limit=100 when no limit is specified", async () => {
    fetchPrivateJsonMock.mockResolvedValueOnce({ ok: true } as any);

    await fetchVisitors("site-1", window);

    expect(fetchPrivateJsonMock).toHaveBeenCalledWith(
      "/api/private/visitors",
      expect.objectContaining({ limit: 100 }),
    );
  });

  it("uses explicit limit when provided", async () => {
    fetchPrivateJsonMock.mockResolvedValueOnce({ ok: true } as any);

    await fetchVisitors("site-1", window, undefined, { limit: 50 });

    expect(fetchPrivateJsonMock).toHaveBeenCalledWith(
      "/api/private/visitors",
      expect.objectContaining({ limit: 50 }),
    );
  });

  it("uses the explicit limit", async () => {
    fetchPrivateJsonMock.mockResolvedValueOnce({ ok: true } as any);

    await fetchVisitors("site-1", window, undefined, { limit: 25 });

    const params = fetchPrivateJsonMock.mock.calls[0][1] as Record<
      string,
      unknown
    >;
    expect(params.limit).toBe(25);
  });

  it("falls back to emptyVisitors on error", async () => {
    fetchPrivateJsonMock.mockRejectedValueOnce(new Error("network"));

    const result = await fetchVisitors("site-1", window);
    expect(result).toEqual(emptyVisitors());
  });

  it("trims search parameter", async () => {
    fetchPrivateJsonMock.mockResolvedValueOnce({ ok: true } as any);

    await fetchVisitors("site-1", window, undefined, { search: "  test  " });

    expect(fetchPrivateJsonMock).toHaveBeenCalledWith(
      "/api/private/visitors",
      expect.objectContaining({ search: "test" }),
    );
  });

  it("omits empty search", async () => {
    fetchPrivateJsonMock.mockResolvedValueOnce({ ok: true } as any);

    await fetchVisitors("site-1", window, undefined, { search: "   " });

    const params = fetchPrivateJsonMock.mock.calls[0][1] as Record<
      string,
      unknown
    >;
    expect(params.search).toBeUndefined();
  });

  it("serializes goal analysis context for visitor lists", async () => {
    fetchPrivateJsonMock.mockResolvedValueOnce({ ok: true } as any);

    await fetchVisitors("site-1", window, undefined, {
      analysisContext: { type: "goal", goalId: "goal-1" },
    });

    expect(fetchPrivateJsonMock).toHaveBeenCalledWith(
      "/api/private/visitors",
      expect.objectContaining({ analysisType: "goal", analysisId: "goal-1" }),
    );
    expect(
      (fetchPrivateJsonMock.mock.calls[0][1] as Record<string, unknown>)
        .analysisStepId,
    ).toBeUndefined();
  });
});
describe("fetchSessions", () => {
  it("assembles pagination options correctly", async () => {
    fetchPrivateJsonMock.mockResolvedValueOnce({
      ok: true,
      sessions: [],
    } as any);

    await fetchSessions("site-1", window, undefined, {
      cursor: "session-cursor",
      limit: 10,
      sortBy: "startedAt",
      sortDir: "asc",
      search: "abc",
    });

    expect(fetchPrivateJsonMock).toHaveBeenCalledWith(
      "/api/private/sessions",
      expect.objectContaining({
        cursor: "session-cursor",
        limit: 10,
        sortBy: "startedAt",
        sortDir: "asc",
        search: "abc",
      }),
    );
  });

  it("falls back to emptySessions on error", async () => {
    fetchPrivateJsonMock.mockRejectedValueOnce(new Error("fail"));

    const result = await fetchSessions("site-1", window);
    expect(result).toEqual(emptySessions());
  });

  it("serializes funnel step analysis context for session lists", async () => {
    fetchPrivateJsonMock.mockResolvedValueOnce({ ok: true } as any);

    await fetchSessions("site-1", window, undefined, {
      analysisContext: {
        type: "funnel",
        funnelId: "funnel-1",
        stepId: "step-2",
        outcome: "dropoff",
      },
    });

    expect(fetchPrivateJsonMock).toHaveBeenCalledWith(
      "/api/private/sessions",
      expect.objectContaining({
        analysisType: "funnel",
        analysisId: "funnel-1",
        analysisStepId: "step-2",
        analysisOutcome: "dropoff",
      }),
    );
  });
});
describe("fetchVisitorDetail", () => {
  it("returns emptyVisitorDetail for empty visitorId", async () => {
    const result = await fetchVisitorDetail("site-1", "  ");
    expect(result).toEqual(emptyVisitorDetail());
    expect(fetchPrivateJsonMock).not.toHaveBeenCalled();
  });

  it("calls fetchPrivateJson with normalized visitorId", async () => {
    fetchPrivateJsonMock.mockResolvedValueOnce({ ok: true } as any);

    await fetchVisitorDetail(
      "site-1",
      "  visitor-123  ",
      "America/New_York",
      window,
    );

    expect(fetchPrivateJsonMock).toHaveBeenCalledWith(
      "/api/private/visitor-detail",
      expect.objectContaining({
        visitorId: "visitor-123",
        timeZone: "America/New_York",
      }),
      expect.anything(),
    );
  });
});
describe("fetchSessionDetail", () => {
  it("returns emptySessionDetail for empty sessionId", async () => {
    const result = await fetchSessionDetail("site-1", "");
    expect(result).toEqual(emptySessionDetail());
    expect(fetchPrivateJsonMock).not.toHaveBeenCalled();
  });
});
describe("fetchFunnelDetail", () => {
  it("fetches funnel lists by site", async () => {
    fetchPrivateJsonMock.mockResolvedValueOnce({ funnels: [] } as any);

    await fetchFunnels("site-1");

    expect(fetchPrivateJsonMock).toHaveBeenCalledWith("/api/private/funnels", {
      siteId: "site-1",
      limit: 100,
    });
  });

  it("throws for empty funnelId", async () => {
    await expect(fetchFunnelDetail("site-1", "  ", window)).rejects.toThrow(
      "Funnel id is required",
    );
    expect(fetchPrivateJsonMock).not.toHaveBeenCalled();
  });

  it("creates and deletes funnels through mutation requests", async () => {
    fetchPrivateJsonMutateMock.mockResolvedValueOnce({ ok: true } as any);
    fetchPrivateJsonMutateMock.mockResolvedValueOnce({ ok: true } as any);

    await createFunnel("site-1", {
      name: "Signup",
      progressionScope: "session",
      conversionWindowMs: null,
      steps: [
        { id: "step-1", filterDsl: 'page.path eq "/signup"' },
        { id: "step-2", filterDsl: 'event.name eq "complete"' },
      ],
    });
    await deleteFunnel("site-1", "funnel-1");

    expect(fetchPrivateJsonMutateMock).toHaveBeenNthCalledWith(
      1,
      "/api/private/funnels",
      "POST",
      { siteId: "site-1" },
      {
        name: "Signup",
        progressionScope: "session",
        conversionWindowMs: null,
        steps: [
          { id: "step-1", filterDsl: 'page.path eq "/signup"' },
          { id: "step-2", filterDsl: 'event.name eq "complete"' },
        ],
      },
    );
    expect(fetchPrivateJsonMutateMock).toHaveBeenNthCalledWith(
      2,
      "/api/private/funnels",
      "DELETE",
      { siteId: "site-1", id: "funnel-1" },
    );
  });
});
describe("fetchEventTypeDetail", () => {
  it("returns emptyEventTypeDetail for empty eventName", async () => {
    const result = await fetchEventTypeDetail("site-1", window, "  ");
    expect(result).toEqual(emptyEventTypeDetail(""));
    expect(fetchPrivateJsonMock).not.toHaveBeenCalled();
  });

  it("falls back to emptyEventTypeDetail on error", async () => {
    fetchPrivateJsonMock.mockRejectedValueOnce(new Error("fail"));

    const result = await fetchEventTypeDetail("site-1", window, "click");
    expect(result).toEqual(emptyEventTypeDetail("click"));
  });

  it("requests the private summary-only detail shape", async () => {
    await fetchEventTypeDetail("site-1", window, "click");

    expect(fetchPrivateJsonMock).toHaveBeenCalledWith(
      "/api/private/event-type-detail",
      expect.objectContaining({
        includeContext: "false",
        includeBreakdowns: "false",
      }),
    );
  });
});
describe("fetchEventTypeFields", () => {
  it("loads fields across event types without an event name", async () => {
    await fetchEventTypeFields("site-1", window, "  ");

    expect(fetchPrivateJsonMock).toHaveBeenCalledWith(
      "/api/private/event-type-fields",
      expect.not.objectContaining({ eventName: expect.anything() }),
      { signal: undefined },
    );
  });

  it("uses the private fields endpoint and keeps filters", async () => {
    await fetchEventTypeFields(
      "site-1",
      window,
      "click",
      dashboardFilterDocumentFromPresentation({ country: "CN" }),
    );

    expect(fetchPrivateJsonMock).toHaveBeenCalledWith(
      "/api/private/event-type-fields",
      expect.objectContaining({ eventName: "click" }),
      { signal: undefined },
    );
  });

  it("passes the resolved scope for payload field suggestions", async () => {
    await fetchEventTypeFields("site-1", window, "click", undefined, {
      resolvedScope: "session",
    });

    expect(fetchPrivateJsonMock).toHaveBeenCalledWith(
      "/api/private/event-type-fields",
      expect.objectContaining({ scope: "session" }),
      { signal: undefined },
    );
  });

  it("falls back to empty fields when the request fails", async () => {
    fetchPrivateJsonMock.mockRejectedValueOnce(new Error("fail"));

    await expect(
      fetchEventTypeFields("site-1", window, "click"),
    ).resolves.toEqual({
      ok: true,
      eventName: "click",
      data: {
        items: [],
        pagination: {
          limit: 100,
          returned: 0,
          hasMore: false,
          nextCursor: null,
        },
      },
    });
  });
});
describe("fetchEventTypeContextCards", () => {
  it("skips requests until both event and card keys are available", async () => {
    const cards = await fetchEventTypeContextCards(
      "site-1",
      window,
      " ",
      "path",
    );

    expect(cards).toEqual(emptyEventTypeDetail("").cards);
    expect(fetchPrivateJsonMock).not.toHaveBeenCalled();
  });

  it("loads the requested context card and returns its response shape", async () => {
    const cards = emptyEventTypeDetail("click").cards;
    cards.page.path = [
      { label: "/pricing", views: 2, sessions: 1, visitors: 1 },
    ];
    fetchPrivateJsonMock.mockResolvedValueOnce({ cards } as any);

    await expect(
      fetchEventTypeContextCards(
        "site-1",
        window,
        " click ",
        " path ",
        dashboardFilterDocumentFromPresentation({ country: "CN" }),
      ),
    ).resolves.toEqual(cards);
    expect(fetchPrivateJsonMock).toHaveBeenCalledWith(
      "/api/private/event-type-context",
      expect.objectContaining({ eventName: "click", cards: "path" }),
    );
  });

  it("falls back to an empty card shape when context loading fails", async () => {
    fetchPrivateJsonMock.mockRejectedValueOnce(new Error("fail"));

    await expect(
      fetchEventTypeContextCards("site-1", window, "click", "path"),
    ).resolves.toEqual(emptyEventTypeDetail("click").cards);
  });
});
describe("fetchEventTypeFieldValues", () => {
  it("forwards a trimmed search term", async () => {
    fetchPrivateJsonMock.mockResolvedValueOnce(
      emptyEventFieldValues("path", "string"),
    );

    await fetchEventTypeFieldValues(
      "site-1",
      window,
      "click",
      "path",
      "string",
      undefined,
      { search: "  pro  " },
    );

    expect(fetchPrivateJsonMock).toHaveBeenCalledWith(
      "/api/private/event-type-field-values",
      expect.objectContaining({ search: "pro" }),
      { signal: undefined },
    );
  });

  it.each(["#element_click", "#element_impression"])(
    "uses the exact system identity for %s ranking with filters",
    async (name) => {
      fetchPrivateJsonMock.mockResolvedValueOnce(
        emptyEventFieldValues("/elementKey", "string"),
      );
      await fetchEventTypeFieldValues(
        "site-1",
        window,
        "system:" + name,
        "/elementKey",
        "string",
        dashboardFilterDocumentFromPresentation({ path: "/docs" }),
        { limit: 10, resolvedScope: "visitor" },
      );
      expect(fetchPrivateJsonMock).toHaveBeenCalledWith(
        "/api/private/event-type-field-values",
        expect.objectContaining({
          eventKey: "system:" + name,
          fieldPath: "/elementKey",
          scope: "visitor",
          limit: 10,
        }),
        { signal: undefined },
      );
      expect(fetchPrivateJsonMock.mock.calls[0][1]).not.toHaveProperty(
        "eventName",
      );
    },
  );

  it("passes the resolved scope with event payload value filters", async () => {
    fetchPrivateJsonMock.mockResolvedValueOnce(
      emptyEventFieldValues("payload.plan", "string"),
    );

    await fetchEventTypeFieldValues(
      "site-1",
      window,
      "click",
      "payload.plan",
      "string",
      dashboardFilterDocumentFromPresentation({ path: "/pricing" }),
      { resolvedScope: "visitor" },
    );

    expect(fetchPrivateJsonMock).toHaveBeenCalledWith(
      "/api/private/event-type-field-values",
      expect.objectContaining({
        scope: "visitor",
      }),
      { signal: undefined },
    );
  });

  it("loads field values across event types without an event name", async () => {
    await fetchEventTypeFieldValues("site-1", window, "  ", "field", "string");

    expect(fetchPrivateJsonMock).toHaveBeenCalledWith(
      "/api/private/event-type-field-values",
      expect.not.objectContaining({ eventName: expect.anything() }),
      { signal: undefined },
    );
  });

  it("returns emptyEventFieldValues for empty fieldPath", async () => {
    const result = await fetchEventTypeFieldValues(
      "site-1",
      window,
      "click",
      "",
      "string",
    );
    expect(result).toEqual(emptyEventFieldValues("", "string"));
    expect(fetchPrivateJsonMock).not.toHaveBeenCalled();
  });

  it("falls back on error", async () => {
    fetchPrivateJsonMock.mockRejectedValueOnce(new Error("fail"));

    const result = await fetchEventTypeFieldValues(
      "site-1",
      window,
      "click",
      "path",
      "number",
    );
    expect(result).toEqual(emptyEventFieldValues("path", "number"));
  });
});
describe("fetchEventRecordDetail", () => {
  it("returns emptyEventRecordDetail for empty eventId", async () => {
    const result = await fetchEventRecordDetail("site-1", "  ");
    expect(result).toEqual(emptyEventRecordDetail());
    expect(fetchPrivateJsonMock).not.toHaveBeenCalled();
  });

  it("falls back on error", async () => {
    fetchPrivateJsonMock.mockRejectedValueOnce(new Error("fail"));

    const result = await fetchEventRecordDetail("site-1", "evt-1");
    expect(result).toEqual(emptyEventRecordDetail());
  });

  it("can preserve detail request errors for the drawer", async () => {
    fetchPrivateJsonMock.mockRejectedValueOnce(new Error("fail"));

    await expect(
      fetchEventRecordDetail("site-1", "evt-1", undefined, {
        preserveErrors: true,
      }),
    ).rejects.toThrow("fail");
  });

  it("forwards cancellation signals and preserves aborts", async () => {
    const controller = new AbortController();
    fetchPrivateJsonMock.mockResolvedValueOnce(emptyEventRecordDetail());

    await fetchEventRecordDetail("site-1", "evt-1", window, {
      signal: controller.signal,
    });

    expect(fetchPrivateJsonMock).toHaveBeenCalledWith(
      "/api/private/event-record-detail",
      expect.objectContaining({ siteId: "site-1", eventId: "evt-1" }),
      { signal: controller.signal },
    );

    const aborted = new AbortController();
    aborted.abort();
    fetchPrivateJsonMock.mockRejectedValueOnce(
      new DOMException("Aborted", "AbortError"),
    );

    await expect(
      fetchEventRecordDetail("site-1", "evt-1", window, {
        signal: aborted.signal,
      }),
    ).rejects.toMatchObject({ name: "AbortError" });
  });
});
describe("fetchJourneyEventDetail", () => {
  it("returns empty detail on ordinary failure but preserves abort and explicit errors", async () => {
    const error = new Error("offline"),
      abort = new Error("aborted");
    abort.name = "AbortError";
    fetchPrivateJsonMock
      .mockRejectedValueOnce(error)
      .mockRejectedValueOnce(abort)
      .mockRejectedValueOnce(error);
    expect(
      await fetchJourneyEventDetail("site-1", "visit", "pageview"),
    ).toEqual(emptyJourneyEventDetail());
    await expect(
      fetchJourneyEventDetail("site-1", "visit", "pageview"),
    ).rejects.toBe(abort);
    await expect(
      fetchJourneyEventDetail("site-1", "visit", "pageview", window, {
        preserveErrors: true,
      }),
    ).rejects.toBe(error);
  });
  it("returns an empty detail without requesting an empty event id", async () => {
    const result = await fetchJourneyEventDetail("site-1", "  ", "pageview");

    expect(result).toEqual(emptyJourneyEventDetail());
    expect(fetchPrivateJsonMock).not.toHaveBeenCalled();
  });

  it("forwards the event kind, time window, and parent identifiers", async () => {
    fetchPrivateJsonMock.mockResolvedValueOnce(emptyJourneyEventDetail());
    const controller = new AbortController();

    await fetchJourneyEventDetail("site-1", "visit-1", "pageview", window, {
      sessionId: "session-1",
      visitId: "visit-1",
      signal: controller.signal,
    });

    expect(fetchPrivateJsonMock).toHaveBeenCalledWith(
      "/api/private/journey-event-detail",
      {
        siteId: "site-1",
        eventId: "visit-1",
        eventKind: "pageview",
        from: 1000,
        to: 2000,
        sessionId: "session-1",
        visitId: "visit-1",
      },
      { signal: controller.signal },
    );
  });
});
describe("fetchEventsTrend", () => {
  it("unwraps the edge response envelope before chart consumers read the trend", async () => {
    fetchPrivateJsonMock.mockResolvedValueOnce({
      ok: true,
      data: {
        interval: "day",
        series: [
          {
            key: "custom-event",
            eventName: "custom_event",
            label: "custom_event",
            events: 3,
            sessions: 2,
            visitors: 2,
          },
        ],
        data: [
          {
            bucket: 0,
            timestampMs: 1000,
            totalEvents: 3,
            eventsBySeries: { "custom-event": 3 },
          },
        ],
      },
    } as any);

    await expect(fetchEventsTrend("site-1", window)).resolves.toMatchObject({
      ok: true,
      interval: "day",
      series: [{ key: "custom-event" }],
      data: [{ totalEvents: 3 }],
    });
  });

  it("includes eventName when provided", async () => {
    fetchPrivateJsonMock.mockResolvedValueOnce({
      ok: true,
      data: { interval: "day", series: [], data: [] },
    } as any);

    await fetchEventsTrend("site-1", window, undefined, { eventName: "click" });

    expect(fetchPrivateJsonMock).toHaveBeenCalledWith(
      "/api/private/events-trend",
      expect.objectContaining({ eventName: "click" }),
    );
  });

  it("omits eventName when not provided", async () => {
    fetchPrivateJsonMock.mockResolvedValueOnce({
      ok: true,
      data: { interval: "day", series: [], data: [] },
    } as any);

    await fetchEventsTrend("site-1", window);

    const params = fetchPrivateJsonMock.mock.calls[0][1] as Record<
      string,
      unknown
    >;
    expect(params.eventName).toBeUndefined();
  });

  it("rejects the legacy top-level trend shape", async () => {
    fetchPrivateJsonMock.mockResolvedValueOnce({
      ok: true,
      interval: "day",
      series: [],
      data: [],
    } as any);

    await expect(fetchEventsTrend("site-1", window)).rejects.toThrow(
      "events_trend_contract_violation",
    );
  });

  it("falls back on error", async () => {
    fetchPrivateJsonMock.mockRejectedValueOnce(new Error("fail"));

    const result = await fetchEventsTrend("site-1", window);
    expect(result).toEqual(emptyEventsTrend(window.interval));
  });
});
describe("fetchEventsRecords", () => {
  it("propagates strict refresh failures instead of silently returning an empty page", async () => {
    const options = { strict: true, limit: 20 };
    fetchPrivateJsonMock.mockRejectedValueOnce(new Error("network failure"));
    await expect(
      fetchEventsRecords("site-1", window, undefined, options),
    ).rejects.toThrow("network failure");
    const pagination = {
      limit: 20,
      returned: 1,
      hasMore: false,
      nextCursor: null,
    };
    fetchPrivateJsonMock.mockResolvedValueOnce({
      ok: false,
      data: { items: [], pagination },
    } as any);
    await expect(
      fetchEventsRecords("site-1", window, undefined, options),
    ).rejects.toThrow("List refresh failed");
    fetchPrivateJsonMock.mockResolvedValueOnce({
      ok: true,
      data: { items: [{ eventId: "x" }], pagination },
    } as any);
    await expect(
      fetchEventsRecords("site-1", window, undefined, options),
    ).rejects.toThrow("List refresh failed");
    fetchPrivateJsonMock.mockResolvedValueOnce({
      ok: true,
      data: { items: [{ eventId: "", occurredAt: 123 }], pagination },
    } as any);
    await expect(
      fetchEventsRecords("site-1", window, undefined, options),
    ).rejects.toThrow("List refresh failed");
    const valid = {
      ok: true,
      data: { items: [{ eventId: "a", occurredAt: 123 }], pagination },
    };
    fetchPrivateJsonMock.mockResolvedValueOnce(valid as any);
    await expect(
      fetchEventsRecords("site-1", window, undefined, options),
    ).resolves.toEqual(valid);
  });

  it("assembles search and eventName parameters", async () => {
    fetchPrivateJsonMock.mockResolvedValueOnce({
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
    } as any);

    await fetchEventsRecords("site-1", window, undefined, {
      search: "test",
      eventName: "click",
      cursor: "event-cursor",
      limit: 20,
      sortBy: "occurredAt",
      sortDir: "desc",
    });

    expect(fetchPrivateJsonMock).toHaveBeenCalledWith(
      "/api/private/events-records",
      expect.objectContaining({
        search: "test",
        eventName: "click",
        cursor: "event-cursor",
        limit: 20,
        sortBy: "occurredAt",
        sortDir: "desc",
      }),
    );
  });

  it("rejects a legacy collection before pagination consumers read it", async () => {
    const event = { eventId: "event-1" };
    fetchPrivateJsonMock.mockResolvedValueOnce({
      ok: true,
      data: [event],
    } as any);

    await expect(
      fetchEventsRecords("site-1", window, undefined, { limit: 20 }),
    ).rejects.toThrow("pagination_contract_violation");
  });

  it("falls back on error", async () => {
    fetchPrivateJsonMock.mockRejectedValueOnce(new Error("fail"));

    const result = await fetchEventsRecords("site-1", window);
    expect(result).toEqual(emptyEventsRecords(80));
  });
});
describe("fetchEventsSummary", () => {
  it("falls back on error", async () => {
    fetchPrivateJsonMock.mockRejectedValueOnce(new Error("fail"));

    const result = await fetchEventsSummary("site-1", window);
    expect(result).toEqual(emptyEventsSummary());
  });
});
describe("fetchPerformance", () => {
  it("falls back on error", async () => {
    fetchPrivateJsonMock.mockRejectedValueOnce(new Error("fail"));

    const result = await fetchPerformance("site-1", window);
    expect(result).toEqual(emptyPerformance(window.interval));
  });
});

describe("strict list refresh", () => {
  it.each([fetchVisitors, fetchSessions])(
    "propagates failed reads instead of returning an empty successful list",
    async (fetchList) => {
      fetchPrivateJsonMock.mockRejectedValueOnce(new Error("offline"));
      await expect(
        fetchList("site-1", window, undefined, { strict: true }),
      ).rejects.toThrow("offline");
      fetchPrivateJsonMock.mockResolvedValueOnce({ ok: false } as any);
      await expect(
        fetchList("site-1", window, undefined, { strict: true }),
      ).rejects.toThrow("List refresh failed");
      fetchPrivateJsonMock.mockResolvedValueOnce({ ok: true } as any);
      await expect(
        fetchList("site-1", window, undefined, { strict: true }),
      ).rejects.toThrow("List refresh failed");
    },
  );
});
