// @vitest-environment node
import { describe, expect, it } from "vitest";

import { showcaseCardCases } from "@/components/dashboard/custom-dashboards/__tests__/canvas-showcase-cases";
import type { DatasetColumn } from "@/lib/analytics/dataset";
import {
  applyPrivateCanvasVisitProject,
  buildPrivateCanvasVisitCard,
  privateCanvasIndependentVisitMetric,
  privateCanvasPreviewCardSchema,
  privateCanvasVisitProjectState,
} from "@/lib/custom-dashboards/contract/config-v2";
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
  it("infers a transparent named scoped Views Project without widening the Visitors shape", () => {
    const source = { type: "sites", siteIds: ["a", "b"] } as const;
    const card = buildPrivateCanvasVisitCard("card", "", {
      ...source,
      siteIds: [...source.siteIds],
    });
    const visitors = buildPrivateCanvasVisitCard(
      "visitor",
      "",
      { ...source, siteIds: [...source.siteIds] },
      "visitors",
    );
    if (!card || !visitors) throw new Error("Expected authored base cards");
    const spec = {
      id: "projection",
      as: "projected-views",
      label: "Reviewed visits",
    };
    const projected = applyPrivateCanvasVisitProject(card, spec);
    if (!projected) throw new Error("Expected the closed authoring projection");
    const plan = inferCanvasCardSchema(projected);
    expect(plan.get(spec.id)).toMatchObject({
      status: "known",
      kind: "table",
      columns: [
        { id: spec.as, label: spec.label, type: "integer", role: "measure" },
      ],
    });
    expect(privateCanvasIndependentVisitMetric(projected)).toBe("views");
    expect(privateCanvasVisitProjectState(projected)).toEqual({
      queryId: "visit-views",
      project: spec,
    });
    expect(applyPrivateCanvasVisitProject(projected, null)).toEqual(card);
    expect(applyPrivateCanvasVisitProject(visitors, spec)).toBe(null);
    expect(privateCanvasIndependentVisitMetric(visitors)).toBe("visitors");
    expect(
      privateCanvasPreviewCardSchema.safeParse({
        ...visitors,
        transforms: [
          {
            id: spec.id,
            kind: "project",
            inputs: ["visit-visitors"],
            params: {
              fields: [
                {
                  fieldId: "visitors",
                  as: "projected-visitors",
                  label: "Named visitors",
                },
              ],
            },
          },
        ],
        visualization: {
          ...visitors.visualization,
          bindings: {
            value: [{ datasetId: spec.id, fieldId: "projected-visitors" }],
          },
        },
      }).success,
    ).toBe(false);
  });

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
