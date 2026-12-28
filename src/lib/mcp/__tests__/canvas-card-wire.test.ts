import { describe, expect, it } from "vitest";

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
    expect(
      boundedMcpCanvasCardReceipt(
        compact,
        serializedUtf8ByteLength(response) - 1,
      ),
    ).toBeNull();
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
