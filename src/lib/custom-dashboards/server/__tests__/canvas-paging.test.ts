// @vitest-environment node
import { describe, expect, it } from "vitest";

import {
  type DashboardConfigV2,
  dashboardConfigV2Schema,
} from "@/lib/custom-dashboards/contract/config-v2";
import {
  type CanvasCardReadOptions,
  readCanvasCardData,
} from "@/lib/custom-dashboards/server/card-data";
import { createQueryTime } from "@/lib/edge/analytics/contract";

const end = Date.parse("2026-12-16T16:00:00Z");
const from = end - 86_400_000;
const siteId = "demo-site-002";
const time = createQueryTime(from, end, "UTC", end);
const timeRange = {
  kind: "absolute",
  from: new Date(from).toISOString(),
  to: new Date(end).toISOString(),
  timeZone: "UTC",
};

function config(): DashboardConfigV2 {
  return dashboardConfigV2Schema.parse({
    version: 2,
    defaults: { comparison: { mode: "off" } },
    layout: {
      baseColumns: 6,
      items: [{ cardId: "card", size: "bigCube" }],
      overrides: {},
    },
    cards: [
      {
        id: "card",
        queries: [
          {
            id: "report",
            kind: "explore",
            source: { type: "site", siteId },
            context: { filterMode: "inherit" },
            definition: {
              source: "visit",
              measures: [{ id: "views", operation: "metric", metric: "views" }],
              dimensions: [
                { id: "path", field: { kind: "visit", field: "pathname" } },
              ],
            },
          },
        ],
        transforms: [],
        visualization: {
          mode: "preset",
          presetId: "table",
          presetVersion: 1,
          bindings: {
            dimensions: [{ datasetId: "report", fieldId: "path" }],
            measures: [{ datasetId: "report", fieldId: "views" }],
          },
        },
      },
    ],
  });
}

function run(count: number, denyContinuation = false) {
  const fixture = config();
  let authorized = 0;
  const cursors: (string | null | undefined)[] = [];
  const executeExplore: NonNullable<
    CanvasCardReadOptions["executeExplore"]
  > = async (id, request) => {
    expect(id).toBe(siteId);
    expect(request.timeRange).toMatchObject(timeRange);
    expect(request.page?.limit).toBe(100);
    const cursor = request.page?.cursor;
    cursors.push(cursor);
    const start = cursor ? Number(cursor.slice("signed:".length)) : 0;
    const size = Math.min(100, count - start);
    const next = start + size;
    return {
      ok: true,
      data: {
        source: "visit",
        rows: Array.from({ length: size }, (_, i) => ({
          key: String(start + i),
          dimensions: {
            path: { kind: "value" as const, value: "/" + (start + i) },
          },
          measures: { views: 2 },
        })),
        columns: [
          {
            id: "path",
            role: "dimension",
            field: { kind: "visit", field: "pathname" },
            valueType: "string",
            nullable: false,
            unit: null,
          },
          {
            id: "views",
            role: "measure",
            operation: "metric",
            valueType: "integer",
            nullable: false,
            unit: null,
          },
        ],
        pagination: {
          limit: 100,
          returned: size,
          hasMore: next < count,
          nextCursor: next < count ? "signed:" + next : null,
        },
      },
      meta: { source: "raw", time, approximateVisitors: false },
    };
  };
  return {
    cursors,
    authorized: () => authorized,
    read: readCanvasCardData(fixture, fixture.cards[0]!, {
      nowMs: end,
      timeRange,
      authorize: async (intent) => {
        authorized++;
        if (
          denyContinuation &&
          intent.kind === "explore" &&
          intent.input.page?.cursor
        )
          return null;
        return ["verified-viewer", siteId];
      },
      executeExplore,
      executeFixed: async () => {
        throw new Error("unexpected fixed execution");
      },
    }),
  };
}

describe("Canvas signed Explore continuation", () => {
  it("reads 101 groups under the same authority and marks a true exhaustive additive partition", async () => {
    const state = run(101);
    const result = await state.read;
    expect(state.cursors).toEqual([undefined, "signed:100"]);
    expect(state.authorized()).toBe(2);
    expect(result).toMatchObject({ status: "ok", queriesExecuted: 2 });
    expect(result.datasets[0]?.rows).toHaveLength(101);
    expect(result.datasets[0]).toMatchObject({
      totals: { views: { kind: "value", value: 202 } },
      metadata: {
        completeness: "complete",
        additivePartitionFields: ["views"],
        totalBasis: "computed",
      },
    });
  });

  it("keeps an explicitly partial result when the eight-operation cap is exhausted", async () => {
    const state = run(900);
    const result = await state.read;
    expect(result).toMatchObject({
      status: "partial",
      queriesExecuted: 8,
      queryLimit: 8,
      queries: [
        expect.objectContaining({
          continuationReason: "query_budget_exceeded",
        }),
      ],
    });
    expect(state.cursors.at(-1)).toBe("signed:700");
    expect(state.authorized()).toBe(8);
    const first = result.datasets[0];
    expect(first?.rows).toHaveLength(800);
    expect(first?.metadata).toMatchObject({
      completeness: "partial",
      cursor: "signed:800",
    });
    expect(first?.totals).toBeUndefined();
  });

  it("never reuses a cached permission if the recertified continuation is denied", async () => {
    const state = run(101, true);
    const result = await state.read;
    expect(state.authorized()).toBe(2);
    expect(state.cursors).toEqual([undefined]);
    expect(result).toMatchObject({
      status: "unavailable",
      datasets: [],
      queries: [
        { queryId: "report", status: "error", code: "capability-denied" },
      ],
    });
  });
});
