// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";

import { buildDemoCanvasEvents } from "@/lib/demo/realtime/canvas-events";
import { createDemoSiteEventFacts } from "@/lib/demo/realtime/events-facts";
import { buildDemoFactDataset } from "@/lib/demo/realtime/fact-builder";
import { guardEventExploreExecution } from "@/lib/edge/analytics/application/event-explore-policy";

import { executeDemoEventExplore } from "./event-explore";

const now = Date.parse("2026-12-05T12:00:00Z");
const from = now - 7 * 86400000;
const siteId = "demo-site-002";
const timeRange = {
  kind: "absolute",
  from: new Date(from).toISOString(),
  to: new Date(now).toISOString(),
  timeZone: "UTC",
};
const base = {
  source: "event",
  timeRange,
  measures: [{ id: "n", operation: "count", entity: "event" }],
};
afterEach(() => {
  vi.useRealTimers();
});
describe("isolated demo Event Explore", () => {
  it("counts the existing deterministic fact source and explicitly labels mock provenance", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now);
    const dataset = buildDemoFactDataset(siteId, from, now);
    const facts = createDemoSiteEventFacts(
      siteId,
      dataset.visits,
      from,
      now,
    ).filter((e) => e.occurredAt >= from && e.occurredAt < now);
    const model = buildDemoCanvasEvents(siteId, dataset.visits, from, now);
    const result = executeDemoEventExplore(siteId, base, now);
    expect(facts.length).toBeGreaterThan(0);
    expect(result).toMatchObject({
      status: 200,
      payload: {
        ok: true,
        data: { rows: [{ measures: { n: facts.length + model.length } }] },
        meta: { source: "mock" },
      },
    });
  });
  it("refuses a malformed query before building any facts", () => {
    expect(
      executeDemoEventExplore(siteId, { ...base, measures: [] }, now),
    ).toMatchObject({
      status: 400,
      payload: {
        ok: false,
        error: { issues: [{ path: "body", code: "invalid_event_query" }] },
      },
    });
  });
  it("uses only event-linked visits and rejects incompatible typed properties", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now);
    const facts = createDemoSiteEventFacts(
      siteId,
      buildDemoFactDataset(siteId, from, now).visits,
      from,
      now,
    ).filter((e) => e.occurredAt >= from && e.occurredAt < now);
    const model = buildDemoCanvasEvents(
      siteId,
      buildDemoFactDataset(siteId, from, now).visits,
      from,
      now,
    );
    const visits = new Set([
      ...facts.map((e) => e.visit.visitId),
      ...model.flatMap((e) => (e.visit ? [e.visit.visitId] : [])),
    ]).size;
    expect(
      executeDemoEventExplore(
        siteId,
        {
          ...base,
          grain: "visit",
          measures: [{ id: "n", operation: "count", entity: "visit" }],
        },
        now,
      ),
    ).toMatchObject({
      status: 200,
      payload: { data: { rows: [{ measures: { n: visits } }] } },
    });
    expect(
      executeDemoEventExplore(
        siteId,
        {
          ...base,
          eventTargets: [{ system: true, name: "@purchase" }],
          dimensions: [
            {
              id: "currency",
              field: {
                kind: "property",
                path: "/currency",
                valueType: "number",
              },
            },
          ],
        },
        now,
      ),
    ).toMatchObject({
      status: 400,
      payload: { error: { kind: "invalid-input" } },
    });
  });
  it("keeps system and custom names separate, paginates and rejects cross-site cursors", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now);
    const input = {
      ...base,
      dimensions: [{ id: "key", field: { kind: "event", field: "key" } }],
      page: { limit: 1 },
    };
    const first = executeDemoEventExplore(siteId, input, now);
    expect(first.payload.ok).toBe(true);
    if (!first.payload.ok) throw Error("first page");
    expect(first.payload.data.pagination.hasMore).toBe(true);
    const next = {
      ...input,
      page: { limit: 1, cursor: first.payload.data.pagination.nextCursor },
    };
    const second = executeDemoEventExplore(siteId, next, now);
    expect(second.payload.ok).toBe(true);
    if (!second.payload.ok) throw Error("second page");
    expect(second.payload.data.rows[0]?.key).not.toBe(
      first.payload.data.rows[0]?.key,
    );
    expect(executeDemoEventExplore("demo-site-001", next, now)).toMatchObject({
      status: 400,
      payload: { error: { kind: "invalid-cursor" } },
    });
  });
  it("checks wall-clock deadline independently from report clock", () => {
    expect(() =>
      guardEventExploreExecution({ deadlineMs: 10, now: () => 10 }),
    ).toThrow("deadline-exceeded");
    const abort = new AbortController();
    abort.abort();
    expect(() =>
      guardEventExploreExecution({
        signal: abort.signal,
        deadlineMs: 10,
        now: () => 20,
      }),
    ).toThrow("request-cancelled");
  });
});

