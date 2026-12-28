import { describe, expect, it } from "vitest";

import { type DatasetValue, datasetValue } from "@/lib/analytics/dataset";
import { serializedUtf8ByteLength } from "@/lib/api-v1/application/request-budget";
import { adaptFixedDataset } from "@/lib/custom-dashboards/query/canvas-fixed-dataset";
import type { CanvasCardRead } from "@/lib/custom-dashboards/server/card-data";
import {
  boundedMcpCanvasCardReceipt,
  compactMcpCanvasCardResource,
} from "@/lib/mcp/canvas-card-wire";

const limit = 65_536 - 1024;
const matrix = adaptFixedDataset("q1", {
  definitionId: "traffic.views",
  shape: "matrix",
  status: "ok",
  meta: { source: "raw" },
  dayIndex: "monday=0",
  cells: Array.from({ length: 168 }, (_, index) => ({
    day: Math.floor(index / 24),
    hour: index % 24,
    value: index * 19,
  })),
});
const base: CanvasCardRead = {
  cardId: "matrix",
  status: "ok",
  queryLimit: 8,
  queriesExecuted: 1,
  queries: [{ queryId: "q1", status: "ok", current: matrix }],
  datasets: [matrix],
  referenceDatasets: [],
  transformIssues: [],
};

describe("MCP Canvas-only bounded typed dataset results", () => {
  it("retains each typed matrix cell exactly once in structured JSON with a bounded text receipt", () => {
    const compact = compactMcpCanvasCardResource({ data: base, version: "2" });
    expect(compact.data).toMatchObject({
      datasetEncoding: "typed-dataset-refs-v1",
      queries: [{ queryId: "q1", status: "ok", datasetId: "q1" }],
    });
    expect(compact.data.queries[0]).not.toHaveProperty("current");
    expect(compact.data.datasets).toEqual(base.datasets);
    expect(compact.data.datasets[0]?.rows).toHaveLength(168);
    expect(base.queries[0]).toHaveProperty("current", matrix);
    const response = boundedMcpCanvasCardReceipt(compact, limit);
    // Only worth sending when the escaped text is what exceeds the budget.
    expect(serializedUtf8ByteLength(response)).toBeLessThan(
      serializedUtf8ByteLength({
        content: [{ type: "text", text: JSON.stringify(compact) }],
      }),
    );
    expect(response?.structuredContent).toBe(compact);
    expect(JSON.parse(response!.content[0]!.text)).toEqual({
      type: "canvas_card_data_reference",
      datasetEncoding: "typed-dataset-refs-v1",
      cardId: "matrix",
      status: "ok",
      dataAt: "structuredContent.data",
    });
    expect(serializedUtf8ByteLength(response)).toBeLessThanOrEqual(limit);
    // One byte less keeps the card and leaves out the rows that do not fit.
    const cut = serializedUtf8ByteLength(response) - 1;
    const partial = boundedMcpCanvasCardReceipt(compact, cut);
    const { data } = partial!.structuredContent as unknown as typeof compact;
    const kept = data.datasets[0]!.rows.length;
    expect(kept).toBeGreaterThan(100);
    expect(data.status).toBe("partial");
    expect(data.datasets[0]!.rows).toEqual(matrix.rows.slice(0, kept));
    expect(data.datasets[0]!.metadata).toMatchObject({
      completeness: "partial",
      truncated: true,
      rowsOmitted: 168 - kept,
    });
    expect(JSON.parse(partial!.content[0]!.text)).toMatchObject({
      status: "partial",
    });
    expect(serializedUtf8ByteLength(partial)).toBeLessThanOrEqual(cut);
    expect(compact.data.datasets[0]?.rows).toHaveLength(168);
    expect(boundedMcpCanvasCardReceipt(compact, 500)).toBeNull();
  });

  /** Row `index` of a table has the key that `keyOf` gives it. */
  const table = (
    keyOf: (index: number) => readonly DatasetValue[],
    parentKeys = 1,
    type = "string",
  ) => {
    const rows = Array.from({ length: 300 }, (_, index) => ({
      key: keyOf(index),
      values: { views: datasetValue(1_000 - index) },
    }));
    const statistics = new Map(
      rows.map(({ key }) => {
        const parent = JSON.stringify(key.slice(0, parentKeys));
        return [parent, { key: parent, statistics: { samples: 7 } }];
      }),
    );
    return {
      ...matrix,
      columns: [{ ...matrix.columns[0]!, type }],
      rows,
      metadata: {
        ...matrix.metadata,
        provider: { statistics: [...statistics.values()] },
      },
    } as unknown as typeof matrix;
  };
  const page = (index: number) => [datasetValue(`/page-${index}`)];
  /** The keys of the rows and of the samples in both tables, cut to size. */
  const cut = (current: typeof matrix, reference: typeof matrix) => {
    const compact = compactMcpCanvasCardResource({
      data: {
        ...base,
        queries: [{ queryId: "q1", status: "ok" as const, current, reference }],
        datasets: [current],
        referenceDatasets: [reference],
      },
    });
    const result = boundedMcpCanvasCardReceipt(compact, 20_000);
    const size = serializedUtf8ByteLength(result);
    expect(size).toBeLessThanOrEqual(20_000);
    expect(size).toBeGreaterThan(17_000);
    const { data } = result!.structuredContent as unknown as typeof compact;
    return [data.datasets, data.referenceDatasets].map(([dataset]) => {
      const { statistics } = dataset!.metadata.provider as {
        statistics: { key: string }[];
      };
      return {
        rows: dataset!.rows.map(({ key }) => JSON.stringify(key)),
        samples: statistics.map(({ key }) => key),
      };
    });
  };
  const keys = (count: number, keyOf: typeof page) =>
    Array.from({ length: count }, (_, index) => JSON.stringify(keyOf(index)));

  it("keeps the reference rows and samples of the rows that fit", () => {
    // The reference ranks the same pages the other way around.
    const [current, reference] = cut(
      table(page),
      table((index) => page(299 - index)),
    );
    expect(current!.rows).toEqual(keys(current!.rows.length, page));
    for (const side of [current!, reference!]) {
      expect(new Set(side.rows)).toEqual(new Set(current!.rows));
      expect(new Set(side.samples)).toEqual(new Set(current!.rows));
    }
  });

  it("leaves out reference categories that match no row", () => {
    const [current, reference] = cut(
      table(page),
      table((index) => page(500 + index)),
    );
    expect(current!.rows.length).toBeGreaterThan(20);
    expect(reference).toEqual({ rows: [], samples: [] });
  });

  it("pairs the periods of a time chart by position", () => {
    const day = (index: number) => [datasetValue(index * 86_400_000)];
    const before = (index: number) => [datasetValue(-index * 86_400_000)];
    const [current, reference] = cut(
      table(day, 1, "instant"),
      table(before, 1, "instant"),
    );
    const count = current!.rows.length;
    expect(current!.rows).toEqual(keys(count, day));
    expect(reference!.rows).toEqual(keys(count, before));
  });

  it("keeps the samples of the groups whose bins fit", () => {
    const bin = (index: number) => [
      ...page(Math.floor(index / 10)),
      datasetValue(index % 10),
    ];
    const [current] = cut(table(bin), table(bin));
    const count = current!.rows.length;
    expect(current!.rows).toEqual(keys(count, bin));
    expect(current!.samples).toEqual(keys(Math.ceil(count / 10), page));
  });

  it("says that an overloaded query can be repeated", () => {
    const query = { queryId: "q1", status: "error" as const };
    const read = (code: string) =>
      compactMcpCanvasCardResource({
        data: { ...base, queries: [{ ...query, code }] },
      }).data.queries[0];
    expect(read("temporarily_unavailable")).toHaveProperty("retryable", true);
    expect(read("capability-denied")).not.toHaveProperty("retryable");
  });

  it("keeps current/reference identities separate and does not rewrite failures or derived tables", () => {
    const reference = {
      ...matrix,
      rows: matrix.rows.slice(1, 4),
      metadata: { ...matrix.metadata, completeness: "partial" as const },
    };
    const derived = { ...matrix, id: "switch", rows: [] };
    const error = {
      queryId: "private-query",
      status: "error" as const,
      code: "capability-denied",
    };
    const payload = {
      version: "r7",
      definition: { id: "report", title: "真实看板" },
      data: {
        ...base,
        status: "partial" as const,
        queries: [
          {
            queryId: "q1",
            status: "partial" as const,
            current: matrix,
            reference,
            referenceReason: "timeout",
            continuationReason: "query_budget_exceeded",
          },
          error,
        ],
        datasets: [matrix, derived],
        referenceDatasets: [reference],
      },
    };
    const compact = compactMcpCanvasCardResource(payload);
    expect(compact.version).toBe("r7");
    expect(compact.definition).toBe(payload.definition);
    expect(compact.data.datasets).toBe(payload.data.datasets);
    expect(compact.data.referenceDatasets).toBe(payload.data.referenceDatasets);
    expect(compact.data.queries).toEqual([
      {
        queryId: "q1",
        status: "partial",
        datasetId: "q1",
        referenceDatasetId: "q1",
        referenceReason: "timeout",
        continuationReason: "query_budget_exceeded",
      },
      error,
    ]);
    // A new serialized copy, and other structural lookalikes, cannot opt in.
    expect(boundedMcpCanvasCardReceipt({ ...compact }, 1_000_000)).toBeNull();
    expect(boundedMcpCanvasCardReceipt(payload, 1_000_000)).toBeNull();
    expect(boundedMcpCanvasCardReceipt(null, 1_000_000)).toBeNull();
    expect(boundedMcpCanvasCardReceipt(compact, limit)).toBeTruthy();
  });
});
