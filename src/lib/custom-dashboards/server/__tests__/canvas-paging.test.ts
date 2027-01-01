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
import {
  type AnalyticsResult,
  createQueryTime,
} from "@/lib/edge/analytics/contract";
import type { ExploreResult } from "@/lib/edge/analytics/contract/operations/explore";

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

type Page = AnalyticsResult<ExploreResult>;
type SuccessfulPage = Extract<Page, { ok: true }>;

function run(
  count: number,
  options: {
    denyContinuation?: boolean;
    signal?: AbortSignal;
    firstPage?: (page: SuccessfulPage) => SuccessfulPage;
    continuation?: (page: SuccessfulPage, signal: AbortSignal) => Page;
  } = {},
) {
  const fixture = config();
  let authorized = 0;
  const cursors: (string | null | undefined)[] = [];
  const executeExplore: NonNullable<
    CanvasCardReadOptions["executeExplore"]
  > = async (id, request, _filters, signal) => {
    expect(id).toBe(siteId);
    expect(request.timeRange).toMatchObject(timeRange);
    expect(request.page?.limit).toBe(100);
    const cursor = request.page?.cursor;
    cursors.push(cursor);
    const start = cursor ? Number(cursor.slice("signed:".length)) : 0;
    const size = Math.min(100, count - start);
    const next = start + size;
    const page: SuccessfulPage = {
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
    return cursor
      ? (options.continuation?.(page, signal) ?? page)
      : (options.firstPage?.(page) ?? page);
  };
  const read = () =>
    readCanvasCardData(fixture, fixture.cards[0]!, {
      nowMs: end,
      timeRange,
      signal: options.signal,
      authorize: async (intent) => {
        authorized++;
        if (
          options.denyContinuation &&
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
    });
  return {
    cursors,
    authorized: () => authorized,
    read: read(),
    refresh: read,
  };
}

function expectPrefix(
  result: Awaited<ReturnType<typeof readCanvasCardData>>,
  continuationReason: string,
  cursor: string | null,
  queriesExecuted: number,
) {
  expect(result).toMatchObject({
    status: "partial",
    queriesExecuted,
    referenceDatasets: [],
    queries: [{ queryId: "report", status: "partial", continuationReason }],
    datasets: [
      {
        metadata: {
          completeness: "partial",
          truncated: true,
          cursor,
          window: { fromMs: from, toMs: end, timeZone: "UTC" },
        },
      },
    ],
  });
  const dataset = result.datasets[0];
  expect(dataset?.rows).toHaveLength(100);
  expect(dataset?.rows[0]?.values.path).toEqual({ kind: "value", value: "/0" });
  expect(dataset?.rows.at(-1)?.values).toMatchObject({
    path: { kind: "value", value: "/99" },
    views: { kind: "value", value: 2 },
  });
  expect(dataset?.totals).toBeUndefined();
  expect(dataset?.metadata.totalBasis).toBeUndefined();
  expect(dataset?.metadata.additivePartitionFields).toBeUndefined();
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
    const state = run(101, { denyContinuation: true });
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

  it("retains only a resumable prefix when the provider is temporarily unavailable and re-reads on refresh", async () => {
    let attempts = 0;
    const state = run(101, {
      continuation(page) {
        attempts++;
        if (attempts === 1)
          return {
            ok: false,
            error: { kind: "data-unavailable", retryable: true },
          };
        return page;
      },
    });
    expectPrefix(await state.read, "data-unavailable", "signed:100", 2);
    expect(state.cursors).toEqual([undefined, "signed:100"]);
    expect(state.authorized()).toBe(2);
    const refreshed = await state.refresh();
    expect(state.cursors).toEqual([
      undefined,
      "signed:100",
      undefined,
      "signed:100",
    ]);
    expect(state.authorized()).toBe(4);
    expect(refreshed).toMatchObject({
      status: "ok",
      queriesExecuted: 2,
      datasets: [
        {
          totals: { views: { kind: "value", value: 202 } },
          metadata: { completeness: "complete", cursor: null },
        },
      ],
    });
    expect(refreshed.datasets[0]?.rows).toHaveLength(101);
  });

  it.each(["columns", "window"] as const)(
    "does not append continuation rows or make totals if the provider changes %s",
    async (changed) => {
      const state = run(101, {
        continuation(page) {
          return changed === "columns"
            ? {
                ...page,
                data: {
                  ...page.data,
                  columns: page.data.columns.map((column) =>
                    column.id === "path"
                      ? { ...column, nullable: true }
                      : column,
                  ),
                },
              }
            : {
                ...page,
                meta: {
                  ...page.meta,
                  time: createQueryTime(from + 1, end, "UTC", end),
                },
              };
        },
      });
      expectPrefix(await state.read, "invalid-explore-result", "signed:100", 2);
      expect(state.cursors).toEqual([undefined, "signed:100"]);
      expect(state.authorized()).toBe(2);
    },
  );

  it("stops a repeating continuation before appending the same page twice", async () => {
    const state = run(201, {
      continuation: (page) => ({
        ...page,
        data: {
          ...page.data,
          pagination: { ...page.data.pagination, nextCursor: "signed:100" },
        },
      }),
    });
    const result = await state.read;
    expect(state.cursors).toEqual([undefined, "signed:100"]);
    expect(state.authorized()).toBe(2);
    expect(result).toMatchObject({
      status: "partial",
      queriesExecuted: 2,
      queries: [{ status: "partial", continuationReason: "invalid-cursor" }],
    });
    const dataset = result.datasets[0]!;
    expect(dataset.rows).toHaveLength(200);
    expect(dataset.rows.at(-1)?.values.path).toEqual({
      kind: "value",
      value: "/199",
    });
    expect(dataset.metadata.completeness).toBe("partial");
    expect(dataset.totals).toBeUndefined();
  });

  it("refuses an oversized first provider response rather than exposing a clipped total", async () => {
    const state = run(100, {
      firstPage: (page) => ({
        ...page,
        data: {
          ...page.data,
          rows: page.data.rows.map((row) => ({
            ...row,
            dimensions: {
              path: {
                kind: "value",
                value: "/" + row.key + "x".repeat(22_000),
              },
            },
          })),
        },
      }),
    });
    expect(await state.read).toMatchObject({
      status: "unavailable",
      queriesExecuted: 1,
      datasets: [],
      referenceDatasets: [],
      queries: [
        {
          queryId: "report",
          status: "error",
          code: "dataset_byte_budget_exceeded",
        },
      ],
    });
    expect(state.cursors).toEqual([undefined]);
  });

  it("keeps whole accepted pages without totals when the combined UTF-8 payload grows too large", async () => {
    // A single ~330 KiB page fits, but seven do not. A UTF-16 length
    // estimate would incorrectly admit all seven pages of these paths.
    const longSegment = "港".repeat(1_080);
    const withPaths = (page: SuccessfulPage): SuccessfulPage => ({
      ...page,
      data: {
        ...page.data,
        rows: page.data.rows.map((row) => ({
          ...row,
          dimensions: {
            path: { kind: "value", value: "/" + row.key + "/" + longSegment },
          },
        })),
      },
    });
    const state = run(700, { firstPage: withPaths, continuation: withPaths });
    const result = await state.read;
    expect(state.cursors).toEqual([
      undefined,
      "signed:100",
      "signed:200",
      "signed:300",
      "signed:400",
      "signed:500",
      "signed:600",
    ]);
    expect(result).toMatchObject({
      status: "partial",
      queriesExecuted: 7,
      queries: [
        {
          queryId: "report",
          status: "partial",
          continuationReason: "dataset_budget_exceeded",
        },
      ],
    });
    const dataset = result.datasets[0]!;
    expect(dataset.rows).toHaveLength(600);
    expect(dataset.rows.at(-1)?.values.path).toEqual({
      kind: "value",
      value: "/599/" + longSegment,
    });
    expect(dataset.metadata).toMatchObject({
      completeness: "partial",
      truncated: true,
      cursor: "signed:600",
    });
    expect(dataset.totals).toBeUndefined();
    expect(dataset.metadata.totalBasis).toBeUndefined();
  });

  it("keeps a prefix explicitly non-resumable when hasMore lacks a continuation cursor", async () => {
    const state = run(101, {
      firstPage: (page) => ({
        ...page,
        data: {
          ...page.data,
          pagination: { ...page.data.pagination, nextCursor: null },
        },
      }),
    });
    expectPrefix(await state.read, "invalid-cursor", null, 1);
    expect(state.cursors).toEqual([undefined]);
    expect(state.authorized()).toBe(1);
  });

  it.each([
    { kind: "not-found", resource: "site" },
    { kind: "request-cancelled" },
  ] as const)(
    "returns no prefix when the provider ends the continued read with $kind",
    async (error) => {
      const state = run(101, { continuation: () => ({ ok: false, error }) });
      expect(await state.read).toMatchObject({
        status: "unavailable",
        queriesExecuted: 2,
        datasets: [],
        referenceDatasets: [],
        queries: [{ queryId: "report", status: "error", code: error.kind }],
      });
      expect(state.cursors).toEqual([undefined, "signed:100"]);
      expect(state.authorized()).toBe(2);
    },
  );

  it("drops the prefix if a continuation is cancelled rather than returning a partial report", async () => {
    const controller = new AbortController();
    let providerSignal: AbortSignal | undefined;
    const state = run(101, {
      signal: controller.signal,
      continuation(page, signal) {
        providerSignal = signal;
        controller.abort();
        return page;
      },
    });
    expect(await state.read).toMatchObject({
      status: "unavailable",
      queriesExecuted: 2,
      datasets: [],
      referenceDatasets: [],
      queries: [
        { queryId: "report", status: "error", code: "request-cancelled" },
      ],
    });
    expect(providerSignal?.aborted).toBe(true);
    expect(state.cursors).toEqual([undefined, "signed:100"]);
    expect(state.authorized()).toBe(2);
  });

  it("continues paging without pushing filterDsl for a utm* equality filter and retains mid-session UTM visits", async () => {
    const base = config();
    const fixture = dashboardConfigV2Schema.parse({
      ...base,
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
                measures: [
                  { id: "views", operation: "metric", metric: "views" },
                ],
                dimensions: [
                  {
                    id: "source",
                    field: { kind: "visit", field: "utmSource" },
                  },
                ],
              },
            },
          ],
          transforms: [
            {
              id: "kept",
              kind: "filter",
              inputs: ["report"],
              params: {
                mode: "all",
                predicates: [
                  {
                    fieldId: "source",
                    operator: "eq",
                    value: "newsletter",
                  },
                ],
              },
            },
          ],
          visualization: {
            mode: "preset",
            presetId: "table",
            presetVersion: 1,
            bindings: {
              dimensions: [{ datasetId: "kept", fieldId: "source" }],
              measures: [{ datasetId: "kept", fieldId: "views" }],
            },
          },
        },
      ],
    });
    const cursors: (string | null | undefined)[] = [];
    const pushedFilters: unknown[] = [];
    const result = await readCanvasCardData(fixture, fixture.cards[0]!, {
      nowMs: end,
      timeRange,
      visibleOnly: true,
      authorize: async () => ["verified-viewer", siteId],
      executeExplore: async (_id, request, filters) => {
        const cursor = request.page?.cursor;
        cursors.push(cursor);
        pushedFilters.push(filters.root);
        const start = cursor ? Number(cursor.slice("signed:".length)) : 0;
        const count = 101;
        const size = Math.min(100, count - start);
        const next = start + size;
        return {
          ok: true,
          data: {
            source: "visit",
            rows: Array.from({ length: size }, (_, i) => {
              const index = start + i;
              const isMidSessionUtm = index === 100;
              return {
                key: String(index),
                dimensions: {
                  source: {
                    kind: "value" as const,
                    value: isMidSessionUtm ? "newsletter" : `source-${index}`,
                  },
                },
                measures: { views: isMidSessionUtm ? 3 : 1 },
              };
            }),
            columns: [
              {
                id: "source",
                role: "dimension",
                field: { kind: "visit", field: "utmSource" },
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
      },
      executeFixed: async () => {
        throw new Error("unexpected fixed execution");
      },
    });
    expect(cursors).toEqual([undefined, "signed:100"]);
    expect(pushedFilters).toEqual([null, null]);
    expect(result).toMatchObject({ status: "ok", queriesExecuted: 2 });
    const kept = result.datasets.find(({ id }) => id === "kept");
    expect(kept?.rows).toHaveLength(1);
    expect(kept?.rows[0]?.values).toMatchObject({
      source: { kind: "value", value: "newsletter" },
      views: { kind: "value", value: 3 },
    });
  });
});

describe("Independent Canvas queries", () => {
  type Execute = NonNullable<CanvasCardReadOptions["executeExplore"]>;
  /** A page of `size` rows of query `name`, whose rows run to `count`. */
  const pageOf = (
    name: string,
    count: number,
    cursor: string | null | undefined,
  ): Page => {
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
            path: { kind: "value" as const, value: `/${name}/${start + i}` },
          },
          measures: { views: 1 },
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
  const card = (names: readonly string[], shown = names) => {
    const base = config();
    const [original] = base.cards;
    const [query] = original!.queries;
    return dashboardConfigV2Schema.parse({
      ...base,
      cards: [
        {
          ...original,
          queries: names.map((name) => ({
            ...query,
            id: name,
            context: {
              filterMode: "inherit",
              filterDsl: `page.path eq "/${name}"`,
            },
          })),
          transforms: names.map((name) => ({
            id: `sorted-${name}`,
            kind: "sort",
            inputs: [name],
            params: {
              order: [{ fieldId: "views", direction: "asc", absent: "last" }],
            },
          })),
          visualization: {
            mode: "preset",
            presetId: "table",
            presetVersion: 1,
            bindings: {
              dimensions: [
                { datasetId: `sorted-${shown[0]}`, fieldId: "path" },
              ],
              measures: [{ datasetId: `sorted-${shown[0]}`, fieldId: "views" }],
            },
          },
        },
      ],
    });
  };
  const nameOf = (filters: Parameters<Execute>[2]) =>
    /\/(\w+)/.exec(JSON.stringify(filters.root))![1]!;
  const readCard = (
    fixture: DashboardConfigV2,
    executeExplore: Execute,
    extra: Partial<CanvasCardReadOptions> = {},
  ) =>
    readCanvasCardData(fixture, fixture.cards[0]!, {
      nowMs: end,
      timeRange,
      authorize: async () => ["verified-viewer", siteId],
      executeExplore,
      executeFixed: async () => {
        throw new Error("unexpected fixed execution");
      },
      ...extra,
    });

  it("reads them together and returns them in stored order", async () => {
    let active = 0;
    let peak = 0;
    const waiting: (() => void)[] = [];
    const result = await readCard(
      card(["a", "b", "c"]),
      async (_id, _input, filters) => {
        const name = nameOf(filters);
        peak = Math.max(peak, ++active);
        // None can finish before all three have been dispatched.
        await new Promise<void>((resolve) => {
          waiting.push(resolve);
          if (waiting.length === 3) for (const go of waiting) go();
        });
        active--;
        return name === "b"
          ? { ok: false, error: { kind: "query-cost-exceeded", cost: 1 } }
          : pageOf(name, 2, undefined);
      },
    );
    expect(peak).toBe(3);
    expect(
      result.queries.map(({ queryId, status }) => [queryId, status]),
    ).toEqual([
      ["a", "ok"],
      ["b", "error"],
      ["c", "ok"],
    ]);
    // The failed query blocks only the step that reads it.
    expect(result.status).toBe("partial");
    expect(result.datasets.map(({ id }) => id)).toEqual([
      "a",
      "c",
      "sorted-a",
      "sorted-c",
    ]);
  });

  it("gives later pages to earlier queries, whichever answers first", async () => {
    const rowsWith = async (slow: string) => {
      const result = await readCard(
        card(["a", "b"]),
        async (_id, input, filters) => {
          const name = nameOf(filters);
          if (name === slow)
            for (let turn = 0; turn < 50; turn++) await Promise.resolve();
          return pageOf(name, 900, input.page?.cursor);
        },
      );
      expect(result.queriesExecuted).toBe(8);
      return result.queries.map((query) =>
        query.status === "error" ? null : query.current.rows.length,
      );
    };
    expect(await rowsWith("a")).toEqual([700, 100]);
    expect(await rowsWith("b")).toEqual([700, 100]);
  });

  const compared = (names: readonly string[]): DashboardConfigV2 => ({
    ...card(names),
    defaults: { ...card(names).defaults, comparison: { mode: "previous" } },
  });
  /** Which period a request reads, or that it asks for both at once. */
  const periodOf = (input: Parameters<Execute>[1]) => {
    if (input.comparison) return "both";
    return input.timeRange.kind === "absolute" &&
      input.timeRange.from === timeRange.from
      ? "current"
      : "reference";
  };
  const tooExpensive: Page = {
    ok: false,
    error: { kind: "query-cost-exceeded", cost: 1 },
  };

  it("shares the read budget between compared periods, whichever answers first", async () => {
    const rowsWith = async (slow: string) => {
      const result = await readCard(
        card(["a", "b"]),
        async (_id, input, filters) => {
          const name = nameOf(filters);
          if (name === slow)
            for (let turn = 0; turn < 50; turn++) await Promise.resolve();
          return pageOf(name, 900, input.page?.cursor);
        },
        { privateDashboard: true, reference: { mode: "previous" } },
      );
      expect(result.queriesExecuted).toBe(8);
      return result.queries.map((query) =>
        query.status === "error"
          ? null
          : [query.current.rows.length, query.reference?.rows.length],
      );
    };
    const rows = await rowsWith("a");
    expect(rows).toEqual(await rowsWith("b"));
    // Both periods of a query run equally far, and none loses its reference.
    expect(rows).toEqual([
      [300, 300],
      [100, 100],
    ]);
  });

  it("reads a comparison period by period once both do not fit in one read", async () => {
    const periods: string[] = [];
    const result = await readCard(
      compared(["a"]),
      async (_id, input, filters) => {
        periods.push(periodOf(input));
        return input.comparison
          ? tooExpensive
          : pageOf(nameOf(filters), 150, input.page?.cursor);
      },
    );
    expect(periods).toEqual([
      "both",
      "current",
      "current",
      "reference",
      "reference",
    ]);
    const [query] = result.queries;
    expect(query).toMatchObject({ status: "ok" });
    if (query?.status === "error") throw new Error(query.code);
    expect(query!.current.rows).toHaveLength(150);
    expect(query!.reference!.rows).toHaveLength(150);
  });

  it("splits a comparison when the combined rows exceed the byte budget", async () => {
    const periods: string[] = [];
    const result = await readCard(compared(["a"]), async (_id, input) => {
      periods.push(periodOf(input));
      const page = pageOf("a", 1, undefined);
      if (!page.ok) throw new Error("fixture");
      const rows = [{ ...page.data.rows[0]!, key: "x".repeat(1_100_000) }];
      return {
        ...page,
        data: {
          ...page.data,
          rows,
          ...(input.comparison
            ? { comparison: { referenceTime: time, rows } }
            : {}),
        },
      };
    });
    expect(periods).toEqual(["both", "current", "reference"]);
    const query = result.queries[0]!;
    if (query.status === "error") throw new Error(query.code);
    expect(query.status).toBe("ok");
    expect(query.current.rows).toHaveLength(1);
    expect(query.reference?.rows).toHaveLength(1);
  });

  it("keeps the current period when no read is left for the reference", async () => {
    const result = await readCard(
      compared(["a", "b", "c"]),
      async (_id, input, filters) =>
        input.comparison ? tooExpensive : pageOf(nameOf(filters), 2, undefined),
    );
    expect(result.queriesExecuted).toBe(8);
    expect(
      result.queries.map((query) =>
        query.status === "error"
          ? query.code
          : [query.status, query.reference?.rows.length, query.referenceReason],
      ),
    ).toEqual([
      ["ok", 2, undefined],
      ["ok", 2, undefined],
      ["partial", undefined, "query_budget_exceeded"],
    ]);
  });

  it("reads each period on its own for a step that needs a complete one", async () => {
    const fixture = compared(["a"]);
    const [original] = fixture.cards;
    const windowed = dashboardConfigV2Schema.parse({
      ...fixture,
      cards: [
        {
          ...original,
          transforms: [
            {
              id: "sorted-a",
              kind: "window",
              inputs: ["a"],
              params: {
                operation: "rank",
                fieldId: "views",
                as: "place",
                partitionBy: [],
                order: [
                  { fieldId: "views", direction: "desc", absent: "last" },
                ],
              },
            },
          ],
        },
      ],
    });
    const periods: string[] = [];
    const result = await readCard(windowed, async (_id, input, filters) => {
      periods.push(periodOf(input));
      return pageOf(nameOf(filters), 2, input.page?.cursor);
    });
    expect(periods).toEqual(["current", "reference"]);
    expect(result.status).toBe("ok");
    expect(result.referenceDatasets?.map(({ id }) => id)).toContain("sorted-a");
  });

  describe("when groups are added up again", () => {
    const grouped = {
      id: "total-a",
      kind: "group",
      inputs: ["a"],
      params: {
        keys: ["path"],
        measures: [{ fieldId: "views", as: "total", operator: "sum" }],
      },
    };
    /** Which periods each query asks for, and the result. */
    const readWith = async (
      names: readonly string[],
      steps: readonly object[],
      others: readonly object[] = [],
    ) => {
      const fixture = compared(names);
      const [original] = fixture.cards;
      const reads: string[] = [];
      const result = await readCard(
        dashboardConfigV2Schema.parse({
          ...fixture,
          cards: [
            {
              ...original,
              queries: [...original!.queries, ...others],
              transforms: [...original!.transforms, ...steps],
            },
          ],
        }),
        async (_id, input, filters) => {
          const name = nameOf(filters);
          reads.push(`${name} ${periodOf(input)}`);
          const page = pageOf(name, 2, input.page?.cursor);
          return page.ok && input.comparison
            ? {
                ...page,
                data: {
                  ...page.data,
                  comparison: { referenceTime: time, rows: page.data.rows },
                },
              }
            : page;
        },
      );
      return { reads: reads.sort(), result };
    };
    const references = (result: Awaited<ReturnType<typeof readCard>>) =>
      result.referenceDatasets?.map(({ id }) => id);

    it("reads each period of theirs on its own, and no other query's", async () => {
      const { reads, result } = await readWith(["a", "b"], [grouped]);
      expect(reads).toEqual(["a current", "a reference", "b both"]);
      expect(result.status).toBe("ok");
      expect(references(result)).toEqual(
        expect.arrayContaining(["total-a", "sorted-b"]),
      );
    });

    it("reads what is joined to them the same way", async () => {
      const { reads, result } = await readWith(
        ["a", "b"],
        [
          grouped,
          {
            id: "joined",
            kind: "align",
            inputs: ["b", "total-a"],
            params: {
              mode: "left",
              keys: [{ left: "path", right: "path" }],
              matchAbsent: "tagged",
              broadcast: "none",
              rightFields: [{ fieldId: "total", as: "total" }],
            },
          },
        ],
      );
      expect(reads).toEqual([
        "a current",
        "a reference",
        "b current",
        "b reference",
      ]);
      expect(references(result)).toContain("joined");
    });

    it("never gives up a query for it", async () => {
      const names = ["a", "b", "c", "d"];
      const { reads, result } = await readWith(names, [grouped]);
      expect(reads).toEqual(names.map((name) => `${name} both`));
      expect(result.queries.map(({ status }) => status)).not.toContain("error");
      expect(result.datasets.map(({ id }) => id)).toContain("total-a");
    });

    it("leaves the reads to a report that takes one for each site", async () => {
      const { reads } = await readWith(
        ["a"],
        [grouped],
        [
          {
            id: "sessions",
            kind: "fixed",
            source: { type: "sites", siteIds: [siteId, "demo-site-003"] },
            context: { filterMode: "inherit", comparison: "off" },
            definitionId: "traffic.sessions",
            shape: "scalar",
          },
        ],
      );
      expect(reads).toEqual(["a both"]);
    });
  });

  it("does not read or compute what a view leaves out", async () => {
    const reads: string[] = [];
    const execute: Execute = async (_id, _input, filters) => {
      const name = nameOf(filters);
      reads.push(name);
      return name === "b"
        ? { ok: false, error: { kind: "query-cost-exceeded", cost: 1 } }
        : pageOf(name, 2, undefined);
    };
    const fixture = card(["a", "b"], ["a"]);
    const visible = await readCard(fixture, execute, { visibleOnly: true });
    expect(reads).toEqual(["a"]);
    expect(visible).toMatchObject({ status: "ok", queriesExecuted: 1 });
    expect(visible.datasets.map(({ id }) => id)).toEqual(["a", "sorted-a"]);
    // An editor still sees the unused query and why it fails.
    const complete = await readCard(fixture, execute);
    expect(reads.slice(1).sort()).toEqual(["a", "b"]);
    expect(complete.status).toBe("partial");
    expect(
      complete.datasets.filter(({ id }) => ["a", "sorted-a"].includes(id)),
    ).toEqual(visible.datasets);
  });
});