describe("demo Event Explore rejections", () => {
  const grouped = {
    ...base,
    dimensions: [{ id: "key", field: { kind: "event", field: "key" } }],
  };

  it.each([
    ["a malformed query", { source: "event" }],
    ["a saved filter", { ...base, filter: { type: "saved", filterId: "f1" } }],
    ["unparsable DSL", { ...base, filter: { type: "dsl", expression: "((" } }],
    [
      "a range that cannot be resolved",
      { ...base, timeRange: { ...timeRange, from: timeRange.to } },
    ],
  ])("refuses %s", (_label, query) => {
    expect(executeDemoEventExplore(siteId, query, now)).toMatchObject({
      status: 400,
      payload: { ok: false },
    });
  });

  it("continues a page and refuses a cursor naming no row", () => {
    const first = executeDemoEventExplore(
      siteId,
      { ...grouped, page: { limit: 1 } },
      now,
    );
    if (!first.payload.ok) throw new Error("Event fixture did not run");
    const cursor = first.payload.data.pagination.nextCursor;
    expect(cursor).toEqual(expect.any(String));
    const next = executeDemoEventExplore(
      siteId,
      { ...grouped, page: { limit: 1, cursor } },
      now,
    );
    if (!next.payload.ok) throw new Error("Event continuation did not run");
    expect(next.payload.data.rows[0]?.key).not.toBe(
      first.payload.data.rows[0]?.key,
    );
    expect(
      executeDemoEventExplore(
        siteId,
        { ...grouped, page: { limit: 1, cursor: "not-a-cursor" } },
        now,
      ).status,
    ).toBe(400);
  });

  it("counts only the brushed observations", () => {
    const count = (brush?: { fromMs: number; toMs: number }) => {
      const result = executeDemoEventExplore(
        siteId,
        base,
        now,
        brush && { source: "event", ...brush },
      );
      if (!result.payload.ok) throw new Error("Event fixture did not run");
      return result.payload.data.rows[0]?.measures.n as number;
    };
    expect(count({ fromMs: from, toMs: from + 86400000 })).toBeLessThan(
      count(),
    );
    const sessions = (brush: { fromMs: number; toMs: number }) => {
      const result = executeDemoEventExplore(
        siteId,
        {
          ...base,
          grain: "visit",
          measures: [{ id: "n", operation: "count", entity: "session" }],
        },
        now,
        { source: "event", ...brush },
      );
      if (!result.payload.ok) throw new Error("Event fixture did not run");
      return result.payload.data.rows[0]?.measures.n as number;
    };
    const oneDay = sessions({ fromMs: from, toMs: from + 86400000 });
    expect(oneDay).toBeGreaterThan(0);
    expect(oneDay).toBeLessThan(sessions({ fromMs: from, toMs: now }));
  });

  it("names the statistic a field cannot answer", () => {
    const result = executeDemoEventExplore(
      siteId,
      {
        ...base,
        measures: [],
        statistics: [
          {
            id: "median",
            operation: "median",
            field: { kind: "event", field: "name" },
          },
        ],
      },
      now,
    );
    expect(result).toMatchObject({ status: 400, payload: { ok: false } });
  });
});
