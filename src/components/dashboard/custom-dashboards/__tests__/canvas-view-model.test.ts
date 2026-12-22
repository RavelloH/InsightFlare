import { describe, expect, it } from "vitest";

import {
  boundCanvasField,
  buildCanvasViewModel,
  canvasInterval,
  canvasNativeSpecProjection,
  canvasNumber,
  canvasScalar,
  formatCanvasCell,
  formatCanvasFieldCell,
  hasCanvasCompletePartition,
  sameCanvasDataset,
} from "@/components/dashboard/custom-dashboards/canvas-view-model";
import {
  createDatasetKey,
  type DatasetColumn,
  type DatasetTable,
  datasetValue as cell,
} from "@/lib/analytics/dataset";
import {
  presetVisualizationSchema,
  specVisualizationSchema,
  type VisualizationV2,
} from "@/lib/custom-dashboards/contract/visualization-v2";

const category: DatasetColumn = {
  id: "category",
  label: "Category",
  role: "dimension",
  type: "string",
  unit: null,
  nullable: false,
  aggregation: null,
  additivity: "unknown",
  semanticType: "category",
  dimensionIdentity: "event.property:model",
};
const weight: DatasetColumn = {
  id: "weight",
  label: "Count",
  role: "measure",
  type: "integer",
  unit: "count",
  nullable: true,
  aggregation: "count",
  additivity: "additive",
  semanticType: "count",
};
const dataset: DatasetTable = {
  id: "items",
  kind: "table",
  columns: [category, weight],
  rows: [
    { key: [cell("a")], values: { category: cell("a"), weight: cell(0) } },
    { key: [cell("b")], values: { category: cell("b"), weight: cell(12) } },
  ],
  totals: { weight: cell(12) },
  metadata: {
    factSource: "event",
    precision: "exact",
    completeness: "complete",
    provenance: "raw",
    totalBasis: "independent-query",
  },
};
const config: VisualizationV2 = presetVisualizationSchema.parse({
  mode: "preset",
  presetId: "donut",
  presetVersion: 1,
  bindings: {
    category: [{ datasetId: "items", fieldId: "category" }],
    weight: [{ datasetId: "items", fieldId: "weight" }],
  },
});
const ref = { datasetId: dataset.id, fieldId: weight.id };

