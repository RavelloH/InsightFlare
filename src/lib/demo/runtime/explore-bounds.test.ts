import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DEMO_SITE_PROFILES } from "@/lib/demo/data/site-profiles";
import { createDemoSiteEventFacts } from "@/lib/demo/realtime/events-facts";
import { demoEventRecordPayload } from "@/lib/demo/realtime/events-payload";
import { buildDemoFactDataset } from "@/lib/demo/realtime/fact-builder";

import { executeDemoExplore } from "./explore";

const site = "demo-site-002";
const now = Date.parse("2026-12-16T12:00:00Z");
const timeRange = {
  kind: "absolute",
  from: "2026-12-14T00:00:00Z",
  to: "2026-12-16T00:00:00Z",
  timeZone: "UTC",
};
const from = Date.parse(timeRange.from);
const to = Date.parse(timeRange.to);
const comparison = {
  referenceTimeRange: {
    from: "2026-12-12T00:00:00Z",
    to: "2026-12-14T00:00:00Z",
    timeZone: "UTC",
  },
};
const visits = {
  source: "visit",
  timeRange,
  measures: [{ id: "views", operation: "metric", metric: "views" }],
};
const events = {
  source: "event",
  timeRange,
  measures: [{ id: "n", operation: "count", entity: "event" }],
};
const duration = { kind: "visit", field: "durationMs" };
const amount = { kind: "property", path: "/amountMinor", valueType: "number" };
const payloadValue = (path: string, valueType: string) => ({
  kind: "property",
  path,
  valueType,
});

function fixture() {
  return buildDemoFactDataset(site, from, to).visits.filter(
    (v) => v.startedAt >= from && v.startedAt < to,
  );
}
function execute(query: unknown) {
  const result = executeDemoExplore(site, query, now);
  if (!result.payload.ok) throw new Error(JSON.stringify(result.payload.error));
  expect(result.payload.meta.source).toBe("mock");
  return result.payload.data;
}
function error(query: unknown) {
  const result = executeDemoExplore(site, query, now);
  expect(result.payload.ok).toBe(false);
  return result;
}

