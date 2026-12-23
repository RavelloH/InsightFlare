// @vitest-environment node
import { describe, expect, it } from "vitest";

import {
  createDatasetKey,
  datasetValue,
  MISSING_DATASET_VALUE,
  NULL_DATASET_VALUE,
} from "@/lib/analytics/dataset";
import { SiteExploreQueryDtoSchema } from "@/lib/api-v1/contract/dto/explore";
import {
  adaptExploreDatasets,
  assertCanvasExploreGrain,
} from "@/lib/custom-dashboards/query/canvas-explore-dataset";
import {
  canonicalCanvasQueryKey,
  createCanvasRequestScheduler,
} from "@/lib/custom-dashboards/query/canvas-query-scheduler";
import { restrictCanvasProjectQueries } from "@/lib/custom-dashboards/server/canvas-host";
import { buildDemoCanvasEvents } from "@/lib/demo/realtime/canvas-events";
import { buildDemoFactDataset } from "@/lib/demo/realtime/fact-builder";
import { executeDemoExplore } from "@/lib/demo/runtime/explore";
import { EMPTY_FILTER_DOCUMENT } from "@/lib/edge/analytics/contract";

const now = Date.parse("2026-12-16T16:00:00Z");
const from = now - 48 * 3600000;
const site = "demo-site-002";
const target = "custom:analytics-model-run";
const timeRange = {
  kind: "absolute",
  from: new Date(from).toISOString(),
  to: new Date(now).toISOString(),
  timeZone: "UTC",
};
const base = { source: "event", eventTargets: [target], timeRange };
const count = { id: "events", operation: "count", entity: "event" };
const field = (path: string) => ({
  kind: "property",
  path,
  valueType: "number",
});
const hist2d = {
  id: "joint",
  operation: "histogram_2d",
  field: field("/durationMs"),
  y: field("/tokens"),
  edges: [0, 950, 5000],
  yEdges: [0, 900, 5000],
};

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

