// @vitest-environment node
import { describe, expect, it, vi } from "vitest";

import { showcaseCardCases } from "@/components/dashboard/custom-dashboards/__tests__/canvas-showcase-cases";
import * as canvasRuntime from "@/lib/analytics/canvas-transforms";
import { type DatasetColumn, datasetValue } from "@/lib/analytics/dataset";
import {
  applyPrivateCanvasVisitProject,
  buildPrivateCanvasVisitCard,
  dashboardCardV2Schema,
  privateCanvasIndependentVisitMetric,
  privateCanvasPreviewCardSchema,
  privateCanvasVisitProjectState,
} from "@/lib/custom-dashboards/contract/config-v2";
import {
  canvasSchemaResolvers,
  compileInternalCanvasDemand,
  compileScopedVisitAlignment,
  inferCanvasCardSchema,
} from "@/lib/custom-dashboards/query/canvas-card-schema";
import { adaptFixedDataset } from "@/lib/custom-dashboards/query/canvas-fixed-dataset";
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

const reportWindow = { fromMs: NOW - 3_600_000, toMs: NOW, timeZone: "UTC" };

function scopedAlignmentCard() {
  const team = buildPrivateCanvasVisitCard("scoped", "Separate totals", {
    type: "team",
    teamId: "tenant",
  });
  const subset = buildPrivateCanvasVisitCard("chosen", "", {
    type: "sites",
    siteIds: ["s1", "s2"],
  });
  if (!team || !subset) throw new Error("Expected two allowed Views shapes");
  return privateCanvasPreviewCardSchema.parse({
    ...team,
    queries: [team.queries[0], { ...subset.queries[0], id: "chosen-views" }],
    transforms: [
      {
        id: "named-team",
        kind: "project",
        inputs: ["visit-views"],
        params: {
          fields: [{ fieldId: "views", as: "team-views", label: "Team Views" }],
        },
      },
      {
        id: "aligned",
        kind: "align",
        inputs: ["named-team", "chosen-views"],
        params: {
          mode: "inner",
          broadcast: "right",
          keys: [],
          matchAbsent: "never",
          rightFields: [{ fieldId: "views", as: "chosen-views" }],
        },
      },
    ],
    visualization: {
      mode: "preset",
      presetId: "metric-list",
      presetVersion: 1,
      bindings: {
        values: [
          { datasetId: "aligned", fieldId: "team-views" },
          { datasetId: "aligned", fieldId: "chosen-views" },
        ],
      },
    },
  });
}

