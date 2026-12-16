import { describe, expect, it } from "vitest";

import { dashboardCardV2Schema } from "@/lib/custom-dashboards/contract/config-v2";
import { editLegacyCanvasFormula } from "@/lib/custom-dashboards/editor/legacy-formula-draft";

const card = dashboardCardV2Schema.parse({
  id: "legacy",
  queries: ["first", "second"].map((id) => ({
    id,
    kind: "fixed",
    definitionId: "traffic.views",
    shape: "scalar",
    source: { type: "site", siteId: id },
    context: { filterMode: "independent", filterDsl: 'geo.country eq "US"' },
  })),
  transforms: [
    {
      id: "formula",
      kind: "formula",
      inputs: ["first", "second"],
      params: {
        dialect: "legacy-af",
        outputs: [
          {
            fieldId: "value",
            expression: "A/B",
            variables: [
              { name: "A", ref: { datasetId: "first", fieldId: "value" } },
              { name: "B", ref: { datasetId: "second", fieldId: "value" } },
            ],
          },
        ],
      },
    },
  ],
  visualization: {
    mode: "preset",
    presetId: "metric",
    presetVersion: 1,
    bindings: { value: [{ datasetId: "formula", fieldId: "value" }] },
  },
});

describe("migrated quick A–F editing", () => {
  it("preserves existing authorized operands, source/query IDs, and visualization while changing only the exact expression", () => {
    const result = editLegacyCanvasFormula(card, "formula", " (a - 1) / B ");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.card.queries).toBe(card.queries);
    expect(result.card.visualization).toBe(card.visualization);
    expect(result.card.transforms[0]).toMatchObject({
      id: "formula",
      inputs: ["first", "second"],
      params: {
        dialect: "legacy-af",
        outputs: [
          {
            fieldId: "value",
            expression: " (a - 1) / B ",
            variables: [
              { name: "A", ref: { datasetId: "first", fieldId: "value" } },
              { name: "B", ref: { datasetId: "second", fieldId: "value" } },
            ],
          },
        ],
      },
    });
    expect(editLegacyCanvasFormula(card, "formula", "A").ok).toBe(true);
  });

  it("fails closed for invalid, constant-only, missing or newly unbound operands", () => {
    expect(editLegacyCanvasFormula(card, "formula", "A + C")).toEqual({
      ok: false,
      reason: "unbound-operand",
      operand: "C",
    });
    expect(editLegacyCanvasFormula(card, "formula", "42")).toEqual({
      ok: false,
      reason: "invalid-expression",
    });
    expect(editLegacyCanvasFormula(card, "formula", "A + (")).toEqual({
      ok: false,
      reason: "invalid-expression",
    });
    expect(editLegacyCanvasFormula(card, "unknown", "A")).toEqual({
      ok: false,
      reason: "not-legacy-formula",
    });
  });
});