describe("Canvas display projection", () => {
  it("never aliases missing, null, number or exact strings", () => {
    const value = cell("9007199254740993");
    expect(
      new Set(
        [cell(undefined), cell(null), cell(0), cell("0")].map((c) =>
          createDatasetKey([c]),
        ),
      ).size,
    ).toBe(4);
    expect(canvasNumber(value, weight)).toEqual({
      value: 9007199254740992,
      approximated: true,
    });
    expect(formatCanvasCell(value, "en", weight)).toBe("9007199254740993");
    expect(
      canvasNumber(cell("1e-9999"), { ...weight, type: "decimal" }),
    ).toBeNull();
    expect(canvasNumber(cell(null), weight)).toBeNull();
  });

  it("uses independent totals and rejects partial, duplicate, mismatched and non-additive partitions", () => {
    const field = boundCanvasField([dataset], ref)!;
    expect(canvasScalar(field)).toEqual(cell(12));
    expect(hasCanvasCompletePartition(field)).toBe(true);
    for (const rejected of [
      {
        ...dataset,
        metadata: { ...dataset.metadata, completeness: "partial" as const },
      },
      {
        ...dataset,
        metadata: { ...dataset.metadata, totalBasis: "computed" as const },
      },
      { ...dataset, metadata: { ...dataset.metadata, truncated: true } },
      {
        ...dataset,
        metadata: { ...dataset.metadata, precision: "unknown" as const },
      },
      { ...dataset, totals: { weight: cell(11) } },
      { ...dataset, rows: [...dataset.rows, dataset.rows[0]!] },
      {
        ...dataset,
        columns: [category, { ...weight, additivity: "non-additive" as const }],
      },
    ])
      expect(
        hasCanvasCompletePartition(boundCanvasField([rejected], ref)!),
      ).toBe(false);
  });

  it("accepts verified computed partitions with an exact integer-string sum", () => {
    const computed: DatasetTable = {
      ...dataset,
      metadata: {
        ...dataset.metadata,
        totalBasis: "computed",
        additivePartitionFields: ["weight"],
      },
      totals: { weight: cell("9007199254740993") },
      rows: [
        dataset.rows[0]!,
        {
          ...dataset.rows[1]!,
          values: { category: cell("b"), weight: cell("9007199254740992") },
        },
        { key: [cell("c")], values: { category: cell("c"), weight: cell(1) } },
      ],
    };
    expect(hasCanvasCompletePartition(boundCanvasField([computed], ref)!)).toBe(
      true,
    );
    const different = {
      ...computed,
      totals: { weight: cell("9007199254740992") },
    };
    expect(
      hasCanvasCompletePartition(boundCanvasField([different], ref)!),
    ).toBe(false);
    const clipped = {
      ...computed,
      metadata: { ...computed.metadata, cursor: "next" },
    };
    expect(hasCanvasCompletePartition(boundCanvasField([clipped], ref)!)).toBe(
      false,
    );
  });

  it("surfaces honest precision and supported sizes before rendering", () => {
    expect(buildCanvasViewModel(config, [dataset], [], "cube").issues).toEqual(
      [],
    );
    const partial = {
      ...dataset,
      metadata: { ...dataset.metadata, completeness: "partial" as const },
    };
    const preview = buildCanvasViewModel(config, [partial], [], "cube");
    expect(preview.partial).toBe(true);
    expect(preview.issues.map(({ code }) => code)).toContain("FIELD_TYPE");
    const approx = {
      ...dataset,
      metadata: { ...dataset.metadata, precision: "approximate" as const },
    };
    expect(buildCanvasViewModel(config, [approx], [], "cube").approximate).toBe(
      true,
    );
    const definition = buildCanvasViewModel(config, [dataset], [], "cube");
    expect(definition.roles.weight?.[0]?.dataset).toBe(dataset);
    expect(
      sameCanvasDataset([
        definition.roles.weight?.[0],
        definition.roles.category?.[0],
      ]),
    ).toBe(dataset);
  });

  it("projects an applicable typed freeform mark without trusting its preset hint", () => {
    const axis = { datasetId: "items", fieldId: "category" } as const;
    const spec = specVisualizationSchema.parse({
      mode: "spec",
      specVersion: 1,
      coordinate: "matrix",
      presetHint: "waffle",
      layers: [
        {
          id: "realRect",
          mark: "rect",
          channels: { x: axis, y: axis, color: ref },
        },
      ],
    });
    const model = buildCanvasViewModel(spec, [dataset], [], "bigCube");
    expect(model.issues).toEqual([]);
    expect(model.presetId).toBe("heatmap");
    expect(model.roles.value?.[0]?.column.id).toBe("weight");
    const miss = specVisualizationSchema.parse({
      ...spec,
      layers: [{ id: "bogus", mark: "point", channels: { x: axis, y: axis } }],
    });
    expect(
      buildCanvasViewModel(miss, [dataset], [], "bigCube").issues.map(
        ({ code }) => code,
      ),
    ).toContain("MARK_NOT_SUPPORTED");
  });

  it("changes display preference without changing saved values or precision", () => {
    const percent = presetVisualizationSchema.parse({
      ...config,
      overrides: [{ ref, style: { format: "percent" } }],
    });
    const field = boundCanvasField([dataset], ref)!;
    expect(formatCanvasFieldCell(cell(0.125), "en", field, percent)).toBe(
      "12.5%",
    );
    expect(
      formatCanvasFieldCell(cell("9007199254740993"), "en", field, percent),
    ).toBe("900,719,925,474,099,300%");
    expect(field.column.unit).toBe("count");
  });
});

