// @vitest-environment node
import { describe, expect, it, vi } from "vitest";

import { dashboardConfigSchema } from "@/lib/custom-dashboards/contract/config";
import { readDashboardCardData } from "@/lib/custom-dashboards/server/card-data";
import { dashboardReferences } from "@/lib/custom-dashboards/server/references";
const now = Date.parse("2026-12-16T11:00:00Z");
const metrics = {
  views: 12,
  visitors: 6,
  sessions: 0,
  bounces: 0,
  totalDurationMs: 0,
};
function fixture(definitionId = "traffic.views", shape = "scalar", count = 1) {
  return dashboardConfigSchema.parse({
    defaults: { range: { preset: "7d" }, filterDsl: 'geo.country eq "US"' },
    cards: [
      {
        id: "card",
        visualization: { type: shape === "scalar" ? "metric" : "time-series" },
        slots: {
          [shape === "scalar" ? "value" : "series"]: {
            type: { definitionId, shape },
            bindings: Array.from({ length: count }, (_, i) => ({
              id: "b" + i,
              source: { type: "site", siteId: "s" },
              context: { filterMode: "inherit" },
            })),
          },
        },
      },
    ],
    layout: {
      baseColumns: 6,
      items: [{ cardId: "card", size: shape === "scalar" ? "cube" : "fat" }],
    },
  });
}
describe("authorized dashboard card reads", () => {
  it("uses inherited and independent filters, preserving null for empty denominators", async () => {
    const config = fixture("traffic.bounce-rate");
    const execute = vi.fn(async (_input: unknown) => ({
      data: { current: metrics },
    }));
    const inherited = await readDashboardCardData(
      config,
      config.cards[0],
      execute,
      undefined,
      now,
    );
    expect(inherited).toMatchObject({
      status: "ok",
      bindings: [{ status: "ok", value: null }],
    });
    expect(execute.mock.calls[0][0]).toMatchObject({
      filter: {
        type: "dsl",
        expression: expect.stringContaining("geo.country"),
      },
    });
    config.cards[0].slots.value.bindings[0].context.filterMode = "independent";
    const independent = await readDashboardCardData(
      config,
      config.cards[0],
      execute,
      undefined,
      now,
    );
    expect(independent.status).toBe("ok");
    expect(execute.mock.calls[1][0]).not.toHaveProperty("filter");
  });
  it("deduplicates identical reads and reports unsupported bindings without execution", async () => {
    const config = fixture("traffic.views", "time-series", 8);
    const execute = vi.fn(async (_input: unknown) => ({
      data: { points: [{ ...metrics, timestampMs: now - 86400000 }] },
    }));
    const result = await readDashboardCardData(
      config,
      config.cards[0],
      execute,
      undefined,
      now,
    );
    expect(result).toMatchObject({ status: "ok", queriesExecuted: 1 });
    expect(result.bindings).toHaveLength(8);
    expect(execute).toHaveBeenCalledTimes(1);
    config.defaults.comparison.mode = "previous";
    const compared = await readDashboardCardData(
      config,
      config.cards[0],
      execute,
      undefined,
      now,
    );
    expect(compared).toMatchObject({
      status: "ok",
      queriesExecuted: 2,
      comparison: "previous",
      bindings: expect.arrayContaining([
        expect.objectContaining({
          referenceStatus: "ok",
          referencePoints: expect.any(Array),
        }),
      ]),
    });
    expect(execute).toHaveBeenCalledTimes(3);
  });
  it("calculates real authorized operands and preserves null and query deduplication", async () => {
    const config = fixture("calculated");
    config.cards[0].slots.value.type!.semanticParams = {
      operands: {
        A: { definitionId: "traffic.views" },
        B: { definitionId: "traffic.visitors" },
      },
      formula: "A / B",
      format: { kind: "number" },
    };
    const execute = vi.fn(async (_input: unknown) => ({
      data: { current: metrics },
    }));
    const result = await readDashboardCardData(
      config,
      config.cards[0],
      execute,
      undefined,
      now,
    );
    expect(result).toMatchObject({
      status: "ok",
      queriesExecuted: 1,
      bindings: [
        {
          value: 2,
          status: "ok",
          operands: { A: { status: "ok" }, B: { status: "ok" } },
        },
      ],
    });
    expect(execute).toHaveBeenCalledTimes(1);
    const empty = await readDashboardCardData(
      config,
      config.cards[0],
      async () => ({ data: { current: { ...metrics, visitors: 0 } } }),
      undefined,
      now,
    );
    expect(empty).toMatchObject({ status: "ok", bindings: [{ value: null }] });
  });
  it("aligns formula buckets by timestamp without inventing missing operand values", async () => {
    const config = fixture("calculated", "time-series");
    config.cards[0].slots.series.type!.semanticParams = {
      operands: {
        A: {
          definitionId: "traffic.views",
          filterDsl: 'page.path eq "/pricing"',
        },
        B: { definitionId: "traffic.visitors" },
      },
      formula: "A / B",
    };
    const execute = vi.fn(async (input: unknown) => ({
      data: {
        points: JSON.stringify(input).includes("/pricing")
          ? [{ ...metrics, timestampMs: now - 86400000 }]
          : [
              { ...metrics, timestampMs: now - 86400000 },
              { ...metrics, timestampMs: now },
            ],
      },
    }));
    const result = await readDashboardCardData(
      config,
      config.cards[0],
      execute,
      undefined,
      now,
    );
    expect(execute.mock.calls[0][0]).toMatchObject({
      filter: { expression: expect.stringContaining("/pricing") },
    });
    expect(execute.mock.calls[0][0]).toMatchObject({
      filter: { expression: expect.stringContaining("geo.country") },
    });
    expect(JSON.stringify(execute.mock.calls[1][0])).not.toContain("/pricing");
    expect(result).toMatchObject({
      status: "ok",
      queriesExecuted: 2,
      bindings: [
        {
          points: [
            { timestampMs: now - 86400000, value: 2 },
            { timestampMs: now, value: null },
          ],
        },
      ],
    });
  });
  it("reports failed references as partial and bounds queries across formula and comparison", async () => {
    const config = fixture("traffic.views");
    config.defaults.comparison.mode = "previous";
    const execute = vi
      .fn()
      .mockResolvedValueOnce({ data: { current: metrics } })
      .mockRejectedValueOnce(Error("PRIVATE SQL"));
    const result = await readDashboardCardData(
      config,
      config.cards[0],
      execute,
      undefined,
      now,
    );
    expect(result).toMatchObject({
      status: "partial",
      bindings: [{ status: "partial", value: 12, referenceStatus: "error" }],
      queriesExecuted: 2,
    });
    expect(JSON.stringify(result)).not.toContain("PRIVATE");
    const calculated = fixture("calculated");
    calculated.defaults.comparison.mode = "previous";
    calculated.cards[0].slots.value.type!.semanticParams = {
      operands: Object.fromEntries(
        ["A", "B", "C", "D", "E", "F"].map((key, i) => [
          key,
          {
            definitionId: "traffic.views",
            source: { type: "site", siteId: "s" + i },
          },
        ]),
      ),
      formula: "A+B+C+D+E+F",
    };
    const query = vi.fn(async (_input: unknown) => ({
      data: { current: metrics },
    }));
    const bounded = await readDashboardCardData(
      calculated,
      calculated.cards[0],
      query,
      undefined,
      now,
    );
    expect(bounded).toMatchObject({
      status: "partial",
      queriesExecuted: 8,
      bindings: [{ value: 72, status: "partial", referenceStatus: "error" }],
    });
    expect(query).toHaveBeenCalledTimes(8);
  });
  it("projects hourly counts into the reporting-zone activity heatmap", async () => {
    const config = fixture("traffic.views", "matrix");
    const execute = vi.fn(async (_input: unknown) => ({
      data: {
        points: [
          { ...metrics, timestampMs: Date.parse("2026-12-14T16:00:00Z") },
          {
            ...metrics,
            views: 3,
            timestampMs: Date.parse("2026-12-15T16:00:00Z"),
          },
        ],
      },
    }));
    const range = {
      kind: "absolute",
      from: "2026-12-14T00:00:00Z",
      to: "2026-12-16T00:00:00Z",
      timeZone: "Asia/Tokyo",
    };
    const result = await readDashboardCardData(
      config,
      config.cards[0],
      execute,
      range,
      now,
    );
    expect(execute.mock.calls[0][0]).toMatchObject({
      type: "timeseries",
      params: { interval: "hour" },
    });
    expect(result).toMatchObject({
      status: "ok",
      queriesExecuted: 1,
      bindings: [
        {
          measure: "views",
          timeZone: "Asia/Tokyo",
          dayIndex: "monday=0",
          cells: expect.arrayContaining([
            { day: 1, hour: 1, value: 12 },
            { day: 2, hour: 1, value: 3 },
          ]),
        },
      ],
    });
    expect(result.bindings[0].cells).toHaveLength(168);
    expect(
      await readDashboardCardData(
        config,
        config.cards[0],
        execute,
        { ...range, from: "2026-10-01T00:00:00Z" },
        now,
      ),
    ).toMatchObject({
      status: "unavailable",
      queriesExecuted: 0,
      bindings: [{ reason: "heatmap_range_too_long" }],
    });
    const visitors = fixture("traffic.visitors", "matrix");
    expect(
      await readDashboardCardData(
        visitors,
        visitors.cards[0],
        execute,
        range,
        now,
      ),
    ).toMatchObject({ status: "unavailable", queriesExecuted: 0 });
  });
  it("returns only aggregate countries and preserves truncation", async () => {
    const config = fixture("traffic.visitors", "geo-series");
    const execute = vi.fn(async (_input: unknown) => ({
      data: {
        items: [
          {
            key: "US",
            label: "United States",
            views: 12,
            visitors: 6,
            sessions: 3,
            latitude: 1,
            longitude: 2,
          },
        ],
        pagination: { hasMore: true },
      },
    }));
    const result = await readDashboardCardData(
      config,
      config.cards[0],
      execute,
      undefined,
      now,
    );
    expect(result).toMatchObject({
      status: "ok",
      queriesExecuted: 1,
      bindings: [
        {
          granularity: "country",
          measure: "visitors",
          countries: [{ key: "US", label: "United States", value: 6 }],
          truncated: true,
        },
      ],
    });
    expect(execute.mock.calls[0][0]).toMatchObject({
      type: "breakdown",
      params: { dimension: "geo.country", limit: 100 },
    });
    expect(JSON.stringify(result)).not.toContain("latitude");
    expect(JSON.stringify(result)).not.toContain("longitude");
  });
  it("merges explicit site sets using weighted ratios and the same budget", async () => {
    const config = fixture("traffic.bounce-rate");
    config.cards[0].slots.value.bindings[0].source = {
      type: "sites",
      siteIds: ["a", "b"],
    };
    const execute = vi.fn(async (input: unknown) => ({
      data: {
        current: JSON.stringify(input).includes('"id":"a"')
          ? { ...metrics, sessions: 1, bounces: 1 }
          : { ...metrics, sessions: 9, bounces: 0 },
      },
    }));
    const result = await readDashboardCardData(
      config,
      config.cards[0],
      execute,
      undefined,
      now,
    );
    expect(result).toMatchObject({
      status: "ok",
      queriesExecuted: 2,
      bindings: [
        { value: 0.1, siteCount: 2, visitorDeduplication: "within_site_only" },
      ],
    });
    config.defaults.comparison.mode = "previous";
    expect(
      await readDashboardCardData(
        config,
        config.cards[0],
        execute,
        undefined,
        now,
      ),
    ).toMatchObject({
      status: "ok",
      queriesExecuted: 4,
      bindings: [{ value: 0.1, referenceValue: 0.1, referenceStatus: "ok" }],
    });
    config.defaults.comparison.mode = "off";
    const fail = vi
      .fn()
      .mockResolvedValueOnce({ data: { current: metrics } })
      .mockRejectedValueOnce(Error("PRIVATE SQL"));
    const failed = await readDashboardCardData(
      config,
      config.cards[0],
      fail,
      undefined,
      now,
    );
    expect(failed).toMatchObject({
      status: "unavailable",
      queriesExecuted: 2,
      bindings: [{ status: "error", reason: "data_unavailable" }],
    });
    expect(failed.bindings[0]).not.toHaveProperty("value");
    expect(JSON.stringify(failed)).not.toContain("PRIVATE");
    config.cards[0].slots.value.bindings[0].source = {
      type: "sites",
      siteIds: Array.from({ length: 9 }, (_, i) => "s" + i),
    };
    const bounded = await readDashboardCardData(
      config,
      config.cards[0],
      execute,
      undefined,
      now,
    );
    expect(bounded).toMatchObject({
      status: "unavailable",
      queriesExecuted: 8,
      bindings: [{ status: "error", reason: "query_budget_exceeded" }],
    });
  });
  it("aligns multi-site time buckets and recomputes duration per session", async () => {
    const config = fixture("traffic.avg-duration", "time-series");
    config.cards[0].slots.series.bindings[0].source = {
      type: "sites",
      siteIds: ["a", "b"],
    };
    const execute = vi.fn(async (input: unknown) => ({
      data: {
        points: JSON.stringify(input).includes('"id":"a"')
          ? [
              {
                ...metrics,
                sessions: 1,
                totalDurationMs: 1000,
                timestampMs: now - 86400000,
              },
            ]
          : [
              {
                ...metrics,
                sessions: 3,
                totalDurationMs: 9000,
                timestampMs: now - 86400000,
              },
              {
                ...metrics,
                sessions: 1,
                totalDurationMs: 500,
                timestampMs: now,
              },
            ],
      },
    }));
    expect(
      await readDashboardCardData(
        config,
        config.cards[0],
        execute,
        undefined,
        now,
      ),
    ).toMatchObject({
      status: "ok",
      queriesExecuted: 2,
      bindings: [
        {
          points: [
            { timestampMs: now - 86400000, value: 2500 },
            { timestampMs: now, value: 500 },
          ],
        },
      ],
    });
  });
  it("keeps same-name ordinary and system event types distinct in a public category card", async () => {
    const config = fixture("event.count", "category-series");
    config.cards[0].slots.series.type!.semanticParams = {
      dimension: "event.name",
    };
    const execute = vi.fn(async (_input: unknown) => ({
      data: {
        items: [
          {
            eventKey: "custom:@purchase",
            label: "@purchase",
            kind: "custom",
            views: 2,
            visitors: 1,
            sessions: 1,
          },
          {
            eventKey: "system:@purchase",
            label: "@purchase",
            kind: "business",
            views: 7,
            visitors: 0,
            sessions: 0,
          },
        ],
        pagination: { hasMore: true },
      },
    }));
    const read = await readDashboardCardData(
      config,
      config.cards[0],
      execute,
      undefined,
      now,
    );
    expect(execute.mock.calls[0]?.[0]).toMatchObject({
      type: "event_types",
      subject: { type: "site", id: "s" },
      filter: { expression: expect.stringContaining("geo.country") },
    });
    expect(read).toMatchObject({
      status: "ok",
      queriesExecuted: 1,
      bindings: [
        {
          shareBasis: "returned-counts",
          series: {
            dimension: "event.name",
            truncated: true,
            items: [
              { key: "custom:@purchase", label: "@purchase", value: 2 },
              {
                key: "system:@purchase",
                label: "@purchase (business)",
                value: 7,
              },
            ],
          },
        },
      ],
    });
  });

  it("keeps per-row counts and does not advertise a site-wide denominator for a truncated public visitor breakdown", async () => {
    const config = fixture("traffic.visitors", "category-series");
    config.cards[0].slots.series.type!.semanticParams = {
      dimension: "client.browser",
    };
    const execute = vi.fn(async (_input: unknown) => ({
      data: {
        items: [
          { key: "A", label: "Browser A", views: 40, visitors: 5, sessions: 7 },
          { key: "B", label: "Browser B", views: 3, visitors: 1, sessions: 2 },
        ],
        pagination: { hasMore: true },
      },
    }));
    const read = await readDashboardCardData(
      config,
      config.cards[0],
      execute,
      undefined,
      now,
    );
    expect(execute.mock.calls[0]?.[0]).toMatchObject({
      type: "breakdown",
      params: { dimension: "client.browser" },
    });
    expect(read).toMatchObject({
      status: "ok",
      queriesExecuted: 1,
      bindings: [
        {
          shareBasis: "returned-counts",
          series: {
            truncated: true,
            items: [
              {
                key: "A",
                value: 5,
                counts: { views: 40, visitors: 5, sessions: 7 },
              },
              {
                key: "B",
                value: 1,
                counts: { views: 3, visitors: 1, sessions: 2 },
              },
            ],
          },
        },
      ],
    });
    expect(read.bindings[0]?.series).not.toHaveProperty("totalViews");
  });

  it("does not issue a daily performance trend for a public card with a six-hour reporting window", async () => {
    const config = fixture("performance.lcp", "time-series");
    const execute = vi.fn();
    const read = await readDashboardCardData(
      config,
      config.cards[0],
      execute,
      {
        kind: "absolute",
        from: new Date(now - 6 * 3_600_000).toISOString(),
        to: new Date(now).toISOString(),
        timeZone: "UTC",
      },
      now,
    );
    expect(read).toMatchObject({
      status: "unavailable",
      queriesExecuted: 0,
      bindings: [
        { status: "unsupported", reason: "performance_interval_not_supported" },
      ],
    });
    expect(execute).not.toHaveBeenCalled();
  });

  it("applies inherited and card filters to both operands without leaking one operand's condition to its sibling", async () => {
    const config = fixture("calculated");
    const slot = config.cards[0].slots.value;
    slot.bindings[0].context.filterDsl = 'client.browser eq "Firefox"';
    slot.type!.semanticParams = {
      formula: "A - B",
      operands: {
        A: { definitionId: "traffic.views", filterDsl: 'page.path eq "/cart"' },
        B: { definitionId: "traffic.views", filterDsl: 'page.path eq "/home"' },
      },
    };
    const execute = vi.fn<Parameters<typeof readDashboardCardData>[2]>(
      async ({ filter }) => {
        const expression = filter?.expression ?? "";
        const views = expression.includes("/cart") ? 4 : 11;
        return { data: { current: { ...metrics, views } } };
      },
    );
    const read = await readDashboardCardData(
      config,
      config.cards[0],
      execute,
      undefined,
      now,
    );
    expect(read).toMatchObject({
      status: "ok",
      queriesExecuted: 2,
      bindings: [{ status: "ok", value: -7 }],
    });
    const expressions = execute.mock.calls.map(
      ([input]) => input.filter?.expression ?? "",
    );
    expect(expressions).toHaveLength(2);
    for (const expression of expressions) {
      expect(expression).toContain('geo.country eq "us"');
      expect(expression).toContain("Firefox");
    }
    expect(expressions[0]).toContain("/cart");
    expect(expressions[0]).not.toContain("/home");
    expect(expressions[1]).toContain("/home");
    expect(expressions[1]).not.toContain("/cart");
  });

  it("does not substitute zero or issue a realtime read for an unsupported formula operand", async () => {
    const config = fixture("calculated");
    config.cards[0].slots.value.type!.semanticParams = {
      formula: "A - B",
      operands: {
        A: { definitionId: "traffic.views" },
        B: { definitionId: "realtime.active-visitors" },
      },
    };
    const execute = vi.fn(async (_input: unknown) => ({
      data: { current: metrics },
    }));
    const read = await readDashboardCardData(
      config,
      config.cards[0],
      execute,
      undefined,
      now,
    );
    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute.mock.calls[0]?.[0]).toMatchObject({ type: "overview" });
    expect(read).toMatchObject({
      status: "unavailable",
      queriesExecuted: 1,
      bindings: [
        {
          status: "error",
          reason: "operand_unavailable",
          operands: {
            A: { status: "ok" },
            B: { status: "unsupported", reason: "operand_not_supported" },
          },
        },
      ],
    });
    expect(read.bindings[0]).not.toHaveProperty("value");
  });

  it("rejects unsupported category dimensions and comparisons without querying", async () => {
    const config = fixture("traffic.views", "category-series");
    const execute = vi.fn(async () => ({ data: { items: [] } }));
    config.cards[0].slots.series.type!.semanticParams = {
      dimension: "not-a-field",
    };
    expect(
      await readDashboardCardData(
        config,
        config.cards[0],
        execute,
        undefined,
        now,
      ),
    ).toMatchObject({
      status: "unavailable",
      queriesExecuted: 0,
      bindings: [
        { status: "unsupported", reason: "card_dimension_not_supported" },
      ],
    });
    config.cards[0].slots.series.type!.semanticParams = {
      dimension: "geo.country",
    };
    config.defaults.comparison.mode = "previous";
    expect(
      await readDashboardCardData(
        config,
        config.cards[0],
        execute,
        undefined,
        now,
      ),
    ).toMatchObject({
      status: "unavailable",
      queriesExecuted: 0,
      bindings: [
        { status: "unsupported", reason: "card_comparison_not_supported" },
      ],
    });
    expect(execute).not.toHaveBeenCalled();
  });
  it.each([
    ["traffic.views", "geo-series"],
    ["traffic.sessions", "matrix"],
    ["traffic.views", "category-series"],
    ["realtime.active-visitors", "scalar"],
  ])("redacts provider failures for %s / %s", async (definition, shape) => {
    const config = fixture(definition, shape);
    if (shape === "category-series")
      config.cards[0].slots.series.type!.semanticParams = {
        dimension: "geo.country",
      };
    const execute = vi.fn(async () => {
      throw Error("PRIVATE PROVIDER DETAIL");
    });
    const result = await readDashboardCardData(
      config,
      config.cards[0],
      execute,
      undefined,
      now,
    );
    expect(result).toMatchObject({
      status: "unavailable",
      queriesExecuted: 1,
      bindings: [{ status: "error", reason: "data_unavailable" }],
    });
    expect(JSON.stringify(result)).not.toContain("PRIVATE");
  });
  it("rejects invalid formulas and missing operands without fabricating numbers", async () => {
    const config = fixture("calculated");
    const slot = config.cards[0].slots.value;
    const execute = vi.fn(async () => ({ data: { current: metrics } }));
    slot.type!.semanticParams = { operands: {}, formula: "(" };
    expect(
      await readDashboardCardData(
        config,
        config.cards[0],
        execute,
        undefined,
        now,
      ),
    ).toMatchObject({
      status: "unavailable",
      queriesExecuted: 0,
      bindings: [{ status: "error", reason: "invalid_formula" }],
    });
    slot.type!.semanticParams = {
      operands: {
        A: { definitionId: "traffic.views" },
        B: { definitionId: "traffic.visitors" },
      },
      formula: "A + B",
    };
    const failing = vi.fn(async () => {
      throw Error("PRIVATE PROVIDER DETAIL");
    });
    expect(
      await readDashboardCardData(
        config,
        config.cards[0],
        failing,
        undefined,
        now,
      ),
    ).toMatchObject({
      status: "unavailable",
      bindings: [
        {
          status: "error",
          reason: "operand_unavailable",
          operands: { B: { status: "error" } },
        },
      ],
    });
  });
  it("rejects an excessive retention range and missing goal or funnel identifiers before reading", async () => {
    const execute = vi.fn(async () => ({ data: {} }));
    const retention = fixture("retention.cohorts", "cohort-matrix");
    expect(
      await readDashboardCardData(
        retention,
        retention.cards[0],
        execute,
        {
          kind: "absolute",
          from: "2026-07-01T00:00:00Z",
          to: "2026-12-01T00:00:00Z",
          timeZone: "UTC",
        },
        now,
      ),
    ).toMatchObject({
      status: "unavailable",
      queriesExecuted: 0,
      bindings: [{ status: "error", reason: "retention_range_too_long" }],
    });
    for (const config of [
      fixture("goal.converted"),
      fixture("funnel.steps", "ordered-steps"),
    ]) {
      expect(
        await readDashboardCardData(
          config,
          config.cards[0],
          execute,
          undefined,
          now,
        ),
      ).toMatchObject({
        status: "unavailable",
        queriesExecuted: 0,
        bindings: [{ status: "error", reason: "data_unavailable" }],
      });
    }
    expect(execute).not.toHaveBeenCalled();
  });
  it("does not expose provider errors or interpret missing goal data as zero", async () => {
    const config = fixture("goal.converted");
    config.cards[0].slots.value.bindings[0].sourceParams = { goalId: "goal" };
    const execute = vi.fn(async (_input: unknown) => {
      throw Error("PRIVATE SQL DETAIL");
    });
    const result = await readDashboardCardData(
      config,
      config.cards[0],
      execute,
      undefined,
      now,
    );
    expect(result).toMatchObject({
      status: "unavailable",
      bindings: [{ status: "error", reason: "data_unavailable" }],
    });
    expect(JSON.stringify(result)).not.toContain("PRIVATE");
  });
});

