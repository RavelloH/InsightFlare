// @vitest-environment node
import { describe, expect, it, vi } from "vitest";

import { showcaseCardCases } from "@/components/dashboard/custom-dashboards/__tests__/canvas-showcase-cases";
import * as canvasRuntime from "@/lib/analytics/canvas-transforms";
import {
  type DatasetColumn,
  type DatasetTable,
  datasetValue,
} from "@/lib/analytics/dataset";
import { dashboardCardV2Schema } from "@/lib/custom-dashboards/contract/config-v2";
import {
  canvasSchemaResolvers,
  compileInternalCanvasDemand,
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

/** Team Views beside the Views of two chosen sites, aligned as scalars. */
function scopedAlignmentCard() {
  const views = (id: string, source: object) => ({
    id,
    kind: "explore",
    source,
    context: { filterMode: "independent", comparison: "never" },
    definition: {
      source: "visit",
      measures: [{ id: "views", operation: "metric", metric: "views" }],
    },
  });
  return dashboardCardV2Schema.parse({
    id: "scoped",
    title: "Separate totals",
    queries: [
      views("visit-views", { type: "team", teamId: "tenant" }),
      views("chosen-views", { type: "sites", siteIds: ["s1", "s2"] }),
    ],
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

  it("casts an actually selected country series without treating a missing comparison country as zero", () => {
    const root = {
      id: "countries",
      kind: "fixed",
      definitionId: "traffic.views",
      shape: "category-series",
      semanticParams: { dimension: "geo.country" },
      source: { type: "site", siteId: "s1" },
      context: { filterMode: "inherit" },
    };
    const observed = (items: { key: string; label: string; value: number }[]) =>
      adaptFixedDataset(root.id, {
        definitionId: root.definitionId,
        shape: root.shape,
        status: "ok",
        series: { dimension: "geo.country", truncated: false, items },
      });
    const current = observed([
      { key: "DE", label: "Germany", value: 11 },
      { key: "US", label: "United States", value: 0 },
    ]);
    const reference = observed([
      { key: "US", label: "United States", value: 7 },
    ]);
    const report = (transforms: readonly unknown[]) =>
      dashboardCardV2Schema.parse({
        id: "compare-countries",
        queries: [root],
        transforms,
        visualization: {
          mode: "preset",
          presetId: "table",
          presetVersion: 1,
          bindings: {},
        },
      });
    const pivot = {
      id: "wide",
      kind: "pivot",
      inputs: ["countries"],
      params: {
        rowFields: ["label"],
        columnField: "category",
        measures: ["value"],
      },
    };
    const discovery = canvasRuntime.executeCanvasTransforms(
      [current],
      report([pivot]).transforms,
    );
    if (!discovery.ok) throw Error(JSON.stringify(discovery.issue));
    const de = discovery.datasets
      .get("wide")
      ?.columns.find((c) => c.label === "value / DE")?.id;
    if (!de) throw Error("German views were present in the current period");
    const cast = (
      id: string,
      input: string,
      fieldId: string,
      as: string,
      mode: string,
    ) => ({ id, kind: "cast", inputs: [input], params: { fieldId, as, mode } });
    const sorted = {
      id: "sorted",
      kind: "sort",
      inputs: ["wide"],
      params: {
        order: [{ fieldId: "label", direction: "asc", absent: "last" }],
      },
    };
    const saved = report([
      pivot,
      cast("text", "wide", de, "deText", "integer-to-text"),
      cast("count", "text", "deText", "deViews", "text-to-integer"),
      sorted,
    ]);
    const plans = inferCanvasCardSchema(saved),
      fields = canvasSchemaResolvers(plans);
    expect(plans.get("count")?.status).toBe("dynamic");
    expect(fields.field({ datasetId: "count", fieldId: "deViews" })).toEqual({
      type: "unknown",
    });
    expect(
      fields.field({ datasetId: "count", fieldId: "notAColumn" }),
    ).toBeUndefined();
    const results = canvasRuntime.executeCanvasCardTransforms(
      [current],
      [reference],
      saved.transforms,
    );
    expect(results.current.issues).toEqual([]);
    expect(results.current.complete).toBe(true);
    const text = results.current.datasets.find((x) => x.id === "text");
    const count = results.current.datasets.find((x) => x.id === "count");
    if (text?.kind !== "table" || count?.kind !== "table" || !results.reference)
      throw Error("Expected compared tables");
    expect(text.columns.find((c) => c.id === "deText")).toMatchObject({
      type: "string",
      unit: "count",
      role: "measure",
      aggregation: null,
    });
    expect(count.columns.find((c) => c.id === "deViews")).toMatchObject({
      type: "integer",
      unit: "count",
      role: "measure",
      additivity: "non-additive",
    });
    // Germany really existed; the American row's own zero is not a zero for Germany.
    expect(
      count.rows.map((r) => [
        r.values.label,
        r.values.deText,
        r.values.deViews,
      ]),
    ).toEqual([
      [datasetValue("Germany"), datasetValue("11"), datasetValue(11)],
      [datasetValue("United States"), { kind: "missing" }, { kind: "missing" }],
    ]);
    expect(results.reference.complete).toBe(false);
    expect(results.reference.issues).toContainEqual(
      expect.objectContaining({
        code: "unknown_field",
        path: ["transforms", 1, "params", "fieldId"],
      }),
    );
    expect(results.reference.datasets.some((x) => x.id === "count")).toBe(
      false,
    );
    const unaffected = results.reference.datasets.find(
      (x) => x.id === "sorted",
    );
    expect(
      unaffected?.kind === "table" &&
        unaffected.rows.map((r) => r.values.label),
    ).toEqual([datasetValue("United States")]);
    // A later saved edit may reuse a label or an alias because the dynamic
    // preview does not yet know period-specific cells. Both names still exist.
    for (const alias of ["label", "deText"]) {
      const edited = report([
        pivot,
        saved.transforms[1],
        cast("edit", "text", de, alias, "integer-to-text"),
        sorted,
      ]);
      const check = inferCanvasCardSchema(edited);
      expect(check.get("edit")).toMatchObject({
        status: "error",
        code: "duplicate_field",
        path: ["transforms", 2, "params", "as"],
      });
      expect(check.get("sorted")?.status).toBe("dynamic");
      expect(
        canvasRuntime.executeCanvasTransforms([current], edited.transforms),
      ).toMatchObject({
        ok: false,
        issue: {
          code: "duplicate_field",
          path: ["transforms", 2, "params", "as"],
        },
      });
    }
  });

  it("declares an ordinary append as occurrences of the same query, never an additive population or a second authority", () => {
    const leaf = {
      id: "metrics",
      kind: "fixed",
      source: { type: "site", siteId: "a" },
      context: { filterMode: "inherit" },
      definitionId: "traffic.views",
      shape: "category-series",
      semanticParams: { dimension: "geo.country" },
    };
    const project = (id: string, source: string, metric: string) => ({
      id,
      kind: "project",
      inputs: [source],
      params: {
        fields: [
          { fieldId: "category" },
          { fieldId: metric, as: "observations" },
        ],
      },
    });
    const left = project("selected", "metrics", "views");
    const right = project("allDisplayed", "metrics", "views");
    const union = {
      id: "appended",
      kind: "union",
      inputs: [left.id, right.id],
      params: { mode: "append" },
    };
    const raw = {
      id: "report",
      queries: [leaf],
      transforms: [left, right, union],
      visualization: {
        mode: "preset",
        presetId: "table",
        presetVersion: 1,
        bindings: {
          dimensions: [{ datasetId: "appended", fieldId: "category" }],
          measures: [{ datasetId: "appended", fieldId: "observations" }],
        },
      },
    };
    const card = dashboardCardV2Schema.parse(raw);
    const source = adaptFixedDataset(leaf.id, {
      definitionId: leaf.definitionId,
      shape: leaf.shape,
      status: "ok",
      range: {
        from: "2026-12-01T00:00:00Z",
        to: "2026-12-02T00:00:00Z",
        timeZone: "UTC",
      },
      meta: { source: "raw", approximateVisitors: false },
      series: {
        dimension: "geo.country",
        truncated: false,
        items: [
          {
            key: "US",
            label: "United States",
            value: 7,
            counts: { views: 7, visitors: 2, sessions: 3 },
          },
        ],
      },
    });
    const result = canvasRuntime.executeCanvasTransforms(
      [source],
      card.transforms,
    );
    if (!result.ok) throw new Error(JSON.stringify(result.issue));
    const out = result.datasets.get("appended");
    expect(inferCanvasCardSchema(card).get("appended")).toMatchObject({
      status: "known",
      kind: "table",
      columns: out?.columns,
    });
    expect(out?.columns).toMatchObject([
      { id: "category", role: "dimension", dimensionIdentity: "geo.country" },
      {
        id: "observations",
        role: "measure",
        type: "integer",
        unit: "count",
        additivity: "non-additive",
      },
    ]);
    expect(
      out?.rows.map(({ key, values }) => [key, values.observations]),
    ).toEqual([
      [[datasetValue(0), datasetValue("US")], datasetValue(7)],
      [[datasetValue(1), datasetValue("US")], datasetValue(7)],
    ]);
    // "visits" and "visitors" remain different statistics even under one alias.
    const mismatch = dashboardCardV2Schema.parse({
      ...raw,
      transforms: [left, project(right.id, "metrics", "visitors"), union],
    });
    const { current } = canvasRuntime.executeCanvasCardTransforms(
      [source],
      [],
      mismatch.transforms,
    );
    expect(current.datasets.map(({ id }) => id)).toEqual([
      "metrics",
      "selected",
      "allDisplayed",
    ]);
    expect(current.issues).toMatchObject([
      { code: "incompatible_keys", path: ["transforms", 2, "inputs"] },
    ]);
    expect(inferCanvasCardSchema(mismatch).get("appended")).toMatchObject({
      status: "error",
      code: "incompatible_keys",
      path: ["transforms", 2, "inputs"],
    });
    const other = {
      ...leaf,
      id: "other",
      source: { type: "site", siteId: "b" },
    };
    const distinct = dashboardCardV2Schema.safeParse({
      ...raw,
      queries: [leaf, other],
      transforms: [left, project(right.id, other.id, "views"), union],
    });
    expect(distinct.success).toBe(false);
    if (distinct.success) throw new Error("Unrelated leaf admitted");
    expect(distinct.error.issues.map(({ path }) => path)).toContainEqual([
      "transforms",
      2,
      "inputs",
    ]);
  });

  it("infers named appends and combined statistics exactly as they run", () => {
    const field = { kind: "session", field: "durationMs" };
    const query = (id: string, siteId: string) => ({
      id,
      kind: "explore",
      source: { type: "site", siteId },
      context: { filterMode: "inherit" },
      definition: {
        source: "session",
        grain: "session",
        dimensions: [
          { id: "country", field: { kind: "session", field: "country" } },
        ],
        measures: [
          { id: "sum", operation: "sum", field },
          { id: "known", operation: "count_present", field },
          { id: "mean", operation: "avg", field },
        ],
        statistics: [{ id: "spread", operation: "stddev_sample", field }],
      },
    });
    const union = {
      id: "both",
      kind: "union",
      inputs: ["a", "b"],
      params: {
        mode: "append",
        source: { as: "site", labels: ["Alpha", "Beta"] },
      },
    };
    const overall = {
      id: "overall",
      kind: "group",
      inputs: ["a"],
      params: {
        keys: ["country"],
        measures: [
          {
            as: "mean",
            fieldId: "sum",
            denominatorFieldId: "known",
            operator: "ratioOfSums",
          },
          {
            as: "spread",
            fieldId: "spread",
            meanFieldId: "mean",
            weightFieldId: "known",
            operator: "pooledVariance",
          },
        ],
      },
    };
    const raw = {
      id: "report",
      queries: [query("a", "site-a"), query("b", "site-b")],
      transforms: [overall, union],
      visualization: {
        mode: "preset",
        presetId: "table",
        presetVersion: 1,
        bindings: {
          dimensions: [{ datasetId: "both", fieldId: "site" }],
          measures: [{ datasetId: "both", fieldId: "known" }],
        },
      },
    };
    const card = dashboardCardV2Schema.parse(raw);
    const inferred = inferCanvasCardSchema(card);
    const columnsOf = (id: string) => {
      const item = inferred.get(id);
      if (item?.status !== "known") throw new Error(JSON.stringify(item));
      return item.columns;
    };
    const table = (id: string) =>
      ({
        id,
        kind: "table",
        columns: columnsOf(id),
        rows: [
          {
            key: [datasetValue("DE")],
            values: {
              country: datasetValue("DE"),
              sum: datasetValue(30),
              known: datasetValue(4),
              mean: datasetValue(7.5),
              spread: datasetValue("2"),
            },
          },
        ],
        metadata: {
          factSource: "session",
          grain: "session",
          precision: "exact",
          completeness: "complete",
          provenance: "raw",
          truncated: false,
          cursor: null,
          window: { fromMs: 0, toMs: 1, timeZone: "UTC" },
        },
      }) as DatasetTable;
    const ran = canvasRuntime.executeCanvasTransforms(
      [table("a"), table("b")],
      card.transforms,
    );
    if (!ran.ok) throw new Error(JSON.stringify(ran.issue));
    for (const id of ["overall", "both"])
      expect(columnsOf(id)).toEqual(
        (ran.datasets.get(id) as DatasetTable).columns,
      );
    const values = (ran.datasets.get("overall") as DatasetTable).rows[0]!
      .values;
    expect(values.mean).toEqual(datasetValue(7.5));
    expect(Number((values.spread as { value: unknown }).value)).toBeCloseTo(
      2,
      12,
    );

    // Separate queries need names, and a spread needs its own field's parts.
    const wrong = (step: object) => {
      const parsed = dashboardCardV2Schema.safeParse({
        ...raw,
        transforms: [{ ...step, id: "both" }],
      });
      return parsed.success
        ? inferCanvasCardSchema(parsed.data).get("both")
        : parsed.error.issues.map(({ path }) => path.slice(0, 3));
    };
    expect(
      wrong({ ...union, params: { mode: "append" } } as typeof union),
    ).toContainEqual(["transforms", 0, "inputs"]);
    expect(
      wrong({
        ...union,
        params: {
          mode: "append",
          source: { as: "known", labels: ["Alpha", "Beta"] },
        },
      }),
    ).toMatchObject({ status: "error", code: "duplicate_field" });
    const [, spread] = overall.params.measures;
    const swapped = {
      ...overall,
      params: { keys: [], measures: [{ ...spread, weightFieldId: "sum" }] },
    };
    expect(wrong(swapped)).toMatchObject({
      status: "error",
      code: "unsupported_shape",
    });
  });

  it("infers filled and combined periods, and fills only a query", () => {
    const card = (transforms: unknown[]) =>
      dashboardCardV2Schema.safeParse({
        id: "c",
        queries: [
          {
            id: "q",
            kind: "explore",
            source: { type: "site", siteId: "s" },
            context: { filterMode: "inherit" },
            definition: {
              source: "visit",
              dimensions: [
                { id: "at", field: { kind: "visit", field: "visitedAt" } },
              ],
              interval: "hour",
              measures: [{ id: "views", operation: "metric", metric: "views" }],
            },
          },
        ],
        transforms,
        visualization: {
          mode: "preset",
          presetId: "metric",
          presetVersion: 1,
          bindings: { value: [{ datasetId: "q", fieldId: "views" }] },
        },
      });
    const fill = (input: string, missing: string) => ({
      id: "filled",
      kind: "gapFill",
      inputs: [input],
      params: { timeField: "at", missing },
    });
    const days = (interval: string) => ({
      id: "days",
      kind: "group",
      inputs: ["filled"],
      params: {
        keys: ["at"],
        time: { fieldId: "at", interval },
        measures: [{ as: "views", fieldId: "views", operator: "sum" }],
      },
    });
    const parsed = card([fill("q", "empty"), days("week")]);
    if (!parsed.success) throw parsed.error;
    const inferred = inferCanvasCardSchema(parsed.data);
    expect(inferred.get("filled")).toMatchObject({
      status: "known",
      grain: "hour",
      columns: [{ id: "at", timeInterval: "hour" }, { id: "views" }],
    });
    expect(inferred.get("days")).toMatchObject({
      status: "known",
      grain: "week",
      columns: [
        { id: "at", timeInterval: "week" },
        { id: "views", additivity: "additive" },
      ],
    });
    // Estimates cannot be added up.
    const estimated = card([fill("q", "linear"), days("day")]);
    if (!estimated.success) throw estimated.error;
    expect(inferCanvasCardSchema(estimated.data).get("days")).toMatchObject({
      status: "error",
      code: "unsupported_shape",
    });
    const late = card([
      {
        id: "first",
        kind: "filter",
        inputs: ["q"],
        params: {
          mode: "all",
          predicates: [{ fieldId: "views", operator: "isPresent" }],
        },
      },
      fill("first", "empty"),
    ]);
    expect(late.success).toBe(false);
    expect(late.error!.issues.map(({ path }) => path)).toContainEqual([
      "transforms",
      1,
      "inputs",
    ]);
  });

  it("declares Session and Visitor counts as additive and their averages as not", () => {
    const columns = (source: "session" | "visitor") => {
      const card = dashboardCardV2Schema.parse({
        id: "c",
        title: "",
        queries: [
          {
            id: "q",
            kind: "explore",
            source: { type: "team", teamId: "t" },
            context: { filterMode: "inherit" },
            definition: {
              source,
              grain: source,
              dimensions: [
                { id: "country", field: { kind: source, field: "country" } },
              ],
              measures: [
                { id: "sessions", operation: "metric", metric: "sessions" },
                { id: "views", operation: "metric", metric: "views" },
                {
                  id: "time",
                  operation: "avg",
                  field: { kind: source, field: "durationMs" },
                },
              ],
            },
          },
        ],
        transforms: [],
        visualization: {
          mode: "preset",
          presetId: "category-bar",
          presetVersion: 1,
          bindings: {
            category: [{ datasetId: "q", fieldId: "country" }],
            value: [{ datasetId: "q", fieldId: "sessions" }],
          },
        },
      });
      const schema = inferCanvasCardSchema(card).get("q");
      if (schema?.status !== "known") throw new Error("schema not known");
      expect(schema.grain).toBe(source);
      return schema.columns;
    };
    for (const source of ["session", "visitor"] as const)
      expect(columns(source)).toMatchObject([
        {
          id: "country",
          semanticType: "country",
          dimensionIdentity: JSON.stringify([source, "country"]),
        },
        { id: "sessions", additivity: "additive", semanticType: null },
        { id: "views", additivity: "additive" },
        {
          id: "time",
          additivity: "non-additive",
          nullable: true,
          semanticType: "duration",
        },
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

  it("compiles a country-pivoted traffic trend without reading, then computes the observed country's real hourly rows", () => {
    // Same real US/Views output key observed in the native SQL Pivot fixture.
    const us = "p-cff67d0fe2bf98d8",
      h = 3_600_000;
    const window = (
      id: string,
      operation: string,
      fieldId: string,
      as: string,
      other = {},
    ) => ({
      id,
      kind: "window",
      inputs: ["wide"],
      params: {
        operation,
        fieldId,
        as,
        partitionBy: ["Path"],
        order: [{ fieldId: "Hour", direction: "asc", absent: "last" }],
        ...other,
      },
    });
    const card = dashboardCardV2Schema.parse({
      ...scopedAlignmentCard(),
      queries: [
        {
          id: "traffic",
          kind: "explore",
          source: { type: "site", siteId: "s1" },
          context: { filterMode: "inherit", scopePreference: "auto" },
          definition: {
            source: "visit",
            interval: "hour",
            dimensions: [
              { id: "Hour", field: { kind: "visit", field: "visitedAt" } },
              { id: "Path", field: { kind: "visit", field: "pathname" } },
              { id: "Country", field: { kind: "visit", field: "country" } },
            ],
            measures: [{ id: "Views", operation: "metric", metric: "views" }],
          },
        },
      ],
      transforms: [
        {
          id: "wide",
          kind: "pivot",
          inputs: ["traffic"],
          params: {
            rowFields: ["Hour", "Path"],
            columnField: "Country",
            measures: ["Views"],
          },
        },
        window("delta", "difference", us, "delta_us"),
        {
          id: "scale",
          kind: "normalize",
          inputs: ["wide"],
          params: {
            method: "minMax",
            fieldId: us,
            as: "scaled_us",
            partitionBy: ["Path"],
          },
        },
        window("previous", "lag", "Hour", "previous_hour"),
        {
          id: "legacy",
          kind: "formula",
          inputs: ["wide"],
          params: {
            dialect: "legacy-af",
            outputs: [
              {
                fieldId: "double_us",
                expression: "A+A",
                variables: [
                  { name: "A", ref: { datasetId: "wide", fieldId: us } },
                ],
              },
            ],
          },
        },
        // Date boundaries must be instants: a page path cannot denote a bucket end, even when the measure is deferred.
        window("bad_end", "lag", us, "last_us", {
          gap: "contiguous",
          bucketEndField: "Path",
        }),
        window("bad_order", "lag", us, "last_us", {
          order: [
            { fieldId: "misspelled_hour", direction: "asc", absent: "last" },
          ],
        }),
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
    for (const [id, alias] of [
      ["delta", "delta_us"],
      ["scale", "scaled_us"],
      ["legacy", "double_us"],
    ]) {
      expect(schemas.get(id)?.status).toBe("dynamic");
      expect(field({ datasetId: id, fieldId: alias })).toBeDefined();
      expect(
        field({ datasetId: id, fieldId: "misspelled_metric" }),
      ).toBeUndefined();
    }
    expect(
      field({ datasetId: "previous", fieldId: "previous_hour" }),
    ).toMatchObject({ type: "instant", nullable: true });
    expect(schemas.get("bad_end")).toMatchObject({
      status: "error",
      code: "incompatible_keys",
    });
    expect(schemas.get("bad_order")).toMatchObject({
      status: "error",
      code: "unknown_field",
      path: ["transforms", 6, "params", "order", 0, "fieldId"],
    });
    // A legacy timeline emits its first time dimension + named result only.
    // The genuine US/Views pivot field is NOT exported by the formula node.
    expect(field({ datasetId: "legacy", fieldId: "Hour" })).toMatchObject({
      type: "instant",
    });
    expect(field({ datasetId: "legacy", fieldId: us })).toBeUndefined();
    const declared = schemas.get("traffic");
    if (declared?.status !== "known")
      throw Error("Missing hourly traffic schema");
    const points: readonly (readonly [number, string, number])[] = [
      [2, "US", 6],
      [0, "US", 2],
      [1, "US", 4],
      [1, "DE", 100],
    ];
    const source = {
      id: "traffic",
      kind: "table",
      columns: declared.columns,
      metadata: {
        factSource: "visit",
        provenance: "raw",
        grain: "hour",
        precision: "exact",
        completeness: "complete",
        window: { fromMs: NOW, toMs: NOW + 3 * h, timeZone: "UTC" },
      },
      rows: points.map(([i, country, count]) => ({
        key: [
          datasetValue(NOW + i * h),
          datasetValue("/offers"),
          datasetValue(country),
        ],
        values: {
          Hour: datasetValue(NOW + i * h),
          Path: datasetValue("/offers"),
          Country: datasetValue(country),
          Views: datasetValue(count),
        },
      })),
    } as const;
    const exec = canvasRuntime.executeCanvasTransforms(
      [source],
      card.transforms.slice(0, 5),
    );
    if (!exec.ok) throw Error(JSON.stringify(exec.issue));
    const wide = exec.datasets.get("wide")!;
    expect(wide.columns.find((c) => c.id === us)).toMatchObject({
      label: "Views / US",
    });
    const ordered = (id: string, f: string) =>
      [...exec.datasets.get(id)!.rows]
        .sort((a, b) => {
          const at = (r: typeof a) => {
            const time = r.values.Hour;
            if (time?.kind !== "value" || typeof time.value !== "number")
              throw Error("Missing output hour");
            return time.value;
          };
          return at(a) - at(b);
        })
        .map((r) => r.values[f]);
    expect(ordered("delta", "delta_us")).toEqual([
      { kind: "missing" },
      datasetValue(2),
      datasetValue(2),
    ]);
    expect(ordered("scale", "scaled_us")).toEqual([
      datasetValue(0),
      datasetValue(0.5),
      datasetValue(1),
    ]);
    expect(ordered("previous", "previous_hour")).toEqual([
      { kind: "missing" },
      datasetValue(NOW),
      datasetValue(NOW + h),
    ]);
    expect(ordered("legacy", "double_us")).toEqual(
      [4, 8, 12].map((v) => datasetValue(v)),
    );
    // Compare the single country's observed bucket with an independently
    // bound aggregate, preserving the left baseline and renaming the optional
    // right payload. A shared epoch alone cannot justify a different grain.
    const comparison = (interval: "hour" | "day") =>
      dashboardCardV2Schema.parse({
        ...card,
        queries: [
          card.queries[0],
          {
            id: "all",
            kind: "explore",
            source: { type: "site", siteId: "s1" },
            context: { filterMode: "inherit", scopePreference: "auto" },
            definition: {
              source: "visit",
              interval,
              dimensions: [
                { id: "Hour", field: { kind: "visit", field: "visitedAt" } },
              ],
              measures: [{ id: "Total", operation: "metric", metric: "views" }],
            },
          },
        ],
        transforms: [
          card.transforms[0],
          {
            id: "compare",
            kind: "align",
            inputs: ["all", "wide"],
            params: {
              mode: "left",
              broadcast: "none",
              matchAbsent: "never",
              keys: [{ left: "Hour", right: "Hour" }],
              rightFields: [{ fieldId: us, as: "selected_views" }],
            },
          },
        ],
      });
    const hourly = comparison("hour"),
      daily = comparison("day");
    const hourlySchema = inferCanvasCardSchema(hourly),
      compareField = canvasSchemaResolvers(hourlySchema).field;
    expect(
      compareField({ datasetId: "compare", fieldId: "Total" }),
    ).toMatchObject({ type: "integer", nullable: false });
    expect(
      compareField({ datasetId: "compare", fieldId: "selected_views" }),
    ).toEqual({ type: "unknown" });
    expect(compareField({ datasetId: "compare", fieldId: us })).toBeUndefined();
    expect(inferCanvasCardSchema(daily).get("compare")).toMatchObject({
      status: "error",
      code: "incompatible_keys",
      path: ["transforms", 1],
    });
    const allSchema = hourlySchema.get("all");
    if (allSchema?.status !== "known")
      throw Error("Missing all-site time series");
    const totals = {
      ...source,
      id: "all",
      columns: allSchema.columns,
      rows: [2, 104, 6].map((v, i) => ({
        key: [datasetValue(NOW + i * h)],
        values: { Hour: datasetValue(NOW + i * h), Total: datasetValue(v) },
      })),
    };
    const joined = canvasRuntime.executeCanvasTransforms(
      [source, totals],
      hourly.transforms,
    );
    if (!joined.ok) throw Error(JSON.stringify(joined.issue));
    expect(
      joined.datasets
        .get("compare")!
        .rows.map(({ values }) => [values.Total, values.selected_views]),
    ).toEqual(
      [
        [2, 2],
        [104, 4],
        [6, 6],
      ].map(([total, selected]) => [
        datasetValue(total),
        datasetValue(selected),
      ]),
    );
    const mismatched = {
      ...totals,
      metadata: {
        ...totals.metadata,
        window: { ...totals.metadata.window, timeZone: "Asia/Shanghai" },
      },
    };
    expect(
      canvasRuntime.executeCanvasTransforms(
        [source, mismatched],
        hourly.transforms,
      ),
    ).toMatchObject({
      ok: false,
      issue: { code: "incompatible_keys", path: ["transforms", 1] },
    });

    expect(exec.datasets.get("legacy")!.columns.map((c) => c.id)).toEqual([
      "Hour",
      "double_us",
    ]);
    expect(
      exec.datasets.get("scale")!.columns.find((c) => c.id === "scaled_us"),
    ).toMatchObject({ unit: "ratio", nullable: true });
    expect(exec.datasets.get("scale")!.metadata.grain).toBe("hour");
    expect(
      canvasRuntime.executeCanvasTransforms(
        [source],
        [card.transforms[0]!, card.transforms[5]!],
      ),
    ).toMatchObject({ ok: false, issue: { code: "incompatible_keys" } });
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

  describe("steps after a Pivot", () => {
    const generated = "p-0123456789abcdef";
    const infer = (steps: readonly object[]) => {
      const schemas = inferCanvasCardSchema(
        dashboardCardV2Schema.parse({
          id: "c",
          queries: [
            {
              id: "q",
              kind: "explore",
              source: { type: "site", siteId: "s" },
              context: { filterMode: "inherit" },
              definition: {
                source: "visit",
                dimensions: [
                  { id: "at", field: { kind: "visit", field: "visitedAt" } },
                  { id: "country", field: { kind: "visit", field: "country" } },
                ],
                interval: "day",
                measures: [
                  { id: "views", operation: "metric", metric: "views" },
                ],
              },
            },
          ],
          transforms: [
            {
              id: "wide",
              kind: "pivot",
              inputs: ["q"],
              params: {
                rowFields: ["at"],
                columnField: "country",
                measures: ["views"],
              },
            },
            {
              id: "narrow",
              kind: "project",
              inputs: ["wide"],
              params: {
                fields: [{ fieldId: "at" }, { fieldId: generated, as: "home" }],
              },
            },
            ...steps,
          ],
          visualization: {
            mode: "preset",
            presetId: "table",
            presetVersion: 1,
            bindings: {},
          },
        }),
      );
      return {
        schemas,
        field: (datasetId: string, fieldId: string) =>
          canvasSchemaResolvers(schemas).field({ datasetId, fieldId }),
      };
    };
    const unknown = { type: "unknown" };
    const unpivot = (
      id: string,
      input: string,
      key: string,
      field: string,
    ) => ({
      id,
      kind: "unpivot",
      inputs: [input],
      params: {
        keyFields: [key],
        fields: [field],
        nameField: "name",
        valueField: "value",
      },
    });

    it("keeps fields that depend on the data unknown and refuses the rest", () => {
      const { schemas, field } = infer([
        {
          id: "again",
          kind: "pivot",
          inputs: ["narrow"],
          params: {
            rowFields: ["home"],
            columnField: "at",
            measures: ["home"],
          },
        },
        unpivot("long", "wide", "at", generated),
        unpivot("keyed", "narrow", "home", "at"),
        {
          id: "totals",
          kind: "group",
          inputs: ["narrow"],
          params: {
            keys: ["home"],
            measures: [
              { as: "days", operator: "countRows" },
              { as: "sum", fieldId: "home", operator: "sum" },
              {
                as: "some",
                operator: "countRows",
                where: {
                  mode: "all",
                  predicates: [{ fieldId: "home", operator: "isPresent" }],
                },
              },
            ],
          },
        },
      ]);
      for (const id of ["again", "long", "keyed", "totals"])
        expect(schemas.get(id), id).toMatchObject({ status: "dynamic" });
      // A second Pivot has generated names of its own.
      expect(field("again", "home")).toEqual(unknown);
      expect(field("again", generated)).toEqual(unknown);
      expect(field("again", "at")).toBeUndefined();
      expect(field("long", "at")).toMatchObject({ type: "instant" });
      expect(field("long", "value")).toEqual(unknown);
      expect(field("long", generated)).toBeUndefined();
      expect(field("keyed", "home")).toEqual(unknown);
      expect(field("keyed", "value")).toMatchObject({ type: "instant" });
      expect(field("totals", "days")).toMatchObject({ type: "integer" });
      expect(field("totals", "some")).toMatchObject({ type: "integer" });
      expect(field("totals", "sum")).toEqual(unknown);
      expect(field("totals", "home")).toEqual(unknown);
      expect(field("totals", "at")).toBeUndefined();
    });

    it("calculates with a field whose name comes from the data", () => {
      const variable = (name: string, datasetId: string, fieldId: string) => ({
        name,
        ref: { datasetId, fieldId },
      });
      const formula = (
        id: string,
        dialect: string,
        input: string,
        outputs: readonly object[],
      ) => ({
        id,
        kind: "formula",
        inputs: [input],
        params: { dialect, outputs },
      });
      const { schemas, field } = infer([
        formula("simple", "legacy-af", "wide", [
          {
            fieldId: "double",
            expression: "A + A",
            variables: [variable("A", "wide", generated)],
          },
        ]),
        formula("named", "expr-v1", "narrow", [
          {
            fieldId: "double",
            expression: "x * 2",
            variables: [variable("x", "narrow", "home")],
          },
          {
            fieldId: "more",
            expression: "y + 1",
            variables: [variable("y", "named", "double")],
          },
        ]),
        formula("broken", "expr-v1", "narrow", [
          {
            fieldId: "double",
            expression: "x * z",
            variables: [variable("x", "narrow", "home")],
          },
        ]),
      ]);
      expect(schemas.get("simple")).toMatchObject({ status: "dynamic" });
      expect(field("simple", "double")).toEqual(unknown);
      expect(field("simple", "at")).toMatchObject({ type: "instant" });
      expect(schemas.get("named")).toMatchObject({ status: "dynamic" });
      expect(field("named", "double")).toEqual(unknown);
      expect(field("named", "more")).toEqual(unknown);
      // A formula is checked even while its fields are unknown.
      expect(schemas.get("broken")).toMatchObject({
        status: "error",
        code: "invalid_formula",
        path: ["transforms", 4, "params", "outputs", 0, "expression"],
      });
    });

    it("keeps the largest series before and after the read names them", () => {
      const split = (
        id: string,
        inputs: readonly string[],
        change: object = {},
      ) => ({
        id,
        kind: "seriesSplit",
        inputs,
        params: {
          seriesField: "country",
          weightField: "views",
          periodKeys: ["at"],
          limit: 2,
          other: "off",
          ...change,
        },
      });
      const { schemas, field } = infer([
        split("top", ["q"]),
        split("rest", ["q"], { other: "verified" }),
        split("later", ["narrow"], {
          seriesField: "home",
          weightField: "home",
        }),
        split("laterRest", ["wide"], {
          seriesField: generated,
          weightField: "p-fedcba9876543210",
          other: "verified",
        }),
        // The kept series and its weight cannot share one column.
        split("same", ["narrow"], {
          seriesField: "home",
          weightField: "home",
          other: "verified",
        }),
        split("ranked", ["narrow", "q"], {
          seriesField: "home",
          weightField: "home",
          ranking: { seriesField: "country", weightField: "views" },
        }),
        split("typo", ["q"], { periodKeys: ["missing"] }),
      ]);
      const names = (id: string) => {
        const schema = schemas.get(id)!;
        return schema.status === "error"
          ? schema.code
          : schema.columns.map((column) => column.id);
      };
      expect(names("top")).toEqual(["at", "country", "views"]);
      expect(names("rest")).toEqual(["at", "country", "views", "canvas-other"]);
      expect(names("typo")).toBe("unknown_field");
      expect(names("same")).toBe("duplicate_field");
      for (const [id, series] of [
        ["later", "home"],
        ["laterRest", generated],
        ["ranked", "home"],
      ] as const) {
        expect(schemas.get(id), id).toMatchObject({ status: "dynamic" });
        expect(field(id, series), id).toEqual(unknown);
        expect(field(id, "at"), id).toMatchObject({ type: "instant" });
      }
      // Only a split that keeps the rest adds its marker.
      expect(field("laterRest", "canvas-other")).toEqual(unknown);
      expect(field("later", "canvas-other")).toBeUndefined();
    });

    it("locates a missing field, a repeated name and lost coverage", () => {
      const issue = (step: object) =>
        infer([{ id: "next", ...step }]).schemas.get("next");
      const ranked = (as: string) => ({
        kind: "window",
        inputs: ["narrow"],
        params: {
          operation: "rank",
          fieldId: "home",
          as,
          partitionBy: [],
          order: [{ fieldId: "at", direction: "asc", absent: "last" }],
        },
      });
      expect(issue(ranked("place"))).toMatchObject({ status: "dynamic" });
      for (const taken of ["at", "home"])
        expect(issue(ranked(taken))).toMatchObject({
          status: "error",
          code: "duplicate_field",
        });
      expect(
        issue({
          kind: "group",
          inputs: ["narrow"],
          params: {
            keys: ["typo"],
            measures: [{ as: "n", operator: "countRows" }],
          },
        }),
      ).toMatchObject({
        status: "error",
        code: "unknown_field",
        path: ["transforms", 2, "params", "keys", 0],
      });
      expect(
        issue({
          kind: "union",
          inputs: ["wide", "narrow"],
          params: {
            mode: "append",
            source: { as: "from", labels: ["Wide", "Narrow"] },
          },
        }),
      ).toMatchObject({ status: "error", code: "unsupported_shape" });
    });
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
            {
              as: "matching",
              operator: "countRows",
              where: {
                mode: "all",
                predicates: [
                  { fieldId: "views", operator: "gt", value: 100 },
                  { fieldId: "label", operator: "isPresent" },
                ],
              },
            },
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
        matching: datasetValue(0),
      },
    ]);
    const staticSchema = inferCanvasCardSchema(valid);
    expect(staticSchema.get("total")).toMatchObject({
      status: "dynamic",
      // A condition on a deferred field does not make a row count uncertain.
      columns: totals.columns.filter(({ id }) => id !== "viewsAbove"),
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

  it("infers two scoped totals through Project and scalar Align without running the row evaluator", () => {
    const runtime = vi
      .spyOn(canvasRuntime, "executeCanvasTransforms")
      .mockImplementation(() => {
        throw new Error("The static compiler may not materialize sample rows");
      });
    try {
      const card = scopedAlignmentCard();
      const schemas = inferCanvasCardSchema(card);
      const columns = (id: string) => {
        const schema = schemas.get(id);
        if (schema?.status !== "known") throw new Error(JSON.stringify(schema));
        return schema.columns;
      };
      const originalColumn = columns("visit-views")[0];
      expect(originalColumn).toMatchObject({
        id: "views",
        type: "integer",
        role: "measure",
        aggregation: "views",
        nullable: false,
      });
      expect(columns("aligned")).toEqual([
        { ...originalColumn, id: "team-views", label: "Team Views" },
        // Repeated beside each left row, so it is no longer a sum of parts.
        {
          ...originalColumn,
          id: "chosen-views",
          additivity: "non-additive",
        },
      ]);
      expect(runtime).not.toHaveBeenCalled();
    } finally {
      runtime.mockRestore();
    }
  });

  it("keeps two countries' measured and missing values distinct through dynamic alignment, ranking and a cumulative report", () => {
    const sites = ["live", "baseline"] as const;
    const leaf = (id: string) => ({
      id,
      kind: "fixed",
      definitionId: "traffic.views",
      shape: "category-series",
      semanticParams: { dimension: "geo.country" },
      source: { type: "site", siteId: id },
      context: { filterMode: "independent" },
    });
    const input = (id: string, de: number, us: number) =>
      adaptFixedDataset(id, {
        definitionId: "traffic.views",
        shape: "category-series",
        status: "ok",
        series: {
          truncated: false,
          dimension: "geo.country",
          items: [
            { key: "DE", label: "Germany", value: de },
            { key: "US", label: "United States", value: us },
          ],
        },
      });
    const sources = [input("live", 14, 3), input("baseline", 5, 0)];
    const card = (transforms: readonly unknown[]) =>
      dashboardCardV2Schema.parse({
        id: "regional-report",
        queries: sites.map(leaf),
        transforms,
        visualization: {
          mode: "preset",
          presetId: "table",
          presetVersion: 1,
          bindings: {},
        },
      });
    const wide = sites.map((id) => ({
      id: id + "-wide",
      kind: "pivot",
      inputs: [id],
      params: {
        rowFields: ["label", "value"],
        columnField: "category",
        measures: ["value"],
      },
    }));
    // Use real generated field identities, as when authoring after a preview.
    const preview = canvasRuntime.executeCanvasTransforms(
      sources,
      card(wide).transforms,
    );
    if (!preview.ok) throw new Error(JSON.stringify(preview.issue));
    const fields = ["US", "DE"].map((country) => {
      const column = (id: string) =>
        preview.datasets
          .get(id + "-wide")
          ?.columns.find((c) => c.label === "value / " + country);
      const id = column("live")?.id;
      if (!id || id !== column("baseline")?.id)
        throw new Error("No shared country field: " + country);
      return id;
    });
    const side = sites.map((id) => ({
      id: id + "-long",
      kind: "unpivot",
      inputs: [id + "-wide"],
      params: {
        keyFields: ["label", "value"],
        fields,
        nameField: "series",
        valueField: "observation",
      },
    }));
    const present = sites.map((id) => ({
      id: id + "-observed",
      kind: "filter",
      inputs: [id + "-long"],
      params: {
        mode: "all",
        predicates: [{ fieldId: "observation", operator: "isPresent" }],
      },
    }));
    const rename = {
      id: "named",
      kind: "project",
      inputs: ["baseline-observed"],
      params: {
        fields: [
          { fieldId: "series", as: "joinKey" },
          { fieldId: "observation", as: "reference" },
          {
            fieldId: "label",
            as: "referenceLabel",
            label: "Reference country",
          },
        ],
      },
    };
    const join = {
      id: "joined",
      kind: "align",
      inputs: ["live-observed", "named"],
      params: {
        mode: "inner",
        broadcast: "none",
        matchAbsent: "never",
        keys: [{ left: "series", right: "joinKey" }],
      },
    };
    const sort = (fieldId: string) => [
      { fieldId, direction: "asc", absent: "last" },
    ];
    const win = {
      id: "running",
      kind: "window",
      inputs: ["ordered"],
      params: {
        operation: "cumulativeSum",
        fieldId: "reference",
        as: "runningCount",
        order: sort("reference"),
        partitionBy: [],
      },
    };
    const graph = card([
      ...wide,
      ...side,
      ...present,
      rename,
      join,
      {
        id: "ordered",
        kind: "sort",
        inputs: ["joined"],
        params: { order: sort("reference") },
      },
      win,
      {
        id: "normalized",
        kind: "normalize",
        inputs: ["ordered"],
        params: {
          fieldId: "value",
          as: "shareOfRange",
          method: "minMax",
          partitionBy: [],
        },
      },
      {
        id: "totals",
        kind: "group",
        inputs: ["joined"],
        params: {
          keys: [],
          measures: [
            { operator: "sum", fieldId: "observation", as: "liveViews" },
            { operator: "sum", fieldId: "reference", as: "referenceViews" },
            { operator: "countRows", as: "countries" },
          ],
        },
      },
      {
        ...win,
        id: "invalid-time",
        params: {
          ...win.params,
          gap: "contiguous",
          order: sort("reference"),
          bucketEndField: "referenceLabel",
        },
      },
      {
        ...join,
        id: "wrong-field",
        params: {
          ...join.params,
          rightFields: [{ fieldId: "typo", as: "reference" }],
        },
      },
    ]);
    const staticPlan = inferCanvasCardSchema(graph);
    const run = canvasRuntime.executeCanvasCardTransforms(
      sources,
      [],
      graph.transforms,
    ).current;
    const table = (id: string) => {
      const dataset = run.datasets.find((d) => d.id === id);
      if (dataset?.kind !== "table") throw new Error("Missing computed " + id);
      return dataset;
    };
    const measured = (id: string, names: readonly string[]) =>
      table(id).rows.map((row) => names.map((name) => row.values[name]));
    // A 2x2 sparse table becomes four long rows per site; filtering drops
    // the absent cross-cells but preserves the observed USA zero.
    for (const id of sites) {
      expect(table(id + "-long").rows).toHaveLength(4);
      expect(table(id + "-observed").rows).toHaveLength(2);
    }
    expect(
      measured("running", [
        "label",
        "observation",
        "reference",
        "runningCount",
      ]),
    ).toEqual([
      ["United States", 3, 0, 0].map((x) => datasetValue(x)),
      ["Germany", 14, 5, 5].map((x) => datasetValue(x)),
    ]);
    expect(measured("normalized", ["label", "shareOfRange"])).toEqual([
      [datasetValue("United States"), datasetValue(0)],
      [datasetValue("Germany"), datasetValue(1)],
    ]);
    expect(
      measured("totals", ["liveViews", "referenceViews", "countries"]),
    ).toEqual([[17, 5, 2].map((x) => datasetValue(x))]);
    for (const id of [
      "named",
      "joined",
      "ordered",
      "running",
      "normalized",
      "totals",
    ]) {
      const shape = staticPlan.get(id);
      if (shape?.status !== "dynamic")
        throw new Error("Expected a partially declared " + id);
      const actual = table(id).columns;
      for (const column of shape.columns) expect(actual).toContainEqual(column);
      expect(
        new Set([...shape.columns.map(({ id }) => id), ...shape.deferred.ids]),
      ).toEqual(new Set(actual.map(({ id }) => id)));
      expect(shape.deferred.generated).toBe(false);
    }
    expect(staticPlan.get("normalized")).toMatchObject({
      columns: expect.arrayContaining([
        expect.objectContaining({
          id: "shareOfRange",
          type: "number",
          unit: "ratio",
        }),
      ]),
    });
    expect(run.complete).toBe(false);
    expect(run.issues.map(({ code }) => code)).toEqual([
      "incompatible_keys",
      "unknown_field",
    ]);
    expect(staticPlan.get("invalid-time")).toMatchObject({
      status: "error",
      code: "incompatible_keys",
      path: ["transforms", 12],
    });
    expect(staticPlan.get("wrong-field")).toMatchObject({
      status: "error",
      code: "unknown_field",
      path: ["transforms", 13, "params", "rightFields", 0, "fieldId"],
    });
  });

  it("aligns a report's trend with an Explore trend, but not over two ranges", () => {
    const aligned = (range?: { preset: string }) =>
      inferCanvasCardSchema(
        dashboardCardV2Schema.parse({
          id: "trends",
          queries: [
            {
              id: "fixed",
              kind: "fixed",
              source: { type: "site", siteId: "s" },
              context: { filterMode: "inherit" },
              definitionId: "traffic.views",
              shape: "time-series",
              semanticParams: {},
              sourceParams: {},
            },
            {
              id: "daily",
              kind: "explore",
              source: { type: "site", siteId: "s" },
              context: { filterMode: "inherit", ...(range ? { range } : {}) },
              definition: {
                source: "visit",
                interval: "day",
                measures: [
                  { id: "sessions", operation: "metric", metric: "sessions" },
                ],
                dimensions: [
                  { id: "day", field: { kind: "visit", field: "visitedAt" } },
                ],
              },
            },
          ],
          transforms: [
            {
              id: "both",
              kind: "align",
              inputs: ["fixed", "daily"],
              params: {
                keys: [{ left: "time", right: "day" }],
                mode: "left",
                broadcast: "none",
                matchAbsent: "never",
              },
            },
          ],
          visualization: {
            mode: "preset",
            presetId: "table",
            presetVersion: 1,
            bindings: {},
          },
        }),
      ).get("both");
    // Which interval the report reads is only known when it is read.
    expect(aligned()).toMatchObject({ status: "known" });
    expect(aligned({ preset: "7d" })).toMatchObject({
      status: "error",
      code: "incompatible_keys",
    });
  });

  it("rejects unweighted window and group averages on non-additive metrics during static schema inference", () => {
    const makeCard = (definitionId: string, transform: unknown) =>
      dashboardCardV2Schema.parse({
        id: "non-additive-avg",
        queries: [
          {
            id: "trend",
            kind: "fixed",
            definitionId,
            shape: "time-series",
            source: { type: "site", siteId: "s1" },
            context: { filterMode: "inherit", scopePreference: "auto" },
          },
        ],
        transforms: [transform],
        visualization: {
          mode: "preset",
          presetId: "table",
          presetVersion: 1,
          bindings: {},
        },
      });

    const rollingAvg = {
      id: "w",
      kind: "window",
      inputs: ["trend"],
      params: {
        operation: "rollingAvg",
        fieldId: "value",
        as: "smoothed",
        frame: 3,
        partitionBy: [],
        order: [{ fieldId: "time", direction: "asc", absent: "last" }],
      },
    };
    const cumulativeAvg = {
      id: "w",
      kind: "window",
      inputs: ["trend"],
      params: {
        operation: "cumulativeAvg",
        fieldId: "value",
        as: "running",
        partitionBy: [],
        order: [{ fieldId: "time", direction: "asc", absent: "last" }],
      },
    };
    const groupAvg = {
      id: "g",
      kind: "group",
      inputs: ["trend"],
      params: {
        keys: [],
        measures: [{ as: "avg", fieldId: "value", operator: "avg" }],
      },
    };

    for (const definitionId of [
      "traffic.bounce-rate",
      "traffic.avg-duration",
    ]) {
      for (const transform of [rollingAvg, cumulativeAvg]) {
        expect(
          inferCanvasCardSchema(makeCard(definitionId, transform)).get("w"),
        ).toMatchObject({
          status: "error",
          code: "unsupported_shape",
          message: expect.stringMatching(/rollingSum.*cumulativeSum.*formula/),
        });
      }
      expect(
        inferCanvasCardSchema(makeCard(definitionId, groupAvg)).get("g"),
      ).toMatchObject({
        status: "error",
        code: "unsupported_shape",
        message: expect.stringMatching(/weightedAvg.*ratioOfSums/),
      });
    }

    for (const definitionId of [
      "traffic.views",
      "traffic.visitors",
      "traffic.sessions",
    ]) {
      for (const [id, transform] of [
        ["w", rollingAvg],
        ["w", cumulativeAvg],
        ["g", groupAvg],
      ] as const) {
        expect(
          inferCanvasCardSchema(makeCard(definitionId, transform)).get(id),
        ).toMatchObject({ status: "known" });
      }
    }

    // Summing non-additive distinct counts remains rejected during static inference.
    const rollingSum = {
      ...rollingAvg,
      params: { ...rollingAvg.params, operation: "rollingSum" },
    };
    const groupSum = {
      ...groupAvg,
      params: {
        keys: [],
        measures: [{ as: "total", fieldId: "value", operator: "sum" }],
      },
    };
    for (const definitionId of ["traffic.visitors", "traffic.sessions"]) {
      expect(
        inferCanvasCardSchema(makeCard(definitionId, rollingSum)).get("w"),
      ).toMatchObject({ status: "error", code: "unsupported_shape" });
      expect(
        inferCanvasCardSchema(makeCard(definitionId, groupSum)).get("g"),
      ).toMatchObject({ status: "error", code: "unsupported_shape" });
    }

    // Existing saved 7-day moving-average cards for daily visitors/sessions remain valid.
    for (const definitionId of ["traffic.visitors", "traffic.sessions"]) {
      const savedMovingAvgCard = dashboardCardV2Schema.parse({
        id: `saved-ma-${definitionId.replaceAll(".", "-")}`,
        queries: [
          {
            id: "trend",
            kind: "fixed",
            definitionId,
            shape: "time-series",
            source: { type: "site", siteId: "s1" },
            context: { filterMode: "inherit", scopePreference: "auto" },
          },
        ],
        transforms: [
          {
            id: "smooth",
            kind: "window",
            inputs: ["trend"],
            params: {
              operation: "rollingAvg",
              fieldId: "value",
              as: "average",
              frame: 7,
              warmup: "partial",
              partitionBy: [],
              order: [{ fieldId: "time", direction: "asc", absent: "last" }],
            },
          },
        ],
        visualization: {
          mode: "preset",
          presetId: "line",
          presetVersion: 1,
          bindings: {
            time: [{ datasetId: "smooth", fieldId: "time" }],
            value: [
              { datasetId: "smooth", fieldId: "value" },
              { datasetId: "smooth", fieldId: "average" },
            ],
          },
        },
      });
      expect(
        inferCanvasCardSchema(savedMovingAvgCard).get("smooth"),
      ).toMatchObject({ status: "known" });
    }

    // Saved cards composing daily counts -> lag(1) or lead(1) -> 7-day rollingAvg
    // preserve type/unit/eligibility provenance while rejecting shifted rates/durations
    // and prior averages.
    const makeShiftedAverageCard = (
      definitionId: string,
      shiftOp: "lag" | "lead",
      downstream: {
        kind: "window" | "group";
        operation:
          "rollingAvg" | "cumulativeAvg" | "rollingSum" | "avg" | "sum";
      },
    ) =>
      dashboardCardV2Schema.parse({
        id: `saved-${shiftOp}-${downstream.operation}-${definitionId.replaceAll(".", "-")}`,
        queries: [
          {
            id: "trend",
            kind: "fixed",
            definitionId,
            shape: "time-series",
            source: { type: "site", siteId: "s1" },
            context: { filterMode: "inherit", scopePreference: "auto" },
          },
        ],
        transforms: [
          {
            id: "shifted",
            kind: "window",
            inputs: ["trend"],
            params: {
              operation: shiftOp,
              fieldId: "value",
              as: "shifted_value",
              offset: 1,
              partitionBy: [],
              order: [{ fieldId: "time", direction: "asc", absent: "last" }],
            },
          },
          downstream.kind === "window"
            ? {
                id: "smooth",
                kind: "window",
                inputs: ["shifted"],
                params: {
                  operation: downstream.operation,
                  fieldId: "shifted_value",
                  as: "average",
                  ...(downstream.operation === "rollingAvg" ||
                  downstream.operation === "rollingSum"
                    ? { frame: 7, warmup: "partial" }
                    : {}),
                  partitionBy: [],
                  order: [
                    { fieldId: "time", direction: "asc", absent: "last" },
                  ],
                },
              }
            : {
                id: "smooth",
                kind: "group",
                inputs: ["shifted"],
                params: {
                  keys: [],
                  measures: [
                    {
                      as: "average",
                      fieldId: "shifted_value",
                      operator: downstream.operation,
                    },
                  ],
                },
              },
        ],
        visualization: {
          mode: "preset",
          presetId: "line",
          presetVersion: 1,
          bindings: {},
        },
      });

    for (const shiftOp of ["lag", "lead"] as const) {
      for (const definitionId of [
        "traffic.views",
        "traffic.visitors",
        "traffic.sessions",
      ]) {
        const inferred = inferCanvasCardSchema(
          makeShiftedAverageCard(definitionId, shiftOp, {
            kind: "window",
            operation: "rollingAvg",
          }),
        );
        const shiftedSchema = inferred.get("shifted");
        expect(shiftedSchema).toMatchObject({ status: "known" });
        if (shiftedSchema?.status === "known") {
          expect(
            shiftedSchema.columns.find((c) => c.id === "shifted_value"),
          ).toMatchObject({
            type: "integer",
            unit: "count",
            aggregation: `result:${shiftOp}`,
            additivity: "non-additive",
            equalWeightAverageable: true,
          });
        }
        const smoothSchema = inferred.get("smooth");
        expect(smoothSchema).toMatchObject({ status: "known" });
        if (smoothSchema?.status === "known") {
          const avgCol = smoothSchema.columns.find((c) => c.id === "average");
          expect(avgCol).toMatchObject({
            type: "number",
            unit: "count",
            aggregation: "result:rollingAvg",
            additivity: "non-additive",
          });
          expect(avgCol?.equalWeightAverageable).toBeUndefined();
        }
        expect(
          inferCanvasCardSchema(
            makeShiftedAverageCard(definitionId, shiftOp, {
              kind: "window",
              operation: "cumulativeAvg",
            }),
          ).get("smooth"),
        ).toMatchObject({ status: "known" });
        expect(
          inferCanvasCardSchema(
            makeShiftedAverageCard(definitionId, shiftOp, {
              kind: "group",
              operation: "avg",
            }),
          ).get("smooth"),
        ).toMatchObject({ status: "known" });
        // Shifted counts remain non-additive for sums.
        expect(
          inferCanvasCardSchema(
            makeShiftedAverageCard(definitionId, shiftOp, {
              kind: "window",
              operation: "rollingSum",
            }),
          ).get("smooth"),
        ).toMatchObject({ status: "error", code: "unsupported_shape" });
        expect(
          inferCanvasCardSchema(
            makeShiftedAverageCard(definitionId, shiftOp, {
              kind: "group",
              operation: "sum",
            }),
          ).get("smooth"),
        ).toMatchObject({ status: "error", code: "unsupported_shape" });
      }

      // Negative: shifted rates, ratios, and duration means are rejected.
      for (const definitionId of [
        "traffic.bounce-rate",
        "traffic.avg-duration",
        "traffic.views-per-session",
      ]) {
        const rolling = inferCanvasCardSchema(
          makeShiftedAverageCard(definitionId, shiftOp, {
            kind: "window",
            operation: "rollingAvg",
          }),
        );
        const shiftedSchema = rolling.get("shifted");
        expect(shiftedSchema).toMatchObject({ status: "known" });
        if (shiftedSchema?.status === "known") {
          expect(
            shiftedSchema.columns.find((c) => c.id === "shifted_value")
              ?.equalWeightAverageable,
          ).toBeUndefined();
        }
        expect(rolling.get("smooth")).toMatchObject({
          status: "error",
          code: "unsupported_shape",
        });
        expect(
          inferCanvasCardSchema(
            makeShiftedAverageCard(definitionId, shiftOp, {
              kind: "group",
              operation: "avg",
            }),
          ).get("smooth"),
        ).toMatchObject({ status: "error", code: "unsupported_shape" });
      }

      // Negative: shifting an already-averaged rollingAvg output cannot be re-averaged.
      const reaveragedAfterShift = dashboardCardV2Schema.parse({
        id: `reavg-after-${shiftOp}`,
        queries: [
          {
            id: "trend",
            kind: "fixed",
            definitionId: "traffic.visitors",
            shape: "time-series",
            source: { type: "site", siteId: "s1" },
            context: { filterMode: "inherit", scopePreference: "auto" },
          },
        ],
        transforms: [
          {
            id: "ma1",
            kind: "window",
            inputs: ["trend"],
            params: {
              operation: "rollingAvg",
              fieldId: "value",
              as: "ma7",
              frame: 7,
              partitionBy: [],
              order: [{ fieldId: "time", direction: "asc", absent: "last" }],
            },
          },
          {
            id: "shifted",
            kind: "window",
            inputs: ["ma1"],
            params: {
              operation: shiftOp,
              fieldId: "ma7",
              as: "shifted_ma7",
              offset: 1,
              partitionBy: [],
              order: [{ fieldId: "time", direction: "asc", absent: "last" }],
            },
          },
          {
            id: "ma2",
            kind: "window",
            inputs: ["shifted"],
            params: {
              operation: "rollingAvg",
              fieldId: "shifted_ma7",
              as: "bad_reavg",
              frame: 7,
              partitionBy: [],
              order: [{ fieldId: "time", direction: "asc", absent: "last" }],
            },
          },
        ],
        visualization: {
          mode: "preset",
          presetId: "line",
          presetVersion: 1,
          bindings: {},
        },
      });
      expect(
        inferCanvasCardSchema(reaveragedAfterShift).get("ma2"),
      ).toMatchObject({ status: "error", code: "unsupported_shape" });
    }
  });

  it("disallows equal-weight averages on estimated gapFill modes while preserving empty gapFill", () => {
    const makeGapFilledAvgCard = (
      metric: "visitors" | "sessions" | "views",
      missing: "empty" | "previous" | "next" | "linear",
      downstream:
        | { kind: "window"; operation: "rollingAvg" | "cumulativeAvg" }
        | { kind: "group"; operation: "avg" },
    ) =>
      dashboardCardV2Schema.parse({
        id: `gapfill-${missing}-${downstream.operation}`,
        queries: [
          {
            id: "trend",
            kind: "explore",
            source: { type: "site", siteId: "s1" },
            context: { filterMode: "inherit", scopePreference: "auto" },
            definition: {
              source: "visit",
              dimensions: [
                { id: "time", field: { kind: "visit", field: "visitedAt" } },
              ],
              interval: "day",
              measures: [{ id: "value", operation: "metric", metric }],
            },
          },
        ],
        transforms: [
          {
            id: "filled",
            kind: "gapFill",
            inputs: ["trend"],
            params: { timeField: "time", missing },
          },
          downstream.kind === "window"
            ? {
                id: "avg",
                kind: "window",
                inputs: ["filled"],
                params: {
                  operation: downstream.operation,
                  fieldId: "value",
                  as: "avg_value",
                  ...(downstream.operation === "rollingAvg"
                    ? { frame: 7 }
                    : {}),
                  partitionBy: [],
                  order: [
                    { fieldId: "time", direction: "asc", absent: "last" },
                  ],
                },
              }
            : {
                id: "avg",
                kind: "group",
                inputs: ["filled"],
                params: {
                  keys: [],
                  measures: [
                    { operator: "avg", fieldId: "value", as: "avg_value" },
                  ],
                },
              },
        ],
        visualization: {
          mode: "preset",
          presetId: "line",
          presetVersion: 1,
          bindings: {},
        },
      });

    for (const metric of ["visitors", "sessions", "views"] as const) {
      for (const missing of ["previous", "next", "linear"] as const) {
        const rolling = inferCanvasCardSchema(
          makeGapFilledAvgCard(metric, missing, {
            kind: "window",
            operation: "rollingAvg",
          }),
        );
        const filledSchema = rolling.get("filled");
        expect(filledSchema).toMatchObject({ status: "known" });
        if (filledSchema?.status === "known") {
          expect(
            filledSchema.columns.find((c) => c.id === "value"),
          ).toMatchObject({
            aggregation: metric,
            additivity: "non-additive",
            equalWeightAverageable: false,
          });
        }
        expect(rolling.get("avg")).toMatchObject({
          status: "error",
          code: "unsupported_shape",
        });
        expect(
          inferCanvasCardSchema(
            makeGapFilledAvgCard(metric, missing, {
              kind: "window",
              operation: "cumulativeAvg",
            }),
          ).get("avg"),
        ).toMatchObject({ status: "error", code: "unsupported_shape" });
        expect(
          inferCanvasCardSchema(
            makeGapFilledAvgCard(metric, missing, {
              kind: "group",
              operation: "avg",
            }),
          ).get("avg"),
        ).toMatchObject({ status: "error", code: "unsupported_shape" });
      }

      // Empty gapFill preserves observed-period semantics and remains eligible.
      for (const downstream of [
        { kind: "window", operation: "rollingAvg" } as const,
        { kind: "window", operation: "cumulativeAvg" } as const,
        { kind: "group", operation: "avg" } as const,
      ]) {
        const inferred = inferCanvasCardSchema(
          makeGapFilledAvgCard(metric, "empty", downstream),
        );
        const filledSchema = inferred.get("filled");
        expect(filledSchema).toMatchObject({ status: "known" });
        if (filledSchema?.status === "known") {
          expect(
            filledSchema.columns.find((c) => c.id === "value")
              ?.equalWeightAverageable,
          ).toBeUndefined();
        }
        expect(inferred.get("avg")).toMatchObject({ status: "known" });
      }
    }

    // Repeated/rekeyed paths must preserve explicit denial during static schema
    // inference (unpivot of duplicated estimated visitors, mixed observed +
    // estimated unpivot where source[0] is eligible, group-key, pivot rowField).
    const makeUnpivotedGapFillCard = (
      mode: "duplicate-estimated" | "mixed-observed-first",
      downstream:
        | { kind: "group"; operation: "avg" }
        | { kind: "window"; operation: "rollingAvg" | "cumulativeAvg" },
    ) => {
      const prefix =
        mode === "duplicate-estimated"
          ? [
              {
                id: "filled",
                kind: "gapFill" as const,
                inputs: ["trend"],
                params: { timeField: "time", missing: "previous" as const },
              },
              {
                id: "proj",
                kind: "project" as const,
                inputs: ["filled"],
                params: {
                  fields: [
                    { fieldId: "time" },
                    { fieldId: "value", as: "a" },
                    { fieldId: "value", as: "b" },
                  ],
                },
              },
              {
                id: "unpivoted",
                kind: "unpivot" as const,
                inputs: ["proj"],
                params: {
                  keyFields: ["time"],
                  fields: ["a", "b"],
                  nameField: "name",
                  valueField: "unpivoted_value",
                },
              },
            ]
          : [
              {
                id: "obs",
                kind: "gapFill" as const,
                inputs: ["trend"],
                params: { timeField: "time", missing: "empty" as const },
              },
              {
                id: "est",
                kind: "gapFill" as const,
                inputs: ["trend"],
                params: { timeField: "time", missing: "previous" as const },
              },
              {
                id: "obsProj",
                kind: "project" as const,
                inputs: ["obs"],
                params: {
                  fields: [{ fieldId: "time" }, { fieldId: "value", as: "a" }],
                },
              },
              {
                id: "estProj",
                kind: "project" as const,
                inputs: ["est"],
                params: {
                  fields: [{ fieldId: "time" }, { fieldId: "value", as: "b" }],
                },
              },
              {
                id: "aligned",
                kind: "align" as const,
                inputs: ["obsProj", "estProj"],
                params: {
                  mode: "inner" as const,
                  keys: [{ left: "time", right: "time" }],
                  matchAbsent: "never" as const,
                  broadcast: "none" as const,
                  rightFields: [{ fieldId: "b", as: "b" }],
                },
              },
              {
                id: "unpivoted",
                kind: "unpivot" as const,
                inputs: ["aligned"],
                params: {
                  keyFields: ["time"],
                  fields: ["a", "b"],
                  nameField: "name",
                  valueField: "unpivoted_value",
                },
              },
            ];
      return dashboardCardV2Schema.parse({
        id: `unpivoted-gapfill-${mode}-${downstream.operation}`,
        queries: [
          {
            id: "trend",
            kind: "explore",
            source: { type: "site", siteId: "s1" },
            context: { filterMode: "inherit", scopePreference: "auto" },
            definition: {
              source: "visit",
              dimensions: [
                { id: "time", field: { kind: "visit", field: "visitedAt" } },
              ],
              interval: "day",
              measures: [
                { id: "value", operation: "metric", metric: "visitors" },
              ],
            },
          },
        ],
        transforms: [
          ...prefix,
          downstream.kind === "window"
            ? {
                id: "avg",
                kind: "window",
                inputs: ["unpivoted"],
                params: {
                  operation: downstream.operation,
                  fieldId: "unpivoted_value",
                  as: "smooth",
                  ...(downstream.operation === "rollingAvg"
                    ? { frame: 3 }
                    : {}),
                  partitionBy: ["name"],
                  order: [
                    {
                      fieldId: "time",
                      direction: "asc",
                      absent: "last",
                    },
                  ],
                },
              }
            : {
                id: "avg",
                kind: "group",
                inputs: ["unpivoted"],
                params: {
                  keys: [],
                  measures: [
                    {
                      operator: "avg",
                      fieldId: "unpivoted_value",
                      as: "mean_val",
                    },
                  ],
                },
              },
        ],
        visualization: {
          mode: "preset",
          presetId: "line",
          presetVersion: 1,
          bindings: {},
        },
      });
    };

    for (const mode of [
      "duplicate-estimated",
      "mixed-observed-first",
    ] as const) {
      for (const downstream of [
        { kind: "group", operation: "avg" } as const,
        { kind: "window", operation: "rollingAvg" } as const,
        { kind: "window", operation: "cumulativeAvg" } as const,
      ]) {
        const inferred = inferCanvasCardSchema(
          makeUnpivotedGapFillCard(mode, downstream),
        );
        const unpivoted = inferred.get("unpivoted");
        expect(unpivoted).toMatchObject({ status: "known" });
        if (unpivoted?.status === "known") {
          expect(
            unpivoted.columns.find((c) => c.id === "unpivoted_value"),
          ).toMatchObject({
            aggregation: "visitors",
            additivity: "non-additive",
            equalWeightAverageable: false,
          });
        }
        expect(inferred.get("avg")).toMatchObject({
          status: "error",
          code: "unsupported_shape",
        });
      }
    }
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