describe("Demo Explore bounded query semantics", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now);
  });
  afterEach(() => {
    vi.useRealTimers();
  });
  it("groups whole Sessions by what was first or last seen", () => {
    type Visits = ReturnType<typeof fixture>;
    const sessions = new Map<string, Visits>();
    for (const visit of fixture().sort((a, b) => a.startedAt - b.startedAt))
      sessions.set(visit.sessionId, [
        ...(sessions.get(visit.sessionId) ?? []),
        visit,
      ]);
    const metric = (id: string) => ({ id, operation: "metric", metric: id });
    const fields: [string, (own: Visits) => unknown][] = [
      ["site", () => site],
      ["exitPage", (own) => own.at(-1)!.pathname],
      ["os", (own) => own[0]!.osVersion],
      ["browser", (own) => own[0]!.browser],
    ];
    for (const [field, read] of fields) {
      const expected = new Map<unknown, [number, number]>();
      for (const own of sessions.values()) {
        const [n, views] = expected.get(read(own)) ?? [0, 0];
        expected.set(read(own), [n + 1, views + own.length]);
      }
      const { rows } = execute({
        source: "session",
        grain: "session",
        timeRange,
        measures: [metric("sessions"), metric("viewsPerSession")],
        dimensions: [{ id: "by", field: { kind: "session", field } }],
        page: { limit: 100 },
      });
      expect(rows.length, field).toBe(expected.size);
      for (const row of rows) {
        const cell = row.dimensions.by!;
        const [n, views] = expected.get(
          cell.kind === "value" ? cell.value : null,
        )!;
        expect(row.measures.sessions, field).toBe(n);
        expect(Number(row.measures.viewsPerSession), field).toBeCloseTo(
          views / n,
          10,
        );
      }
    }
  });
  it("refuses a brush or a cursor made for another query", () => {
    expect(
      executeDemoExplore(site, visits, now, { source: "event" } as never),
    ).toMatchObject({
      status: 400,
      payload: { error: { issues: [{ code: "invalid_fact_brush" }] } },
    });
    const paged = {
      ...visits,
      dimensions: [{ id: "page", field: { kind: "visit", field: "pathname" } }],
      page: { limit: 1 },
    };
    const { nextCursor } = execute(paged).pagination;
    expect(nextCursor).toBeTruthy();
    expect(
      error({ ...paged, page: { limit: 2, cursor: nextCursor } }),
    ).toMatchObject({
      status: 400,
      payload: { error: { kind: "invalid-cursor" } },
    });
  });
  it("calculates numeric summaries and distinct OS values directly from eligible visits", () => {
    const data = fixture();
    const durations = data
      .map((visit) => visit.durationMs)
      .filter((value) => Number.isFinite(value) && value >= 0);
    expect(durations.length).toBeGreaterThan(0);
    const sum = durations.reduce((result, value) => result + value, 0);
    const result = execute({
      ...visits,
      measures: [
        {
          id: "n",
          operation: "count_distinct",
          field: { kind: "visit", field: "os" },
        },
        ...["sum", "avg", "min", "max"].map((operation) => ({
          id: operation,
          operation,
          field: duration,
        })),
      ],
    });
    expect(result.rows[0]?.measures).toEqual({
      n: new Set(
        data.map((visit) => visit.osVersion).filter((v) => v !== undefined),
      ).size,
      sum,
      avg: sum / durations.length,
      min: Math.min(...durations),
      max: Math.max(...durations),
    });
  });

  it("buckets visits at the UTC day boundary and reconciles the reference range", () => {
    const result = execute({
      ...visits,
      dimensions: [{ id: "day", field: { kind: "visit", field: "visitedAt" } }],
      interval: "day",
      comparison,
      sort: { id: "day", direction: "asc" },
    });
    expect(result.rows.map((row) => row.dimensions.day)).toEqual([
      { kind: "value", value: from },
      { kind: "value", value: from + 86400000 },
    ]);
    expect(
      result.rows.reduce((total, row) => total + Number(row.measures.views), 0),
    ).toBe(fixture().length);
    expect(result.comparison?.referenceTime.range.endExclusiveMs).toBe(from);
    expect(result.comparison?.rows).toHaveLength(2);
  });

  it("keeps Event entities distinct and computes exact minor units within each currency", () => {
    const facts = createDemoSiteEventFacts(site, fixture(), from, to).filter(
      (event) =>
        event.system &&
        event.eventName === "@purchase" &&
        event.occurredAt >= from &&
        event.occurredAt < to,
    );
    expect(facts.length).toBeGreaterThan(0);
    const query = {
      ...events,
      eventTargets: ["system:@purchase"],
      dimensions: [
        { id: "currency", field: payloadValue("/currency", "string") },
      ],
    };
    const summary = execute({
      ...query,
      measures: [
        { id: "visits", operation: "count", entity: "visit" },
        { id: "sessions", operation: "count", entity: "session" },
        { id: "visitors", operation: "count", entity: "visitor" },
        { id: "distinct", operation: "count_distinct", field: amount },
        { id: "sum", operation: "sum", field: amount },
      ],
    });
    const extrema = execute({
      ...query,
      measures: [
        { id: "minimum", operation: "min", field: amount },
        { id: "maximum", operation: "max", field: amount },
        {
          id: "missing",
          operation: "sum",
          field: payloadValue("/no_such_field", "number"),
        },
      ],
    });
    const groups = new Map<string, typeof facts>();
    for (const event of facts) {
      const currency = String(event.properties?.currency);
      groups.set(currency, [...(groups.get(currency) ?? []), event]);
    }
    expect(summary.rows).toHaveLength(groups.size);
    expect(summary.columns.find((column) => column.id === "sum")?.unit).toBe(
      "minor-unit",
    );
    for (const [currency, group] of groups) {
      const values = group.map((event) =>
        Number(event.properties?.amountMinor),
      );
      expect(values.every(Number.isSafeInteger)).toBe(true);
      const match = (row: (typeof summary.rows)[number]) =>
        row.dimensions.currency?.kind === "value" &&
        row.dimensions.currency.value === currency;
      expect(summary.rows.find(match)?.measures).toEqual({
        visits: new Set(group.map((event) => event.visit.visitId)).size,
        sessions: new Set(group.map((event) => event.visit.sessionId)).size,
        visitors: new Set(group.map((event) => event.visit.visitorId)).size,
        distinct: new Set(values).size,
        sum: values
          .reduce((total, value) => total + BigInt(value), 0n)
          .toString(),
      });
      expect(extrema.rows.find(match)?.measures).toEqual({
        minimum: String(Math.min(...values)),
        maximum: String(Math.max(...values)),
        missing: null,
      });
    }
    expect(
      error({
        ...query,
        dimensions: [],
        measures: [{ id: "sum", operation: "sum", field: amount }],
      }).status,
    ).toBe(400);
  });

  it("uses a sampled payload average for an ordinary event while resolving pointer arrays", () => {
    const facts = createDemoSiteEventFacts(site, fixture(), from, to).filter(
      (event) =>
        !event.system &&
        event.eventName === "purchase" &&
        event.occurredAt >= from &&
        event.occurredAt < to,
    );
    const values = facts.map((event) =>
      Number((demoEventRecordPayload(event) as Record<string, unknown>).value),
    );
    expect(values.length).toBeGreaterThan(0);
    expect(values.every(Number.isFinite)).toBe(true);
    const result = execute({
      ...events,
      eventTargets: ["custom:purchase"],
      dimensions: [
        { id: "nullValue", field: payloadValue("/items/1", "string") },
        {
          id: "firstQuantity",
          field: payloadValue("/items/0/quantity", "number"),
        },
      ],
      measures: [
        {
          id: "average",
          operation: "avg",
          field: payloadValue("/value", "number"),
        },
        {
          id: "sum",
          operation: "sum",
          field: payloadValue("/value", "number"),
        },
      ],
    });
    const sum = values.reduce((total, value) => total + value, 0);
    expect(result.rows).toHaveLength(1);
    expect(result.rows[0]).toMatchObject({
      dimensions: {
        nullValue: { kind: "null" },
        firstQuantity: { kind: "value", value: 1 },
      },
      measures: { average: String(sum / values.length), sum: String(sum) },
    });
  });

  it("preserves missing event properties while partitioning by source and day", () => {
    const result = execute({
      ...events,
      dimensions: [
        { id: "origin", field: { kind: "event", field: "source" } },
        { id: "day", field: { kind: "event", field: "occurredAt" } },
        { id: "missing", field: payloadValue("/no_such_field", "string") },
      ],
      interval: "day",
      comparison,
    });
    expect(result.rows.length).toBeGreaterThan(1);
    expect(
      result.rows.every((row) => row.dimensions.missing?.kind === "missing"),
    ).toBe(true);
    expect(result.rows.map((row) => row.dimensions.origin)).toContainEqual({
      kind: "value",
      value: "server",
    });
    expect(result.rows.map((row) => row.dimensions.origin)).toContainEqual({
      kind: "value",
      value: "browser",
    });
    expect(result.comparison?.referenceTime.range.endExclusiveMs).toBe(from);
    expect(result.comparison?.rows.length).toBeGreaterThan(0);
  });

  it.each([visits, events])(
    "rejects invalid inputs, unsupported filters and oversized ranges for $source",
    (query) => {
      expect(
        error({ ...query, timeRange: { ...timeRange, from: timeRange.to } }),
      ).toMatchObject({
        status: 400,
        payload: { error: { issues: [{ path: "timeRange" }] } },
      });
      expect(
        error({ ...query, filter: { type: "dsl", expression: "INVALID (" } }),
      ).toMatchObject({
        status: 400,
        payload: { error: { issues: [{ code: "invalid_filter" }] } },
      });
      expect(
        error({
          ...query,
          filter: {
            type: "dsl",
            expression:
              'sum(EVENT { $.name eq "purchase" } -> payload("/amount")) gt 20',
          },
        }),
      ).toMatchObject({
        status: 400,
        payload: {
          error: { issues: [{ code: "demo_advanced_filter_unavailable" }] },
        },
      });
      expect(
        error({
          ...query,
          filter: { type: "saved", id: "00000000-0000-4000-8000-000000000001" },
        }),
      ).toMatchObject({
        status: 400,
        payload: { error: { issues: [{ path: "filter" }] } },
      });
      expect(
        error({
          ...query,
          timeRange: { ...timeRange, from: "2026-08-01T00:00:00Z" },
        }),
      ).toMatchObject({
        status: 422,
        payload: { error: { kind: "query-cost-exceeded" } },
      });
    },
  );

  it("reads a whole team's visits in a page, and keeps the D1 limit in a Worker", () => {
    const teamId = DEMO_SITE_PROFILES[0]!.teamId;
    const team = DEMO_SITE_PROFILES.filter(
      (profile) => profile.teamId === teamId,
    ).map(({ id }) => id);
    try {
      vi.stubGlobal("location", undefined);
      expect(executeDemoExplore(team, visits, now)).toMatchObject({
        status: 422,
        payload: { error: { kind: "query-cost-exceeded", cost: 20_000 } },
      });
      vi.stubGlobal("location", { href: "https://demo.test/" });
      expect(executeDemoExplore(team, visits, now)).toMatchObject({
        status: 200,
        payload: { ok: true },
      });
    } finally {
      vi.unstubAllGlobals();
    }
  }, 60_000);

  it("applies inline filters to both Explore sources on the existing Demo dataset", () => {
    const facts = fixture();
    const event = createDemoSiteEventFacts(site, facts, from, to).find(
      (fact) => fact.occurredAt >= from && fact.occurredAt < to,
    );
    expect(event).toBeDefined();
    const path = event!.visit.pathname;
    const filter = {
      type: "inline",
      expression: {
        kind: "condition",
        target: { kind: "field", field: "page.path" },
        operator: "eq",
        value: path,
      },
    };
    expect(execute({ ...visits, filter }).rows[0]?.measures.views).toBe(
      facts.filter((fact) => fact.pathname === path).length,
    );
    expect(
      execute({
        ...events,
        filter,
        dimensions: [
          { id: "path", field: { kind: "visit", field: "pathname" } },
        ],
      }).rows,
    ).toEqual([
      expect.objectContaining({
        dimensions: { path: { kind: "value", value: path } },
        measures: { n: expect.any(Number) },
      }),
    ]);
  });

  it("rejects a minute granularity that exceeds the bucket limit for either source", () => {
    for (const [query, field] of [
      [visits, { kind: "visit", field: "visitedAt" }],
      [events, { kind: "event", field: "occurredAt" }],
    ] as const) {
      expect(
        error({
          ...query,
          interval: "minute",
          dimensions: [{ id: "bucket", field }],
        }),
      ).toMatchObject({
        status: 422,
        payload: { error: { kind: "query-cost-exceeded" } },
      });
    }
  });
  it("rejects unavailable Visit fields and unbounded comparisons without silently truncating", () => {
    expect(
      error({
        ...visits,
        dimensions: [
          { id: "term", field: { kind: "visit", field: "utmTerm" } },
        ],
      }),
    ).toMatchObject({
      status: 400,
      payload: { error: { issues: [{ code: "demo_utm_field_unavailable" }] } },
    });
    for (const query of [
      {
        ...visits,
        dimensions: [
          { id: "path", field: { kind: "visit", field: "pathname" } },
        ],
      },
      {
        ...events,
        dimensions: [{ id: "key", field: { kind: "event", field: "key" } }],
      },
    ]) {
      expect(error({ ...query, comparison, page: { limit: 1 } })).toMatchObject(
        {
          status: 422,
          payload: { error: { kind: "query-cost-exceeded" } },
        },
      );
    }
  });
});
