// @vitest-environment node
import { describe, expect, it } from "vitest";

import { showcaseCardCases } from "@/components/dashboard/custom-dashboards/__tests__/canvas-showcase-cases";
import type { DatasetColumn } from "@/lib/analytics/dataset";
import { inferCanvasCardSchema } from "@/lib/custom-dashboards/query/canvas-card-schema";
import { readDemoCanvasCardData } from "@/lib/demo/runtime/canvas-card-data";

const NOW = Date.parse("2026-12-16T16:00:00Z");

const shape = (column: DatasetColumn) => ({
  id: column.id,
  role: column.role,
  type: column.type,
  unit: column.unit,
  additivity: column.additivity,
  semanticType: column.semanticType,
  dimensionIdentity: column.dimensionIdentity ?? null,
});

describe("static card schema", () => {
  it("matches the columns every showcase card actually reads", async () => {
    const mismatches: Record<string, unknown> = {};
    let compared = 0;
    for (const item of showcaseCardCases()) {
      const schema = inferCanvasCardSchema(item.card);
      const read = await readDemoCanvasCardData({
        config: item.config,
        card: item.card,
        nowMs: NOW,
      });
      for (const dataset of read.datasets) {
        const inferred = schema.get(dataset.id);
        if (!inferred) {
          mismatches[`${item.id}/${dataset.id}`] = "not inferred";
          continue;
        }
        if (inferred.status === "error") {
          mismatches[`${item.id}/${dataset.id}`] =
            `inferred error ${inferred.code}: ${inferred.message}`;
          continue;
        }
        const actual = dataset.columns.map(shape);
        const expected = inferred.columns.map(shape);
        if (inferred.status === "dynamic") {
          // Every certain column is there; the rest come from the data.
          const missing = expected.filter(
            (column) =>
              !actual.some(
                (other) => JSON.stringify(other) === JSON.stringify(column),
              ),
          );
          if (missing.length)
            mismatches[`${item.id}/${dataset.id}`] = { missing };
          compared++;
          continue;
        }
        if (inferred.kind !== dataset.kind)
          mismatches[`${item.id}/${dataset.id}`] = {
            kind: [inferred.kind, dataset.kind],
          };
        else if (JSON.stringify(actual) !== JSON.stringify(expected))
          mismatches[`${item.id}/${dataset.id}`] = { expected, actual };
        compared++;
      }
    }
    expect(compared).toBeGreaterThan(100);
    expect(mismatches).toEqual({});
  }, 300_000);
});