describe("P3 Canvas execution adapters", () => {
  it("uses collision-proof keys for typed group dimensions and trusted query parameters", () => {
    const vectors = [
      [NULL_DATASET_VALUE],
      [MISSING_DATASET_VALUE],
      [datasetValue(1)],
      [datasetValue("1")],
      [datasetValue("null")],
      [datasetValue(0)],
      [datasetValue(-0)],
      [datasetValue("a|b"), datasetValue("c")],
      [datasetValue("a"), datasetValue("b|c")],
    ];
    expect(new Set(vectors.map(createDatasetKey)).size).toBe(vectors.length);
    expect(canonicalCanvasQueryKey({ a: 1, b: "1" })).toBe(
      canonicalCanvasQueryKey({ b: "1", a: 1 }),
    );
    expect(canonicalCanvasQueryKey(1)).not.toBe(canonicalCanvasQueryKey("1"));
  });

  it("deduplicates only in the same authorized scope and retains a subscribed read when another subscriber cancels", async () => {
    const scheduler = createCanvasRequestScheduler();
    const gate = deferred();
    const cancelled = new AbortController();
    let started = 0;
    const signals: AbortSignal[] = [];
    const runner = async (signal: AbortSignal) => {
      started++;
      signals.push(signal);
      await gate.promise;
      return started;
    };
    const a = scheduler.request(
      ["viewer-a"],
      ["aggregate"],
      runner,
      cancelled.signal,
    );
    const b = scheduler.request(["viewer-a"], ["aggregate"], runner);
    const c = scheduler.request(["viewer-b"], ["aggregate"], runner);
    await Promise.resolve();
    expect(started).toBe(2);
    cancelled.abort();
    await expect(a).rejects.toMatchObject({ name: "AbortError" });
    expect(signals.every((signal) => !signal.aborted)).toBe(true);
    gate.resolve();
    await expect(b).resolves.toBe(2);
    await expect(c).resolves.toBe(2);
  });

  it("enforces four provider reads and removes a cancelled queued read", async () => {
    const scheduler = createCanvasRequestScheduler();
    const gate = deferred();
    const stop = new AbortController();
    let started = 0;
    const hits = Array.from({ length: 6 }, (_, id) =>
      scheduler.request(
        ["actor"],
        ["fixed", id],
        async () => {
          started++;
          await gate.promise;
          return id;
        },
        id === 4 ? stop.signal : undefined,
      ),
    );
    await Promise.resolve();
    expect(started).toBe(4);
    stop.abort();
    await expect(hits[4]).rejects.toMatchObject({ name: "AbortError" });
    gate.resolve();
    await Promise.all(hits.filter((_, id) => id !== 4));
    expect(started).toBe(5);
  });

  it("retains a settled result for late sibling projections only in the same authorized request", async () => {
    let facts = 0;
    const trustedScope = ["viewer", "team", "site", "policy:1"];
    const operation = [
      "visit",
      { bounds: [0, 1000], filter: "current", precision: "exact" },
    ];
    const provider = async () => ++facts;
    const scheduler = createCanvasRequestScheduler({ retainSettled: true });
    await expect(
      scheduler.request(trustedScope, operation, provider),
    ).resolves.toBe(1);
    await expect(
      scheduler.request(
        trustedScope,
        ["visit", { filter: "current", precision: "exact", bounds: [0, 1000] }],
        provider,
      ),
    ).resolves.toBe(1);
    await expect(
      scheduler.request(
        ["viewer", "team", "site", "policy:2"],
        operation,
        provider,
      ),
    ).resolves.toBe(2);
    await expect(
      scheduler.request(
        trustedScope,
        ["visit", { bounds: [0, 1000], filter: "other", precision: "exact" }],
        provider,
      ),
    ).resolves.toBe(3);
    await expect(
      scheduler.request(
        trustedScope,
        ["visit", { bounds: [0, 500], filter: "current", precision: "exact" }],
        provider,
      ),
    ).resolves.toBe(4);
    await expect(
      scheduler.request(
        trustedScope,
        [
          "visit",
          { bounds: [0, 1000], filter: "current", precision: "sample" },
        ],
        provider,
      ),
    ).resolves.toBe(5);
    await expect(
      scheduler.request(
        trustedScope,
        [
          "visit",
          {
            bounds: [0, 1000],
            filter: "current",
            precision: "exact",
            reference: [-1000, 0],
          },
        ],
        provider,
      ),
    ).resolves.toBe(6);
    await expect(
      createCanvasRequestScheduler({ retainSettled: true }).request(
        trustedScope,
        operation,
        provider,
      ),
    ).resolves.toBe(7);
  });

  it("uses only existing host authorization, and distinguishes tagged event namespace and tenant", async () => {
    const input = SiteExploreQueryDtoSchema.parse({
      ...base,
      measures: [count],
    });
    const authorize = restrictCanvasProjectQueries(
      { siteId: site, eventKeys: [target], revision: "acl-1" },
      async () => ["viewer"],
    );
    const intent = {
      kind: "explore" as const,
      input,
      siteId: site,
      filters: EMPTY_FILTER_DOCUMENT,
    };
    expect(await authorize(intent)).toContain("viewer");
    expect(await authorize({ ...intent, siteId: "demo-site-001" })).toBeNull();
    expect(
      await authorize({
        ...intent,
        input: SiteExploreQueryDtoSchema.parse({
          ...base,
          eventTargets: ["custom:purchase"],
          measures: [count],
        }),
      }),
    ).toBeNull();
    expect(
      await authorize({
        ...intent,
        input: SiteExploreQueryDtoSchema.parse({
          ...base,
          eventTargets: undefined,
          measures: [count],
        }),
      }),
    ).toBeNull();
  });

  it("shares a settled failure only with siblings in its batch and never retains an abandoned result", async () => {
    const scheduler = createCanvasRequestScheduler({ retainSettled: true });
    const scope = ["viewer"];
    let runs = 0;
    const outage = new Error("local provider unavailable");
    const bad = async () => {
      runs++;
      throw outage;
    };
    await expect(scheduler.request(scope, ["same"], bad)).rejects.toBe(outage);
    await expect(scheduler.request(scope, ["same"], bad)).rejects.toBe(outage);
    expect(runs).toBe(1);

    const original = new AbortController();
    const gate = deferred();
    const started = deferred();
    const abandoned = scheduler.request(
      scope,
      ["abandon"],
      async () => {
        started.resolve();
        await gate.promise;
        return "old";
      },
      original.signal,
    );
    await started.promise;
    original.abort();
    await expect(abandoned).rejects.toHaveProperty("name", "AbortError");
    gate.resolve();
    await expect(
      scheduler.request(scope, ["abandon"], async () => "new"),
    ).resolves.toBe("new");
  });

  it("projects genuine paired Demo observations and keeps independent Event facts out of Visit counts", () => {
    const visits = buildDemoFactDataset(site, from, now).visits;
    const facts = buildDemoCanvasEvents(site, visits, from, now);
    expect(
      facts.filter(
        (fact) => fact.source === "server" && fact.visit === undefined,
      ),
    ).toHaveLength(48);
    expect(facts.some((fact) => fact.source === "browser" && fact.visit)).toBe(
      true,
    );
    const counted = executeDemoExplore(
      site,
      {
        ...base,
        measures: [
          count,
          { id: "linked", operation: "count", entity: "visit" },
        ],
      },
      now,
    );
    expect(counted.payload).toMatchObject({
      ok: true,
      meta: { source: "mock" },
      data: {
        rows: [
          {
            measures: {
              events: facts.length,
              linked: new Set(
                facts.flatMap((fact) =>
                  fact.visit ? [fact.visit.visitId] : [],
                ),
              ).size,
            },
          },
        ],
      },
    });
    const input = SiteExploreQueryDtoSchema.parse({
      ...base,
      measures: [],
      statistics: [hist2d],
    });
    const result = executeDemoExplore(site, input, now).payload;
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.error.kind);
    const stats = result.data.rows[0]?.statistics?.joint;
    expect(stats).toMatchObject({
      operation: "histogram_2d",
      pairedValid: facts.length,
    });
    if (stats?.operation !== "histogram_2d")
      throw new Error("No joint distribution");
    const expected = [0, 0, 0, 0];
    for (const fact of facts) {
      const x = Number(fact.properties.durationMs);
      const y = Number(fact.properties.tokens);
      if (x > 5000 || y > 5000) continue;
      const index = (y >= 900 ? 2 : 0) + (x >= 950 ? 1 : 0);
      expected[index]!++;
    }
    expect(stats.bins.map((bin) => bin.count)).toEqual(expected);
    const { current } = adaptExploreDatasets(
      "paired",
      input,
      result.data,
      result.meta,
    );
    expect(current.metadata.provenance).toBe("mock");
    expect(current.totals).toBeUndefined();
    expect(current.rows.map(({ values }) => values.joint_frequency)).toEqual(
      expected.map(datasetValue),
    );
  });

  it("distinguishes visitor accuracy from exact Event/Visit counts and recognizes canonical country", () => {
    const exactEvent = SiteExploreQueryDtoSchema.parse({
      ...base,
      measures: [count],
      dimensions: [
        {
          id: "model",
          field: { kind: "property", path: "/model", valueType: "string" },
        },
      ],
    });
    const eventVisitors = SiteExploreQueryDtoSchema.parse({
      ...exactEvent,
      measures: [{ id: "visitors", operation: "count", entity: "visitor" }],
    });
    const exactVisit = SiteExploreQueryDtoSchema.parse({
      source: "visit",
      timeRange,
      measures: [{ id: "views", operation: "metric", metric: "views" }],
      dimensions: [
        { id: "places", field: { kind: "visit", field: "country" } },
      ],
    });
    const visitVisitors = SiteExploreQueryDtoSchema.parse({
      ...exactVisit,
      measures: [{ id: "visitors", operation: "metric", metric: "visitors" }],
    });
    const adapt = (input: typeof exactVisit, id: string) => {
      const result = executeDemoExplore(site, input, now).payload;
      if (!result.ok) throw new Error(result.error.kind);
      expect(result.meta.approximateVisitors).toBe(true);
      return adaptExploreDatasets(id, input, result.data, result.meta).current;
    };
    const composition = adapt(exactEvent, "composition");
    expect(composition.metadata).toMatchObject({
      precision: "exact",
      completeness: "complete",
      totalBasis: "computed",
      additivePartitionFields: ["events"],
    });
    expect(composition.totals?.events?.kind).toBe("value");
    expect(adapt(eventVisitors, "event-visitors").metadata.precision).toBe(
      "approximate",
    );
    const geo = adapt(exactVisit, "geo");
    expect(geo.metadata.precision).toBe("exact");
    expect(geo.columns.find((column) => column.id === "places")).toMatchObject({
      semanticType: "country",
      dimensionIdentity: '["visit","country"]',
    });
    expect(adapt(visitVisitors, "visit-visitors").metadata.precision).toBe(
      "approximate",
    );
  });

  it("requires separate Canvas query grains rather than repeating group scalar values across bins", () => {
    const input = SiteExploreQueryDtoSchema.parse({
      ...base,
      measures: [count],
      statistics: [hist2d],
    });
    expect(() => assertCanvasExploreGrain(input)).toThrow(
      "mixed-statistic-grain",
    );
    const result = executeDemoExplore(site, input, now).payload;
    expect(result).toMatchObject({
      ok: true,
      data: {
        rows: [
          {
            measures: { events: expect.any(Number) },
            statistics: { joint: { operation: "histogram_2d" } },
          },
        ],
      },
    });
  });
  it("shared cross-filter admits the real linked model visits without including server-only facts", () => {
    const visits = buildDemoFactDataset(site, from, now).visits;
    const linked = buildDemoCanvasEvents(site, visits, from, now).flatMap(
      (fact) => (fact.visit ? [fact.visit.visitId] : []),
    );
    const result = executeDemoExplore(
      site,
      {
        source: "visit",
        timeRange,
        filter: {
          type: "dsl",
          expression: 'event.key eq "custom:analytics-model-run"',
        },
        measures: [{ id: "views", operation: "metric", metric: "views" }],
      },
      now,
    ).payload;
    expect(linked.length).toBeGreaterThan(0);
    expect(result).toMatchObject({
      ok: true,
      data: { rows: [{ measures: { views: new Set(linked).size } }] },
    });
  });
});

describe("Canvas scheduler refusals", () => {
  it("refuses identities that are not plain values", () => {
    expect(canonicalCanvasQueryKey([undefined, null, -0, false])).toContain(
      '"-0"',
    );
    for (const value of [new Date(), Number.NaN, () => {}, 1n])
      expect(() => canonicalCanvasQueryKey(value)).toThrow(
        "invalid_canvas_query_identity",
      );
  });

  it("requires an authority and a live signal", async () => {
    const scheduler = createCanvasRequestScheduler();
    const execute = async () => 1;
    await expect(scheduler.request([], ["q"], execute)).rejects.toThrow(
      "invalid_canvas_query_authority",
    );
    const controller = new AbortController();
    controller.abort();
    await expect(
      scheduler.request(["a"], ["q"], execute, controller.signal),
    ).rejects.toMatchObject({ name: "AbortError" });
  });
});
