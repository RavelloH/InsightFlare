import { describe, expect, it } from "vitest";

import { filterFromCanvasMark } from "@/components/dashboard/custom-dashboards/canvas-selection-client";
import type { TypedDataset } from "@/lib/analytics/dataset";
import { dashboardCardV2Schema } from "@/lib/custom-dashboards/contract/config-v2";
import {
  FILTER_DOCUMENT_VERSION,
  formatFilterDsl,
} from "@/lib/filter-contract";

const base = { version: FILTER_DOCUMENT_VERSION, root: null } as const;
const path = { kind: "value", value: "/trusted" } as const;
const card = dashboardCardV2Schema.parse({
  id: "card",
  queries: [
    {
      kind: "explore",
      id: "report",
      source: { type: "site", siteId: "site" },
      context: { filterMode: "inherit" },
      definition: {
        source: "visit",
        grain: "visit",
        dimensions: [{ id: "p", field: { kind: "visit", field: "pathname" } }],
        measures: [{ id: "v", operation: "metric", metric: "views" }],
      },
    },
  ],
  transforms: [],
  visualization: {
    mode: "preset",
    presetId: "category-bar",
    presetVersion: 1,
    bindings: {
      category: [{ datasetId: "report", fieldId: "p" }],
      value: [{ datasetId: "report", fieldId: "v" }],
    },
  },
});
const dataset: TypedDataset = {
  kind: "table",
  id: "report",
  columns: [
    {
      id: "p",
      role: "dimension",
      type: "string",
      label: "path",
      unit: null,
      nullable: false,
      aggregation: null,
      semanticType: null,
      additivity: "unknown",
      dimensionIdentity: '["visit","pathname"]',
    },
  ],
  rows: [{ key: [path], values: { p: path } }],
  metadata: {
    factSource: "visit",
    precision: "exact",
    provenance: "raw",
    completeness: "complete",
  },
};

describe("Canvas mark filter adapter", () => {
  const selection = {
    kind: "category",
    field: { datasetId: "report", fieldId: "p" },
    values: [path],
  } as const;
  it("uses the canonical typed path from an actual authorized source row", () => {
    const result = filterFromCanvasMark(selection, card, [dataset], base);
    expect(result?.scope).toBe("canvas-inherited");
    expect(result?.lifetime).toBe("temporary");
    expect(result && formatFilterDsl(result.filter)).toContain(
      'page.path eq "/trusted"',
    );
  });

  it("rejects forged or incomplete mark identities, including computed labels", () => {
    expect(
      filterFromCanvasMark(
        { ...selection, values: [{ kind: "value", value: "other" }] },
        card,
        [dataset],
        base,
      ),
    ).toBeNull();
    expect(
      filterFromCanvasMark(
        selection,
        card,
        [
          {
            ...dataset,
            metadata: { ...dataset.metadata, completeness: "partial" },
          },
        ],
        base,
      ),
    ).toBeNull();
    expect(
      filterFromCanvasMark(
        selection,
        card,
        [
          {
            ...dataset,
            metadata: { ...dataset.metadata, provenance: "derived" },
          },
        ],
        base,
      ),
    ).toBeNull();
  });

  it("does not change independently filtered cards", () => {
    const ownQuery = card.queries[0]!;
    const own = {
      ...card,
      queries: [
        {
          ...ownQuery,
          context: { ...ownQuery.context, filterMode: "independent" as const },
        },
      ],
    };
    expect(filterFromCanvasMark(selection, own, [dataset], base)).toBeNull();
  });
});
