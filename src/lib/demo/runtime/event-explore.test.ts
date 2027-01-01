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
  it("reduces events per object like the database does", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now);
    const runs = buildDemoCanvasEvents(
      siteId,
      buildDemoFactDataset(siteId, from, now).visits,
      from,
      now,
    )
      .filter(({ eventName }) => eventName === "analytics-model-run")
      .sort(
        (a, b) =>
          a.occurredAt - b.occurredAt || (a.eventId < b.eventId ? -1 : 1),
      )
      .map(({ properties, visit }) => ({
        model: String(properties.model),
        took: Number(properties.durationMs),
        ok: Boolean(properties.successful),
        visitor: visit?.visitorId,
      }));
    const field = (path: string, valueType: string) => ({
      kind: "property",
      path,
      valueType,
    });
    const took = field("/durationMs", "number");
    const read = (
      perObject: {
        by: object;
        operation: string;
        field: object;
        having?: object;
      },
      dimensions: object[] = [],
    ) => {
      const { status, payload } = executeDemoEventExplore(
        siteId,
        {
          ...base,
          eventTargets: ["custom:analytics-model-run"],
          measures: [
            { id: "objects", operation: "count", entity: "event" },
            ...(perObject.field === took
              ? [{ id: "total", operation: "sum", field: took }]
              : []),
          ],
          dimensions,
          perObject,
        },
        now,
      );
      if (!payload.ok) throw new Error(status + JSON.stringify(payload));
      return payload.data.rows.map(({ dimensions, measures }) => ({
        ...Object.fromEntries(
          Object.entries(dimensions).map(([id, cell]) => [
            id,
            cell.kind === "value" ? cell.value : cell.kind,
          ]),
        ),
        objects: measures.objects,
        total: Number(measures.total),
      }));
    };
    const grouped = <T>(list: readonly T[], key: (item: T) => string) => {
      const groups = new Map<string, T[]>();
      for (const item of list)
        groups.set(key(item), [...(groups.get(key(item)) ?? []), item]);
      return [...groups.values()];
    };
    const sum = (list: readonly number[]) =>
      list.reduce((total, value) => total + value, 0);
    const models = grouped(runs, ({ model }) => model);
    expect(models.length).toBeGreaterThan(1);
    const by = field("/model", "string");
    const reducers = {
      last: (list: number[]) => list.at(-1)!,
      first: (list: number[]) => list[0]!,
      min: (list: number[]) => Math.min(...list),
      max: (list: number[]) => Math.max(...list),
      sum,
      count: (list: number[]) => list.length,
    };
    for (const [operation, reduce] of Object.entries(reducers))
      expect(read({ by, operation, field: took }), operation).toEqual([
        {
          objects: models.length,
          total: sum(models.map((list) => reduce(list.map((run) => run.took)))),
        },
      ]);

    // What a model said last can be a yes or no.
    const ended = (value: boolean) =>
      read({
        by,
        operation: "last",
        field: field("/successful", "boolean"),
        having: { operator: "eq", value },
      })[0]?.objects ?? 0;
    const last = models.map((list) => list.at(-1)!);
    for (const value of [true, false])
      expect(ended(value)).toBe(last.filter(({ ok }) => ok === value).length);

    // One that is kept whole stands in the group of its last event.
    const states = grouped(
      models.map((list) => list.at(-1)!),
      ({ ok }) => String(ok),
    );
    const byState = read({ by, operation: "last", field: took }, [
      { id: "ok", field: field("/successful", "boolean") },
    ]);
    expect(byState).toHaveLength(states.length);
    for (const list of states)
      expect(byState).toContainEqual({
        ok: list[0]!.ok,
        objects: list.length,
        total: sum(list.map((run) => run.took)),
      });

    // What an object is grouped by keeps its own value.
    const counts: Record<string, unknown>[] = read(
      { by, operation: "count", field: took },
      [{ id: "took", field: took }],
    );
    const durations = new Set(runs.map((run) => run.took));
    expect(counts).toHaveLength(Math.min(50, durations.size));
    expect(new Set(counts.map((row) => row.took)).size).toBe(counts.length);

    const visitors = grouped(
      runs.filter(({ visitor }) => visitor),
      ({ visitor }) => visitor!,
    ).map((list) => sum(list.map((run) => run.took)));
    const limit = [...visitors].sort((a, b) => a - b)[
      Math.floor(visitors.length / 2)
    ]!;
    const compared = {
      eq: (value: number) => value === limit,
      gt: (value: number) => value > limit,
      gte: (value: number) => value >= limit,
      lt: (value: number) => value < limit,
      lte: (value: number) => value <= limit,
    };
    for (const [operator, keeps] of Object.entries(compared))
      expect(
        read({
          by: { kind: "visitor" },
          operation: "sum",
          field: took,
          having: { operator, value: limit },
        }),
        operator,
      ).toMatchObject([{ objects: visitors.filter(keeps).length }]);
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
