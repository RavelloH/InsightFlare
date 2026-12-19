// @vitest-environment node
import { describe, expect, it } from "vitest";

import { dashboardConfigV2Schema } from "@/lib/custom-dashboards/contract/config-v2";
import type { VisualIssue } from "@/lib/custom-dashboards/contract/visualization-v2";
import { canvasConfigProblem } from "@/lib/custom-dashboards/server/dashboards";

const trend = {
  id: "trend",
  kind: "fixed",
  definitionId: "traffic.views",
  shape: "time-series",
  source: { type: "site", siteId: "site" },
  context: { filterMode: "inherit" },
};

function config(card: Record<string, unknown>) {
  return dashboardConfigV2Schema.parse({
    version: 2,
    defaults: {},
    layout: { baseColumns: 6, items: [{ cardId: "card", size: "fat" }] },
    cards: [
      { id: "card", title: "", queries: [trend], transforms: [], ...card },
    ],
  });
}

const line = (value: { datasetId: string; fieldId: string }) => ({
  mode: "preset",
  presetId: "line",
  presetVersion: 1,
  bindings: { time: [{ datasetId: "trend", fieldId: "time" }], value: [value] },
});

describe("saving a Canvas card checks its field mappings statically", () => {
  it("rejects a preset mapped to a field its data will not have", () => {
    const issues: VisualIssue[] = [];
    expect(
      canvasConfigProblem(
        config({
          visualization: line({ datasetId: "trend", fieldId: "nope" }),
        }),
        undefined,
        { visualIssues: issues },
      ),
    ).toBe("dashboard_incomplete_card");
    expect(issues).toEqual([
      expect.objectContaining({
        path: ["cards", 0, "visualization", "bindings", "value", 0],
        code: "FIELD_UNKNOWN",
      }),
    ]);
  });

  it("accepts mappings to fixed fields and to transform outputs", () => {
    expect(
      canvasConfigProblem(
        config({
          visualization: line({ datasetId: "trend", fieldId: "value" }),
        }),
      ),
    ).toBeNull();
    expect(
      canvasConfigProblem(
        config({
          transforms: [
            {
              id: "running",
              kind: "window",
              inputs: ["trend"],
              params: {
                operation: "cumulativeSum",
                fieldId: "value",
                as: "total",
                partitionBy: [],
                order: [{ fieldId: "time", direction: "asc", absent: "last" }],
                warmup: "partial",
                gap: "availableOnly",
                ties: "ordinal",
              },
            },
          ],
          visualization: {
            ...line({ datasetId: "running", fieldId: "total" }),
            bindings: {
              time: [{ datasetId: "running", fieldId: "time" }],
              value: [{ datasetId: "running", fieldId: "total" }],
            },
          },
        }),
      ),
    ).toBeNull();
  });
});