describe("Canvas authored coordinate projection and display invariants", () => {
  const categoryRef = { datasetId: dataset.id, fieldId: category.id };
  const instantRef = { datasetId: dataset.id, fieldId: "timestamp" };
  const intervalRef = (fieldId: string) => ({ datasetId: dataset.id, fieldId });
  const typed: DatasetTable = {
    ...dataset,
    columns: [
      ...dataset.columns,
      {
        ...category,
        id: "timestamp",
        label: "Time",
        type: "instant",
        unit: "epoch-ms",
        semanticType: "time-bucket",
      },
      { ...category, id: "xbin", label: "X bin", type: "interval" },
      { ...category, id: "ybin", label: "Y bin", type: "interval" },
    ],
  };
  const spec = (coordinate: string, layers: unknown[], extra = {}) =>
    specVisualizationSchema.parse({
      mode: "spec",
      specVersion: 1,
      coordinate,
      layers,
      ...extra,
    });
  const project = (coordinate: string, layers: unknown[], extra = {}) =>
    canvasNativeSpecProjection(spec(coordinate, layers, extra), [typed]);
  const mark = (kind: string, channels: object, extra = {}) => ({
    id: "mark",
    mark: kind,
    channels,
    ...extra,
  });

  it("projects the typed metric, table and text families without inventing field roles", () => {
    expect(project("metric", [mark("text", { y: ref })])).toEqual({
      presetId: "metric",
      bindings: { value: [ref] },
    });
    expect(
      project("metric", [
        mark("text", { label: ref }),
        { ...mark("text", { y: ref }), id: "detail" },
      ]),
    ).toEqual({ presetId: "metric-list", bindings: { values: [ref, ref] } });
    for (const item of [
      mark("bar", { y: ref }),
      mark("text", {}),
      mark("text", { x: ref }),
      mark("text", { y: ref }, { reference: { value: 5 } }),
    ])
      expect(project("metric", [item])).toBeNull();
    expect(
      project("table", [], {
        overrides: [
          { ref: categoryRef, style: {} },
          { ref, style: {} },
        ],
      }),
    ).toEqual({
      presetId: "table",
      bindings: { dimensions: [categoryRef], measures: [ref] },
    });
    expect(
      project("table", [], {
        overrides: [{ ref: { ...ref, datasetId: "missing" }, style: {} }],
      }),
    ).toBeNull();
    const note = spec("content", [
      mark("text", {}, { reference: { value: 0, label: "Fact note" } }),
    ]);
    expect(buildCanvasViewModel(note, [], [], "cube")).toMatchObject({
      family: "content",
      presetId: "text",
      contentText: "Fact note",
      issues: [],
    });
    expect(
      project("content", [
        mark(
          "text",
          { y: ref },
          { reference: { value: 0, label: "Fact note" } },
        ),
      ]),
    ).toBeNull();
  });

  it("routes radial, matrix, map, hierarchy and calendar marks by coordinates and typed channels", () => {
    const cases = [
      [
        "radial",
        mark("arc", { angle: ref, fill: categoryRef }),
        "pie",
        { category: [categoryRef], weight: [ref] },
      ],
      [
        "radial",
        mark("line", { angle: categoryRef, radius: ref }),
        "radar",
        { dimension: [categoryRef], value: [ref], series: [] },
      ],
      [
        "matrix",
        mark("point", {
          column: categoryRef,
          row: categoryRef,
          size: ref,
          color: ref,
        }),
        "bubble-matrix",
        { x: [categoryRef], y: [categoryRef], size: [ref], color: [ref] },
      ],
      [
        "matrix",
        mark("rect", {
          x: intervalRef("xbin"),
          y: intervalRef("ybin"),
          color: ref,
        }),
        "histogram-2d",
        {
          binX: [intervalRef("xbin")],
          binY: [intervalRef("ybin")],
          frequency: [ref],
        },
      ],
      [
        "calendar",
        mark("rect", { x: instantRef, fill: ref }),
        "calendar-heatmap",
        { date: [instantRef], value: [ref] },
      ],
      [
        "geographic",
        mark("point", { location: categoryRef, size: ref }),
        "geo-map",
        { location: [categoryRef], value: [ref] },
      ],
      [
        "hierarchy",
        mark("rect", { hierarchy: categoryRef, size: ref, color: ref }),
        "treemap",
        { hierarchy: [categoryRef], weight: [ref], color: [ref] },
      ],
      [
        "hierarchy",
        mark("arc", { hierarchy: categoryRef, size: ref }),
        "sunburst",
        { hierarchy: [categoryRef], weight: [ref] },
      ],
    ] as const;
    for (const [family, layer, presetId, bindings] of cases)
      expect(project(family, [layer], { presetHint: "metric" })).toEqual({
        presetId,
        bindings,
      });
    for (const impossible of [
      [mark("arc", { angle: categoryRef, color: categoryRef })],
      [mark("arc", { angle: ref, color: categoryRef, fill: categoryRef })],
      [
        mark(
          "arc",
          { angle: ref, fill: categoryRef },
          { reference: { value: 5 } },
        ),
      ],
      [],
    ])
      expect(project("radial", impossible)).toBeNull();
    expect(
      project("matrix", [mark("point", { x: categoryRef, size: ref })]),
    ).toBeNull();
    expect(
      project(
        "geographic",
        [mark("point", { location: categoryRef, size: ref })],
        { scales: [{ axis: "size", type: "sqrt" }] },
      ),
    ).toBeNull();
    const pieOfUnknownCounts = spec("radial", [
      mark("arc", { angle: ref, color: categoryRef }),
    ]);
    const clipped = {
      ...typed,
      metadata: { ...typed.metadata, totalBasis: "computed" as const },
    };
    expect(
      buildCanvasViewModel(pieOfUnknownCounts, [clipped], [], "cube").issues,
    ).toContainEqual(
      expect.objectContaining({
        code: "FIELD_TYPE",
        path: ["bindings", "weight", 0],
      }),
    );
  });

  it("includes only authored layer, facet and dedicated result sources in completeness", () => {
    const clipped = {
      ...typed,
      id: "pinned",
      metadata: {
        ...typed.metadata,
        cursor: "more",
        provenance: "mock" as const,
        precision: "unknown" as const,
      },
    };
    const pinned = { datasetId: clipped.id, fieldId: category.id };
    const markOnly = spec("cartesian", [
      mark("line", { x: instantRef, y: ref }),
    ]);
    const facet = spec("cartesian", markOnly.layers, {
      composition: { kind: "facet", by: pinned, visible: 2 },
    });
    expect(
      buildCanvasViewModel(markOnly, [typed, clipped], [], "bigCube"),
    ).toMatchObject({
      family: "cartesian",
      partial: false,
      mock: false,
      precisionUnknown: false,
    });
    expect(
      buildCanvasViewModel(facet, [typed, clipped], [], "bigCube"),
    ).toMatchObject({
      family: "cartesian",
      partial: true,
      mock: true,
      precisionUnknown: true,
    });
    const funnel = spec("funnel", [], {
      specialized: { kind: "funnel", datasetId: clipped.id },
    });
    expect(
      buildCanvasViewModel(funnel, [typed], [clipped], "bigCube"),
    ).toMatchObject({
      family: "funnel",
      partial: true,
      precisionUnknown: true,
      mock: true,
      issues: [],
    });
  });

  it("calls a comparison partial only when the period before is known to be cut", () => {
    const before = (metadata: Partial<typeof dataset.metadata>) =>
      buildCanvasViewModel(
        config,
        [dataset],
        [{ ...dataset, metadata: { ...dataset.metadata, ...metadata } }],
        "cube",
      ).partial;

    expect(before({ completeness: "unknown" })).toBe(false);
    expect(before({ completeness: "partial" })).toBe(true);
    expect(before({ truncated: true })).toBe(true);
    expect(before({ cursor: "next" })).toBe(true);
  });

  it("reports only the current and reference caveats of fields actually bound to a freeform table", () => {
    const table = spec("table", [], {
      overrides: [
        { ref: categoryRef, style: {} },
        { ref, style: {} },
      ],
    });
    const clippedTable = {
      ...typed,
      metadata: {
        ...typed.metadata,
        cursor: "more",
        provenance: "mock" as const,
        precision: "unknown" as const,
      },
    };
    const unrelated = { ...clippedTable, id: "unbound" };
    const quiet = {
      family: "table",
      issues: [],
      partial: false,
      mock: false,
      precisionUnknown: false,
    };
    const caveated = {
      ...quiet,
      partial: true,
      mock: true,
      precisionUnknown: true,
    };
    expect(
      buildCanvasViewModel(table, [typed, unrelated], [], "bigCube"),
    ).toMatchObject(quiet);
    expect(
      buildCanvasViewModel(table, [typed], [clippedTable], "bigCube"),
    ).toMatchObject(caveated);
    expect(
      buildCanvasViewModel(table, [clippedTable], [], "bigCube"),
    ).toMatchObject(caveated);
  });

  it("renders duration conversion, dates in report zone, numeric styles and typed empty states", () => {
    const elapsed = {
      ...weight,
      type: "number" as const,
      unit: "ms",
      semanticType: "duration" as const,
    };
    const dt = typed.columns.find(({ id }) => id === "timestamp")!;
    const timestamp = Date.UTC(2027, 0, 2, 2, 34);
    const scoped: DatasetTable = {
      ...typed,
      columns: [elapsed, dt],
      metadata: {
        ...typed.metadata,
        window: {
          fromMs: timestamp - 1,
          toMs: timestamp + 1,
          timeZone: "America/New_York",
        },
      },
    };
    const value = boundCanvasField([scoped], ref)!;
    const timeField = boundCanvasField([scoped], instantRef)!;
    const style = (style: object) =>
      presetVisualizationSchema.parse({
        ...config,
        overrides: [{ ref, style }],
      });
    expect(
      formatCanvasFieldCell(
        cell(2500),
        "en",
        value,
        style({ displayUnit: "s" }),
      ),
    ).toBe("2.5 s");
    expect(
      formatCanvasFieldCell(cell("779.0816876122083"), "en", value, style({})),
    ).toBe("779.08 ms");
    expect(
      formatCanvasFieldCell(
        cell("-779.0816876122083"),
        "en",
        value,
        style({ displayUnit: "s", decimals: 3 }),
      ),
    ).toBe("-0.779 s");
    const count = {
      ...value,
      column: { ...value.column, unit: "count", type: "integer" as const },
    };
    expect(
      formatCanvasFieldCell(
        cell("9007199254740993"),
        "en",
        count,
        style({ format: "integer" }),
      ),
    ).toBe("9,007,199,254,740,993");
    expect(formatCanvasFieldCell(cell("1018134"), "en", count, style({}))).toBe(
      "1,018,134",
    );
    expect(
      formatCanvasFieldCell(
        cell("9007199254740993"),
        "en",
        count,
        style({}),
        "compact",
      ),
    ).not.toContain("9,007,199");
    const mean = {
      ...value,
      column: {
        ...value.column,
        unit: null,
        aggregation: "avg",
        semanticType: null,
      },
    };
    expect(
      formatCanvasFieldCell(cell("922.987460815047"), "en", mean, style({})),
    ).toBe("922.99");
    expect(
      formatCanvasFieldCell(
        cell("922.987460815047"),
        "en",
        mean,
        style({ decimals: 4 }),
      ),
    ).toBe("922.9875");
    const sum = { ...mean, column: { ...mean.column, aggregation: "sum" } };
    expect(formatCanvasFieldCell(cell("0.125"), "en", sum, style({}))).toBe(
      "0.125",
    );
    const ratio = { ...value, column: { ...value.column, unit: "ratio" } };
    expect(formatCanvasFieldCell(cell("0.125"), "en", ratio, style({}))).toBe(
      "12.5%",
    );
    expect(
      formatCanvasFieldCell(
        cell("0.125"),
        "en",
        ratio,
        style({ displayUnit: "%", format: "percent", decimals: 2 }),
      ),
    ).toBe("12.5%");
    expect(
      formatCanvasFieldCell(
        cell("0.000000000000000001"),
        "en",
        count,
        style({ format: "full" }),
      ),
    ).toBe("0.000000000000000001");
    expect(
      formatCanvasFieldCell(
        cell("1270.34"),
        "en",
        count,
        style({ format: "compact", decimals: 1 }),
      ),
    ).toBe("1.3K");
    const minor = {
      ...value,
      column: {
        ...value.column,
        unit: "currency-minor:USD",
        type: "decimal" as const,
      },
    };
    expect(
      formatCanvasFieldCell(
        cell("-900719925474099337"),
        "en",
        minor,
        style({}),
      ),
    ).toMatch(/^-USD\s9,007,199,254,740,993\.37$/);
    const usd = {
      ...value,
      column: {
        ...value.column,
        unit: "currency:USD",
        type: "decimal" as const,
      },
    };
    expect(
      formatCanvasFieldCell(cell("9007199254740993.37"), "en", usd, style({})),
    ).toMatch(/^USD\s9,007,199,254,740,993\.37$/);
    const jpy = { ...usd, column: { ...usd.column, unit: "currency:JPY" } };
    expect(formatCanvasFieldCell(cell("123.46"), "en", jpy, style({}))).toMatch(
      /^JPY\s123$/,
    );
    expect(formatCanvasFieldCell(cell(2500), "en", value, style({}))).toBe(
      "2.5 sec",
    );
    expect(
      formatCanvasFieldCell(
        cell(1270),
        "en",
        value,
        style({ format: "compact", decimals: 1 }),
      ),
    ).toBe("1.3K");
    expect(
      formatCanvasFieldCell(
        cell(12.61),
        "en",
        value,
        style({ format: "integer" }),
      ),
    ).toBe("13");
    expect(
      formatCanvasFieldCell(
        cell(12.625),
        "en",
        value,
        style({ format: "decimal", decimals: 1 }),
      ),
    ).toBe("12.6");
    expect(
      formatCanvasFieldCell(cell(timestamp), "en", timeField, config),
    ).toContain("Jan 1");
    expect(formatCanvasCell(cell(timestamp), "en", dt)).toContain("Jan 2");
    expect(formatCanvasCell(cell(null), "en")).toBe("\u2205");
    expect(formatCanvasCell(cell(true), "en")).toBe("true");
    const interval = { lower: 5, upper: 15, upperInclusive: false };
    expect(canvasInterval(cell(interval))).toEqual(interval);
    expect(formatCanvasCell(cell(interval), "en")).toBe("[5, 15)");
    expect(canvasScalar(undefined)).toEqual(cell(undefined));
    expect(
      buildCanvasViewModel(style({ displayUnit: "B" }), [scoped], [], "cube")
        .issues,
    ).toContainEqual(
      expect.objectContaining({
        code: "INCOMPATIBLE_UNIT",
        path: ["overrides", 0, "style", "displayUnit"],
      }),
    );
  });

  it("does not let partial integer or signed/unknown fractions look like exact whole-population slices", () => {
    const rows = (values: (number | null)[]) =>
      values.map((value, index) => ({
        key: [cell(index)],
        values: { category: cell(String(index)), weight: cell(value) },
      }));
    const complete = (
      values: (number | null)[],
      total: number | undefined,
      computed = false,
    ) => {
      const source: DatasetTable = {
        ...dataset,
        columns: [category, { ...weight, type: "number" }],
        rows: rows(values),
        totals: total === undefined ? undefined : { weight: cell(total) },
        metadata: {
          ...dataset.metadata,
          ...(computed
            ? { totalBasis: "computed", additivePartitionFields: [weight.id] }
            : {}),
        },
      };
      return hasCanvasCompletePartition(boundCanvasField([source], ref)!);
    };
    expect(complete([0.1, 0.2], 0.3)).toBe(true);
    expect(complete([0.1, 0.2], 0.3, true)).toBe(false);
    expect(complete([0.1, -0.1], 0.1)).toBe(false);
    expect(complete([0.1, -0.1], -0.1)).toBe(false);
    expect(complete([null, 1], 1)).toBe(false);
    expect(complete([1], undefined)).toBe(false);
  });
});