describe("static card schema", () => {
  it("binds previous formula results to the formula dataset, never to unrelated same-spelling leaf fields", () => {
    const query = {
      id: "totals",
      kind: "fixed",
      definitionId: "traffic.views",
      shape: "scalar",
      source: { type: "site", siteId: "s1" },
      context: { filterMode: "inherit", scopePreference: "auto" },
    };
    const make = (datasetId: string) =>
      dashboardCardV2Schema.parse({
        ...scopedAlignmentCard(),
        queries: [query],
        transforms: [
          {
            id: "calc",
            kind: "formula",
            inputs: ["totals"],
            params: {
              dialect: "expr-v1",
              outputs: [
                {
                  fieldId: "derived",
                  expression: "x",
                  variables: [
                    {
                      name: "x",
                      ref: { datasetId: "totals", fieldId: "value" },
                    },
                  ],
                },
                {
                  fieldId: "again",
                  expression: "x",
                  variables: [
                    { name: "x", ref: { datasetId, fieldId: "derived" } },
                  ],
                },
              ],
            },
          },
        ],
        visualization: {
          mode: "preset",
          presetId: "table",
          presetVersion: 1,
          bindings: {},
        },
      });
    const input = adaptFixedDataset("totals", {
      definitionId: "traffic.views",
      shape: "scalar",
      status: "ok",
      value: 9,
    });
    const right = make("calc"),
      wrong = make("totals");
    expect(inferCanvasCardSchema(right).get("calc")?.status).toBe("known");
    const result = canvasRuntime.executeCanvasTransforms(
      [input],
      right.transforms,
    );
    if (!result.ok) throw Error(JSON.stringify(result.issue));
    expect(result.datasets.get("calc")?.rows[0]?.values.again).toEqual({
      kind: "value",
      value: 9,
    });
    const issue = {
      code: "unknown_field",
      path: [
        "transforms",
        0,
        "params",
        "outputs",
        1,
        "variables",
        0,
        "ref",
        "fieldId",
      ],
    };
    expect(inferCanvasCardSchema(wrong).get("calc")).toMatchObject({
      status: "error",
      ...issue,
    });
    expect(
      canvasRuntime.executeCanvasTransforms([input], wrong.transforms),
    ).toMatchObject({ ok: false, issue });
  });

  it("honors report-window absence, zero denominator and growth as different values in a composed card", () => {
    const card = dashboardCardV2Schema.parse({
      ...scopedAlignmentCard(),
      queries: [
        {
          id: "trend",
          kind: "fixed",
          definitionId: "traffic.views",
          shape: "time-series",
          source: { type: "site", siteId: "s1" },
          context: { filterMode: "inherit", scopePreference: "auto" },
        },
      ],
      transforms: [
        {
          id: "growth",
          kind: "window",
          inputs: ["trend"],
          params: {
            operation: "rateOfChange",
            fieldId: "value",
            as: "rate",
            partitionBy: [],
            order: [{ fieldId: "time", direction: "asc", absent: "last" }],
          },
        },
        {
          id: "flags",
          kind: "formula",
          inputs: ["growth"],
          params: {
            dialect: "expr-v1",
            outputs: [
              ["firstBucket", "isMissing(x)"],
              ["zeroBase", "isNull(x)"],
            ].map(([fieldId, expression]) => ({
              fieldId,
              expression,
              variables: [
                { name: "x", ref: { datasetId: "growth", fieldId: "rate" } },
              ],
            })),
          },
        },
      ],
      visualization: {
        mode: "preset",
        presetId: "table",
        presetVersion: 1,
        bindings: {},
      },
    });
    const stepMs = 3_600_000;
    const input = adaptFixedDataset("trend", {
      definitionId: "traffic.views",
      shape: "time-series",
      status: "ok",
      meta: { interval: "hour", approximateVisitors: false, source: "raw" },
      range: {
        from: new Date(NOW).toISOString(),
        to: new Date(NOW + 3 * stepMs).toISOString(),
        timeZone: "UTC",
      },
      // Intentionally unordered provider points; the window orders, not the test.
      points: [
        { timestampMs: NOW + 2 * stepMs, value: 6 },
        { timestampMs: NOW, value: 0 },
        { timestampMs: NOW + stepMs, value: 4 },
      ],
    });
    const planned = inferCanvasCardSchema(card);
    const materialized = canvasRuntime.executeCanvasTransforms(
      [input],
      card.transforms,
    );
    if (!materialized.ok) throw Error(JSON.stringify(materialized.issue));
    expect(materialized.issues).toEqual([]);
    for (const id of ["growth", "flags"]) {
      const data = materialized.datasets.get(id),
        spec = planned.get(id);
      if (data?.kind !== "table" || spec?.status !== "known")
        throw Error("Expected table " + id);
      expect(spec.columns).toEqual(data.columns);
      // The hour interval was returned by the provider; no declared fixed
      // interval on the card authorizes the preflight to guess that grain.
      expect(spec.grain).toBeUndefined();
      expect(data.metadata).toMatchObject({
        grain: "hour",
        precision: "exact",
        completeness: "complete",
      });
    }
    const data = materialized.datasets.get("flags")!;
    expect(data.columns.find((c) => c.id === "rate")).toMatchObject({
      type: "number",
      unit: "ratio",
      nullable: true,
      additivity: "non-additive",
    });
    for (const id of ["firstBucket", "zeroBase"])
      expect(data.columns.find((c) => c.id === id)).toMatchObject({
        type: "boolean",
        unit: null,
      });
    expect(
      data.rows.map(({ values }) => [
        values.time,
        values.rate,
        values.firstBucket,
        values.zeroBase,
      ]),
    ).toEqual([
      [
        { kind: "value", value: NOW },
        { kind: "missing" },
        { kind: "value", value: true },
        { kind: "value", value: false },
      ],
      [
        { kind: "value", value: NOW + stepMs },
        { kind: "null" },
        { kind: "value", value: false },
        { kind: "value", value: true },
      ],
      [
        { kind: "value", value: NOW + 2 * stepMs },
        { kind: "value", value: 0.5 },
        { kind: "value", value: false },
        { kind: "value", value: false },
      ],
    ]);
  });

  it("declares each exact Cast once from input metadata; cells still need runtime checks", () => {
    const context = { filterMode: "inherit", scopePreference: "auto" };
    const site = { type: "site", siteId: "s1" };
    const leaf = {
      kind: "fixed",
      source: site,
      context,
      definitionId: "traffic.views",
    };
    const make = (
      id: string,
      input: string,
      fieldId: string,
      as: string,
      mode: string,
    ) => ({ id, kind: "cast", inputs: [input], params: { fieldId, as, mode } });
    const card = dashboardCardV2Schema.parse({
      ...scopedAlignmentCard(),
      queries: [
        { ...leaf, id: "trend", shape: "time-series" },
        {
          ...leaf,
          id: "category",
          shape: "category-series",
          semanticParams: { dimension: "geo.country" },
        },
      ],
      transforms: [
        make("iso", "trend", "time", "utc", "epoch-ms-to-utc"),
        make("epoch", "iso", "utc", "epoch", "utc-to-epoch-ms"),
        make("int", "category", "category", "as-int", "text-to-integer"),
        make("text", "int", "as-int", "as-text", "integer-to-text"),
        make("bad-type", "trend", "time", "wrong", "integer-to-text"),
        make("duplicate", "trend", "time", "time", "epoch-ms-to-utc"),
        make("unknown", "trend", "gone", "out", "epoch-ms-to-utc"),
        {
          id: "wide",
          kind: "pivot",
          inputs: ["category"],
          params: {
            rowFields: ["label"],
            columnField: "category",
            measures: ["value"],
          },
        },
        make(
          "late",
          "wide",
          "p-0123456789abcdef",
          "as-text",
          "integer-to-text",
        ),
      ],
      visualization: {
        mode: "preset",
        presetId: "table",
        presetVersion: 1,
        bindings: {},
      },
    });
    const schemas = inferCanvasCardSchema(card),
      field = canvasSchemaResolvers(schemas).field;
    for (const [datasetId, fieldId, type, unit] of [
      ["iso", "utc", "string", "iso-utc-ms"],
      ["epoch", "epoch", "instant", "epoch-ms"],
      ["int", "as-int", "integer", null],
      ["text", "as-text", "string", null],
    ] as const) {
      expect(schemas.get(datasetId)?.status).toBe("known");
      expect(field({ datasetId, fieldId })).toMatchObject({
        id: fieldId,
        type,
        unit,
        role: "dimension",
        nullable: false,
        aggregation: null,
      });
    }
    for (const [id, index, code, param] of [
      ["bad-type", 4, "incompatible_keys", "fieldId"],
      ["duplicate", 5, "duplicate_field", "as"],
      ["unknown", 6, "unknown_field", "fieldId"],
    ] as const)
      expect(schemas.get(id)).toMatchObject({
        status: "error",
        code,
        path: ["transforms", index, "params", param],
      });
    expect(schemas.get("late")).toMatchObject({
      status: "dynamic",
      columns: [{ id: "label" }],
    });
    expect(field({ datasetId: "late", fieldId: "as-text" })).toEqual({
      type: "unknown",
    });
    expect(field({ datasetId: "late", fieldId: "typo" })).toBeUndefined();
  });

  it("infers existing operators from declarations, without executing an empty dataset or claiming row-level evidence", () => {
    const execute = vi
      .spyOn(canvasRuntime, "executeCanvasTransforms")
      .mockImplementation(() => {
        throw new Error("Schema inference attempted to materialize rows");
      });
    try {
      const base = scopedAlignmentCard();
      const scalar = inferCanvasCardSchema(base);
      expect(scalar.get("aligned")).toMatchObject({
        status: "known",
        columns: [
          { id: "team-views", type: "integer" },
          { id: "chosen-views", type: "integer" },
        ],
      });
      const context = { filterMode: "inherit", scopePreference: "auto" };
      const card = dashboardCardV2Schema.parse({
        ...base,
        queries: [
          {
            id: "q",
            kind: "fixed",
            definitionId: "traffic.views",
            shape: "time-series",
            source: { type: "site", siteId: "s1" },
            context,
          },
        ],
        transforms: [
          {
            id: "share",
            kind: "normalize",
            inputs: ["q"],
            params: {
              method: "percentOfTotal",
              fieldId: "value",
              as: "rate",
              partitionBy: [],
            },
          },
          {
            id: "bad",
            kind: "project",
            inputs: ["q"],
            params: { fields: [{ fieldId: "typo" }] },
          },
          {
            id: "blocked",
            kind: "project",
            inputs: ["bad"],
            params: { fields: [{ fieldId: "typo" }] },
          },
          {
            id: "good",
            kind: "sort",
            inputs: ["q"],
            params: {
              order: [{ fieldId: "time", direction: "asc", absent: "last" }],
            },
          },
          {
            id: "bounded",
            kind: "sort",
            inputs: ["q"],
            params: {
              order: [{ fieldId: "value", direction: "desc", absent: "last" }],
              limit: 3,
            },
          },
          {
            id: "badOrder",
            kind: "sort",
            inputs: ["q"],
            params: {
              order: [{ fieldId: "typo", direction: "desc", absent: "last" }],
              limit: 3,
            },
          },
        ],
        visualization: {
          mode: "preset",
          presetId: "table",
          presetVersion: 1,
          bindings: {},
        },
      });
      const shapes = inferCanvasCardSchema(card);
      // Only the eventual facts can establish the denominator. Declaring
      // the column here neither rejects nor authorizes row evaluation.
      expect(shapes.get("share")).toMatchObject({
        status: "known",
        columns: [
          { id: "time" },
          { id: "value" },
          { id: "rate", nullable: true },
        ],
      });
      expect(shapes.get("bad")).toMatchObject({
        status: "error",
        code: "unknown_field",
        path: ["transforms", 1],
      });
      expect(shapes.get("blocked")).toMatchObject({
        status: "error",
        code: "input_unavailable",
        path: ["transforms", 2, "inputs"],
      });
      expect(shapes.get("good")).toMatchObject({
        status: "known",
        columns: [{ id: "time" }, { id: "value" }],
      });
      // Limit affects data coverage, never field declarations. No reads/empty execution.
      expect(shapes.get("bounded")).toMatchObject({
        status: "known",
        columns: [{ id: "time" }, { id: "value" }],
      });
      expect(shapes.get("badOrder")).toMatchObject({
        status: "error",
        code: "unknown_field",
        path: ["transforms", 5],
      });
      expect(execute).not.toHaveBeenCalled();
    } finally {
      execute.mockRestore();
    }
  });

  it("uses only the legacy formula's referenced source and inherits that source's grain", () => {
    const site = { type: "site", siteId: "s1" };
    const card = dashboardCardV2Schema.parse({
      ...scopedAlignmentCard(),
      queries: [
        {
          id: "visits",
          kind: "explore",
          source: site,
          context: { filterMode: "inherit", scopePreference: "auto" },
          definition: {
            source: "visit",
            dimensions: [],
            measures: [{ id: "views", operation: "metric", metric: "views" }],
          },
        },
      ],
      transforms: [
        {
          id: "unused",
          kind: "project",
          inputs: ["visits"],
          params: { fields: [{ fieldId: "gone" }] },
        },
        {
          id: "legacy",
          kind: "formula",
          inputs: ["unused", "visits"],
          params: {
            dialect: "legacy-af",
            outputs: [
              {
                fieldId: "out",
                expression: "A",
                variables: [
                  { name: "A", ref: { datasetId: "visits", fieldId: "views" } },
                  { name: "B", ref: { datasetId: "unused", fieldId: "gone" } },
                ],
              },
            ],
          },
        },
      ],
      visualization: {
        mode: "preset",
        presetId: "table",
        presetVersion: 1,
        bindings: {},
      },
    });
    const shapes = inferCanvasCardSchema(card),
      source = shapes.get("visits");
    if (source?.status !== "known" || !source.grain)
      throw new Error("Expected declared Visit grain");
    expect(shapes.get("unused")).toMatchObject({
      status: "error",
      code: "unknown_field",
    });
    expect(shapes.get("legacy")).toMatchObject({
      status: "known",
      grain: source.grain,
      columns: [{ id: "out", type: "number" }],
    });
  });

  it("defers a pivot-generated projection until the read, without admitting a typo or an unrelated alias", () => {
    const generated = "p-0123456789abcdef";
    const expression = (id: string, expression: string) => ({
      id,
      kind: "formula",
      inputs: ["wide"],
      params: {
        dialect: "expr-v1",
        outputs: [
          {
            fieldId: "derived",
            expression,
            variables: [
              { name: "x", ref: { datasetId: "wide", fieldId: generated } },
            ],
          },
        ],
      },
    });
    const card = dashboardCardV2Schema.parse({
      ...scopedAlignmentCard(),
      queries: [
        {
          id: "q",
          kind: "fixed",
          shape: "category-series",
          definitionId: "traffic.views",
          semanticParams: { dimension: "geo.country" },
          source: { type: "site", siteId: "s1" },
          context: { filterMode: "inherit", scopePreference: "auto" },
        },
      ],
      transforms: [
        {
          id: "wide",
          kind: "pivot",
          inputs: ["q"],
          params: {
            rowFields: ["label"],
            columnField: "category",
            measures: ["value"],
          },
        },
        {
          id: "renamed",
          kind: "project",
          inputs: ["wide"],
          params: {
            fields: [
              { fieldId: "label", as: "country" },
              { fieldId: generated, as: "candidate" },
            ],
          },
        },
        {
          id: "bad",
          kind: "project",
          inputs: ["wide"],
          params: {
            fields: [
              { fieldId: generated },
              { fieldId: "not-a-generated-key" },
            ],
          },
        },
        expression("malformed", "x + )"),
        expression("missing-variable", "x + typo"),
      ],
      visualization: {
        mode: "preset",
        presetId: "table",
        presetVersion: 1,
        bindings: {},
      },
    });
    const schemas = inferCanvasCardSchema(card);
    expect(schemas.get("wide")).toMatchObject({
      status: "dynamic",
      columns: [{ id: "label" }],
    });
    expect(schemas.get("renamed")).toMatchObject({
      status: "dynamic",
      columns: [{ id: "country" }],
    });
    expect(schemas.get("bad")).toMatchObject({
      status: "error",
      code: "unknown_field",
    });
    for (const [datasetId, index] of [
      ["malformed", 3],
      ["missing-variable", 4],
    ] as const)
      expect(schemas.get(datasetId)).toMatchObject({
        status: "error",
        code: "invalid_formula",
        path: ["transforms", index, "params", "outputs", 0, "expression"],
      });
    const resolve = canvasSchemaResolvers(schemas).field;
    expect(resolve({ datasetId: "renamed", fieldId: "candidate" })).toEqual({
      type: "unknown",
    });
    expect(resolve({ datasetId: "renamed", fieldId: "typo" })).toBeUndefined();
    expect(resolve({ datasetId: "wide", fieldId: "typo" })).toBeUndefined();
  });

  it("checks a user-selected Pivot field against real fixed rows before reshaping or ranking it", () => {
    const root = {
      id: "countries",
      kind: "fixed",
      definitionId: "traffic.views",
      shape: "category-series",
      semanticParams: { dimension: "geo.country" },
      source: { type: "site", siteId: "s1" },
      context: { filterMode: "inherit" },
    };
    const source = adaptFixedDataset(root.id, {
      definitionId: root.definitionId,
      shape: root.shape,
      status: "ok",
      series: {
        dimension: "geo.country",
        truncated: false,
        items: [
          { key: "DE", label: "Germany", value: 11 },
          { key: "US", label: "United States", value: 7 },
        ],
      },
    });
    const card = (transforms: readonly unknown[]) =>
      dashboardCardV2Schema.parse({
        id: "countries-report",
        queries: [root],
        transforms,
        visualization: {
          mode: "preset",
          presetId: "table",
          presetVersion: 1,
          bindings: {},
        },
      });
    const wide = {
      id: "wide",
      kind: "pivot",
      inputs: [root.id],
      params: {
        rowFields: ["label"],
        columnField: "category",
        measures: ["value"],
      },
    };
    const preview = canvasRuntime.executeCanvasTransforms(
      [source],
      card([wide]).transforms,
    );
    if (!preview.ok) throw new Error(JSON.stringify(preview.issue));
    const result = preview.datasets.get("wide");
    const us = result?.columns.find(
      (column) => column.label === "value / US",
    )?.id;
    const de = result?.columns.find(
      (column) => column.label === "value / DE",
    )?.id;
    if (!us || !de || us === de)
      throw new Error("Expected two materialized country fields");

    // Choose actual columns returned to the editor, not a plausible-looking hash.
    const valid = card([
      wide,
      {
        id: "tall",
        kind: "unpivot",
        inputs: ["wide"],
        params: {
          keyFields: ["label"],
          fields: [us, de],
          nameField: "countryField",
          valueField: "views",
        },
      },
      {
        id: "above",
        kind: "filter",
        inputs: ["tall"],
        params: {
          mode: "all",
          predicates: [{ fieldId: "views", operator: "gt", value: 8 }],
        },
      },
      {
        id: "total",
        kind: "group",
        inputs: ["above"],
        params: {
          keys: [],
          measures: [
            { as: "viewsAbove", operator: "sum", fieldId: "views" },
            { as: "rowCount", operator: "countRows" },
          ],
        },
      },
    ]);
    const actual = canvasRuntime.executeCanvasTransforms(
      [source],
      valid.transforms,
    );
    if (!actual.ok) throw new Error(JSON.stringify(actual.issue));
    const totals = actual.datasets.get("total"),
      above = actual.datasets.get("above");
    if (totals?.kind !== "table" || above?.kind !== "table")
      throw new Error("Expected tables");
    expect(above.rows.map((row) => row.values.label)).toEqual([
      datasetValue("Germany"),
    ]);
    expect(totals.rows.map((row) => row.values)).toEqual([
      {
        viewsAbove: datasetValue(11),
        rowCount: datasetValue(1),
      },
    ]);
    const staticSchema = inferCanvasCardSchema(valid);
    expect(staticSchema.get("total")).toMatchObject({
      status: "dynamic",
      columns: [totals.columns.find(({ id }) => id === "rowCount")],
      deferred: { generated: false, ids: ["viewsAbove"] },
    });
    expect(
      canvasSchemaResolvers(staticSchema).field({
        datasetId: "total",
        fieldId: "typo",
      }),
    ).toBeUndefined();

    // A deferred series ID cannot excuse a definitely non-numeric ranking weight.
    for (const [inputs, params, fieldPath] of [
      [["wide"], { seriesField: us, weightField: "label" }, ["weightField"]],
      [
        [root.id, "wide"],
        {
          seriesField: "category",
          weightField: "value",
          ranking: { seriesField: us, weightField: "label" },
        },
        ["ranking", "weightField"],
      ],
    ] as const) {
      const invalid = card([
        wide,
        {
          id: "rank",
          kind: "seriesSplit",
          inputs,
          params: {
            ...params,
            periodKeys: [],
            limit: 1,
            other: "off",
          },
        },
      ]);
      expect(
        canvasRuntime.executeCanvasTransforms([source], invalid.transforms),
      ).toMatchObject({
        ok: false,
        issue: { code: "unsupported_shape" },
      });
      expect(inferCanvasCardSchema(invalid).get("rank")).toMatchObject({
        status: "error",
        code: "unsupported_shape",
        path: ["transforms", 1, "params", ...fieldPath],
      });
    }
  });

  it("pinpoints missing Pivot row, category and measure fields only when the corresponding dataset is demanded", () => {
    const site = { type: "site", siteId: "s1" };
    const context = { filterMode: "inherit", scopePreference: "auto" };
    const leaf = {
      id: "breakdown",
      kind: "fixed",
      source: site,
      context,
      definitionId: "traffic.views",
      shape: "category-series",
      semanticParams: { dimension: "geo.country" },
    };
    const params = {
      rowFields: ["label"],
      columnField: "category",
      measures: ["value"],
    };
    const build = (change: {
      rowFields?: readonly string[];
      columnField?: string;
      measures?: readonly string[];
    }) =>
      dashboardCardV2Schema.parse({
        ...scopedAlignmentCard(),
        queries: [leaf],
        transforms: [
          {
            kind: "pivot",
            id: "wide",
            inputs: ["breakdown"],
            params: { ...params, ...change },
          },
        ],
        visualization: {
          mode: "preset",
          presetId: "table",
          presetVersion: 1,
          bindings: {},
        },
      });
    const raw = [{ datasetId: "breakdown", fieldId: "value" }];
    const root = [{ datasetId: "wide", fieldId: "label" }];
    expect(compileInternalCanvasDemand(build({}), root)).toMatchObject({
      ok: true,
      plan: { roots: [{ ref: root[0], availability: "known" }] },
    });
    for (const [change, suffix] of [
      [{ rowFields: ["label", "removed-path"] }, ["rowFields", 1]],
      [{ columnField: "removed-category" }, ["columnField"]],
      [{ measures: ["value", "removed-value"] }, ["measures", 1]],
    ] as const) {
      const card = build(change);
      expect(compileInternalCanvasDemand(card, raw)).toMatchObject({
        ok: true,
        plan: { transforms: [] },
      });
      expect(compileInternalCanvasDemand(card, root)).toMatchObject({
        ok: false,
        issue: {
          code: "unknown_field",
          path: ["transforms", 0, "params", ...suffix],
        },
      });
    }
  });

  it("checks explicit scalar broadcast and the combined column limit after projecting the left operand", () => {
    const context = { filterMode: "inherit", scopePreference: "auto" };
    const leaf = (id: string) => ({
      id,
      kind: "explore",
      source: { type: "site", siteId: id },
      context,
      definition: {
        source: "visit",
        dimensions: [],
        measures: [{ id: "views", operation: "metric", metric: "views" }],
      },
    });
    const params = {
      mode: "inner",
      broadcast: "right",
      matchAbsent: "never",
      keys: [],
      rightFields: [{ fieldId: "views", as: "other" }],
    };
    const build = (
      count: number,
      changes: Record<string, unknown> = {},
      last: readonly Record<string, unknown>[] = [],
    ) =>
      dashboardCardV2Schema.parse({
        ...scopedAlignmentCard(),
        queries: [leaf("one"), leaf("two")],
        transforms: [
          {
            id: "lhs",
            kind: "project",
            inputs: ["one"],
            params: {
              fields: Array.from({ length: count }, (_, i) => ({
                fieldId: "views",
                as: `v${i}`,
              })),
            },
          },
          {
            id: "both",
            kind: "align",
            inputs: ["lhs", "two"],
            params: { ...params, ...changes },
          },
          ...last,
        ],
        visualization: {
          mode: "preset",
          presetId: "metric-list",
          presetVersion: 1,
          bindings: {},
        },
      });
    const requested = [{ datasetId: "both", fieldId: "other" }];
    expect(compileInternalCanvasDemand(build(31), requested)).toMatchObject({
      ok: true,
      plan: { nativeScalar: true },
    });
    expect(compileInternalCanvasDemand(build(32), requested)).toMatchObject({
      ok: false,
      issue: { code: "budget", path: ["transforms", 1] },
    });
    for (const [changes, code, suffix] of [
      [{ broadcast: "left" }, "unsupported_shape", []],
      [
        { rightFields: [{ fieldId: "absent", as: "other" }] },
        "unknown_field",
        ["rightFields", 0, "fieldId"],
      ],
      [
        { rightFields: [{ fieldId: "views", as: "v0" }] },
        "duplicate_field",
        ["rightFields", 0, "as"],
      ],
    ] as const) {
      expect(
        compileInternalCanvasDemand(build(1, changes), requested),
      ).toMatchObject({
        ok: false,
        issue: { code, path: ["transforms", 1, "params", ...suffix] },
      });
    }
    const pivoted = build(1, {}, [
      {
        id: "wide",
        kind: "pivot",
        inputs: ["both"],
        params: { rowFields: ["v0"], columnField: "other", measures: ["v0"] },
      },
    ]);
    expect(compileInternalCanvasDemand(pivoted, requested)).toMatchObject({
      ok: true,
    });
    expect(
      compileInternalCanvasDemand(pivoted, [
        { datasetId: "wide", fieldId: "v0" },
      ]),
    ).toMatchObject({
      ok: false,
      issue: { code: "unsupported_shape", path: ["transforms", 2] },
    });
  });

  it("compiles two scoped totals through Project and scalar Align without running the row evaluator", () => {
    const runtime = vi
      .spyOn(canvasRuntime, "executeCanvasTransforms")
      .mockImplementation(() => {
        throw new Error("The static compiler may not materialize sample rows");
      });
    try {
      const card = scopedAlignmentCard();
      const compiled = compileScopedVisitAlignment(card, reportWindow);
      if (!compiled.ok) throw new Error(JSON.stringify(compiled.issue));
      const { plan } = compiled;
      expect(plan.card).toEqual(card);
      expect(plan.window).toEqual(reportWindow);
      expect(plan.card.queries.map(({ source }) => source)).toEqual([
        { type: "team", teamId: "tenant" },
        { type: "sites", siteIds: ["s1", "s2"] },
      ]);
      expect(plan.roots).toEqual([
        { datasetId: "aligned", fieldId: "team-views" },
        { datasetId: "aligned", fieldId: "chosen-views" },
      ]);
      const originalColumn = plan.columns.get("visit-views")?.[0];
      expect(originalColumn).toMatchObject({
        id: "views",
        type: "integer",
        role: "measure",
        aggregation: "views",
        nullable: false,
      });
      expect(plan.columns.get("aligned")).toEqual([
        { ...originalColumn, id: "team-views", label: "Team Views" },
        { ...originalColumn, id: "chosen-views" },
      ]);
      expect(runtime).not.toHaveBeenCalled();
    } finally {
      runtime.mockRestore();
    }
  });

  it("infers the scoped signed difference field without querying or evaluating sample rows", () => {
    const runtime = vi
      .spyOn(canvasRuntime, "executeCanvasTransforms")
      .mockImplementation(() => {
        throw new Error("Static inference executed data");
      });
    try {
      const base = scopedAlignmentCard();
      const formula = {
        id: "difference",
        kind: "formula",
        inputs: ["aligned"],
        params: {
          dialect: "expr-v1",
          outputs: [
            {
              fieldId: "delta",
              label: "Difference in views",
              expression: "a - b",
              variables: [
                {
                  name: "a",
                  ref: { datasetId: "aligned", fieldId: "team-views" },
                },
                {
                  name: "b",
                  ref: { datasetId: "aligned", fieldId: "chosen-views" },
                },
              ],
            },
          ],
        },
      };
      const candidate = privateCanvasPreviewCardSchema.parse({
        ...base,
        transforms: [...base.transforms, formula],
        visualization: {
          mode: "preset",
          presetId: "metric",
          presetVersion: 1,
          bindings: { value: [{ datasetId: "difference", fieldId: "delta" }] },
        },
      });
      const result = compileScopedVisitAlignment(candidate, reportWindow);
      if (!result.ok) throw new Error(JSON.stringify(result));
      expect(result.plan.roots).toEqual([
        { datasetId: "difference", fieldId: "delta" },
      ]);
      expect(result.plan.columns.get("difference")?.at(-1)).toMatchObject({
        id: "delta",
        label: "Difference in views",
        type: "number",
        unit: null,
        aggregation: "formula",
        additivity: "non-additive",
      });
      expect(runtime).not.toHaveBeenCalled();
    } finally {
      runtime.mockRestore();
    }
  });

  it("locates missing fields and duplicate outputs before any row evaluation for scoped Align", () => {
    const runtime = vi
      .spyOn(canvasRuntime, "executeCanvasTransforms")
      .mockImplementation(() => {
        throw new Error("An invalid shape must not be executed");
      });
    try {
      const card = scopedAlignmentCard();
      const [project, align] = card.transforms;
      if (project?.kind !== "project" || align?.kind !== "align")
        throw new Error("Expected Project and Align");
      const cases = [
        {
          transforms: [
            { ...project, params: { fields: [{ fieldId: "absent" }] } },
            align,
          ],
          code: "unknown_field",
          path: ["transforms", 0, "params", "fields", 0, "fieldId"],
        },
        {
          transforms: [
            project,
            {
              ...align,
              params: {
                ...align.params,
                rightFields: [{ fieldId: "absent", as: "chosen-views" }],
              },
            },
          ],
          code: "unknown_field",
          path: ["transforms", 1, "params", "rightFields", 0, "fieldId"],
        },
        {
          transforms: [
            project,
            {
              ...align,
              params: {
                ...align.params,
                rightFields: [{ fieldId: "views", as: "team-views" }],
              },
            },
          ],
          code: "duplicate_field",
          path: ["transforms", 1, "params", "rightFields"],
        },
      ] as const;
      for (const item of cases) {
        const candidate = privateCanvasPreviewCardSchema.parse({
          ...card,
          transforms: item.transforms,
        });
        expect(
          compileScopedVisitAlignment(candidate, reportWindow),
        ).toMatchObject({
          ok: false,
          issue: { code: item.code, path: item.path },
        });
      }
      expect(runtime).not.toHaveBeenCalled();
    } finally {
      runtime.mockRestore();
    }
  });

  it("does not admit independent comparison, mixed windows or a single-root card into scoped Align", () => {
    const card = scopedAlignmentCard();
    const [team, chosen] = card.queries;
    const changed = privateCanvasPreviewCardSchema.parse({
      ...card,
      queries: [
        team,
        { ...chosen, context: { ...chosen?.context, comparison: "previous" } },
      ],
    });
    expect(compileScopedVisitAlignment(changed, reportWindow)).toMatchObject({
      ok: false,
      issue: { code: "unsupported_shape", path: ["queries", 1] },
    });
    const override = privateCanvasPreviewCardSchema.parse({
      ...card,
      queries: [
        team,
        { ...chosen, context: { ...chosen?.context, range: { preset: "7d" } } },
      ],
    });
    expect(compileScopedVisitAlignment(override, reportWindow)).toMatchObject({
      ok: false,
      issue: { code: "unsupported_shape", path: ["queries", 1] },
    });
    const tooManySites = privateCanvasPreviewCardSchema.parse({
      ...card,
      queries: [team, chosen].map((query, index) => ({
        ...query,
        source: {
          type: "sites",
          siteIds: Array.from({ length: 30 }, (_, site) => index + "-" + site),
        },
      })),
    });
    expect(
      compileScopedVisitAlignment(tooManySites, reportWindow),
    ).toMatchObject({
      ok: false,
      issue: { code: "budget", path: ["queries"] },
    });
    expect(
      compileScopedVisitAlignment(card, { ...reportWindow, fromMs: NOW }),
    ).toMatchObject({
      ok: false,
      issue: { path: ["timeRange"] },
    });
    const single = buildPrivateCanvasVisitCard("unchanged", "", {
      type: "team",
      teamId: "tenant",
    });
    if (!single) throw new Error("Expected the ordinary single-root card");
    expect(compileScopedVisitAlignment(single, reportWindow)).toMatchObject({
      ok: false,
      issue: { path: ["queries"] },
    });
    expect(inferCanvasCardSchema(single).get("visit-views")).toMatchObject({
      status: "known",
      kind: "table",
    });
  });

  it("diagnoses edited scoped-Views cards at the authored field without evaluating any rows", () => {
    const graph = scopedAlignmentCard();
    const [team, subset] = graph.queries;
    const [project, align] = graph.transforms;
    const visual = graph.visualization;
    if (
      !team ||
      !subset ||
      project?.kind !== "project" ||
      align?.kind !== "align" ||
      visual.mode !== "preset"
    )
      throw Error("Expected scoped alignment");
    const first = visual.bindings.values?.[0];
    const second = visual.bindings.values?.[1];
    if (!first || !second) throw Error("Expected two visible values");
    const cases = [
      {
        graph: {
          ...graph,
          queries: [team, { ...subset, source: team.source }],
        },
        code: "unsupported_shape",
        path: ["queries", 1, "source"],
      },
      {
        graph: {
          ...graph,
          queries: [
            team,
            { ...subset, source: { type: "site", siteId: "s1" } },
          ],
        },
        code: "unsupported_shape",
        path: ["queries", 1],
      },
      {
        graph: {
          ...graph,
          transforms: [project],
          visualization: {
            ...visual,
            bindings: {
              values: [
                { datasetId: project.id, fieldId: "team-views" },
                { datasetId: subset.id, fieldId: "views" },
              ],
            },
          },
        },
        code: "unsupported_shape",
        path: ["transforms"],
      },
      {
        graph: {
          ...graph,
          transforms: [project, { ...align, inputs: [team.id, subset.id] }],
        },
        code: "unsupported_shape",
        path: ["transforms", 0],
      },
      {
        graph: {
          ...graph,
          transforms: [project, { ...align, inputs: [project.id, team.id] }],
        },
        code: "unsupported_shape",
        path: ["transforms", 1, "params"],
      },
      {
        graph: {
          ...graph,
          visualization: { ...visual, bindings: { values: [first, first] } },
        },
        code: "unsupported_shape",
        path: ["visualization", "bindings"],
      },
      {
        graph: {
          ...graph,
          visualization: {
            ...visual,
            bindings: {
              values: [first, { ...second, fieldId: "not-returned" }],
            },
          },
        },
        code: "unknown_field",
        path: ["visualization", "bindings", "values", 1],
      },
    ];
    for (const row of cases) {
      const parsed = privateCanvasPreviewCardSchema.parse(row.graph);
      expect(compileScopedVisitAlignment(parsed, reportWindow)).toMatchObject({
        ok: false,
        issue: { code: row.code, path: row.path },
      });
    }
  });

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