describe("dashboard definition references", () => {
  it("matches resource kind, source site and formula operands, not unrelated IDs", () => {
    const config = fixture("goal.converted");
    const binding = config.cards[0].slots.value.bindings[0];
    binding.source = { type: "site", siteId: "site-a" };
    binding.sourceParams = { goalId: "same" };
    expect(
      dashboardReferences(config, {
        type: "goal",
        siteId: "site-a",
        id: "same",
      }),
    ).toHaveLength(1);
    expect(
      dashboardReferences(config, {
        type: "goal",
        siteId: "site-b",
        id: "same",
      }),
    ).toEqual([]);
    expect(
      dashboardReferences(config, {
        type: "funnel",
        siteId: "site-a",
        id: "same",
      }),
    ).toEqual([]);
    config.cards[0].slots.value.type!.definitionId = "calculated";
    config.cards[0].slots.value.type!.semanticParams = {
      operands: {
        A: {
          definitionId: "goal.converted",
          goalId: "same",
          source: { type: "site", siteId: "site-b" },
        },
        B: { definitionId: "goal.converted", goalId: "same" },
      },
      formula: "A+B",
    };
    expect(
      dashboardReferences(config, {
        type: "goal",
        siteId: "site-a",
        id: "same",
      }),
    ).toEqual([expect.objectContaining({ operand: "B" })]);
    expect(
      dashboardReferences(config, {
        type: "goal",
        siteId: "site-b",
        id: "same",
      }),
    ).toEqual([expect.objectContaining({ operand: "A" })]);
  });
});
