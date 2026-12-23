import { describe, expect, it } from "vitest";

import { specPlane } from "@/components/dashboard/custom-dashboards/canvas-plot-layer";
import { buildCanvasViewModel } from "@/components/dashboard/custom-dashboards/canvas-view-model";
import {
  type DatasetColumn,
  type DatasetTable,
  datasetValue as value,
} from "@/lib/analytics/dataset";
import {
  compileCanvasVisualization,
  specVisualizationSchema,
} from "@/lib/custom-dashboards/contract/visualization-v2";
import { getMessages } from "@/lib/i18n/messages";

const column = (
  id: string,
  type: DatasetColumn["type"],
  unit: DatasetColumn["unit"],
  role: DatasetColumn["role"] = "measure",
): DatasetColumn => ({
  id,
  label: id,
  type,
  unit,
  role,
  aggregation: null,
  additivity: "unknown",
  nullable: false,
  semanticType: null,
});
const columns = [
  column("t", "instant", "epoch-ms", "dimension"),
  column("g", "string", null, "dimension"),
  column("y", "integer", "count"),
  column("bound", "integer", "count"),
  column("ms", "decimal", "ms"),
  column("opacity", "decimal", "ratio"),
  column("zero", "integer", "count"),
];
const table: DatasetTable = {
  id: "result",
  kind: "table",
  columns,
  rows: ["astra", "luna"].flatMap((group, ix) =>
    [1, 2].map((n) => ({
      key: [value(group), value(n)],
      values: {
        t: value(1_765_000_000_000 + n * 86_400_000),
        g: value(group),
        y: value(ix + n),
        bound: value(ix + n + 10),
        ms: value("12.5"),
        opacity: value("0.5"),
        zero: value(0),
      },
    })),
  ),
  metadata: {
    factSource: "event",
    provenance: "raw",
    precision: "exact",
    completeness: "complete",
    grain: "day",
  },
};
const ref = (fieldId: string, datasetId = "result") => ({ datasetId, fieldId });
const mark = (id: string, kind: string, channels: unknown, extra = {}) => ({
  id,
  mark: kind,
  channels,
  ...extra,
});
const spec = (layers: readonly unknown[], extra = {}) =>
  specVisualizationSchema.parse({
    mode: "spec",
    specVersion: 1,
    coordinate: "cartesian",
    layers,
    ...extra,
  });
const good = { x: ref("t"), y: ref("y") };
const layered = [mark("line", "line", good), mark("area", "area", good)];
const facets = { composition: { kind: "facet", by: ref("g"), visible: 2 } };

function plane(visual: ReturnType<typeof spec>, group?: string) {
  const model = buildCanvasViewModel(visual, [table], [], "bigCube");
  return specPlane(
    { model, size: "bigCube", locale: "en", messages: getMessages("en") },
    group ? value(group) : undefined,
  );
}
describe("Shared spec compiler and typed native geometry", () => {
  it("renders distinct real rows for both layers in each facet, plus a scalar annotation", () => {
    const visual = spec(
      [
        ...layered,
        mark("ref", "rule", {}, { reference: { value: 2, label: "Guide" } }),
      ],
      facets,
    );
    expect(compileCanvasVisualization(visual, "bigCube").ok).toBe(true);
    expect(plane(visual, "astra")).toMatchObject({
      layers: [{ key: "line" }, { key: "area" }],
      rows: [
        { line: 1, area: 1 },
        { line: 2, area: 2 },
      ],
      referenceLines: [{ value: 2, label: "Guide" }],
    });
    expect(plane(visual, "luna")).toMatchObject({
      rows: [
        { line: 2, area: 2 },
        { line: 3, area: 3 },
      ],
    });
  });

  it("renders paired numeric ranges and one per-cell paint/size/opacity encoding", () => {
    const visual = spec(
      [
        mark("range", "band", { ...good, y2: ref("bound") }),
        mark("points", "point", {
          ...good,
          fill: ref("g"),
          size: ref("y"),
          opacity: ref("opacity"),
        }),
      ],
      {
        ...facets,
        scales: [
          { axis: "x", type: "time" },
          { axis: "color", type: "ordinal" },
          { axis: "size", type: "sqrt" },
        ],
      },
    );
    expect(plane(visual, "luna")).toMatchObject({
      rows: [
        { range: [2, 12], points: 2 },
        { range: [3, 13], points: 3 },
      ],
    });
    expect(plane(visual, "luna")?.layers[1]?.dynamic?.size).toBe(2);
  });

  it.each([
    [
      "unbound range",
      [mark("range", "band", good)],
      {},
      "ROLE_REQUIRED",
      ["layers", 0, "channels", "y2"],
    ],
    [
      "ignored duplicate paint",
      [mark("bar", "bar", { ...good, color: ref("g"), fill: ref("g") })],
      {},
      "ROLE_CARDINALITY",
      ["layers", 0, "channels"],
    ],
    [
      "wrong source within layer",
      [mark("line", "line", { ...good, y: ref("y", "another") })],
      {},
      "INVALID_LAYOUT",
      ["layers", 0, "channels", "y"],
    ],
    [
      "reference cannot be bound",
      [
        ...layered,
        mark("ann", "text", { y: ref("y") }, { reference: { value: 3 } }),
      ],
      {},
      "ROLE_FORBIDDEN",
      ["layers", 2, "channels", "y"],
    ],
    [
      "reference axis is not rendered",
      [
        ...layered,
        mark("ann", "rule", {}, { axis: "right", reference: { value: 3 } }),
      ],
      {},
      "INVALID_LAYOUT",
      ["layers", 2, "axis"],
    ],
    [
      "orphan scale",
      layered,
      { scales: [{ axis: "color", type: "linear" }] },
      "INVALID_LAYOUT",
      ["scales", 0, "axis"],
    ],
    [
      "unsupported Y scale",
      layered,
      { scales: [{ axis: "left", type: "time" }] },
      "MARK_NOT_SUPPORTED",
      ["scales", 0, "type"],
    ],
    [
      "incompatible threshold",
      [mark("points", "point", { ...good, size: ref("y") })],
      { scales: [{ axis: "size", type: "threshold" }] },
      "SCALE_DOMAIN",
      ["scales", 0, "domain"],
    ],
    [
      "categorical domain",
      [mark("points", "point", { ...good, fill: ref("g") })],
      {
        scales: [
          { axis: "color", type: "ordinal", domain: { min: 0, max: 1 } },
        ],
      },
      "SCALE_DOMAIN",
      ["scales", 0, "domain"],
    ],
    [
      "different facet dataset",
      layered,
      { composition: { kind: "facet", by: ref("g", "another"), visible: 2 } },
      "INVALID_LAYOUT",
      ["composition", "by"],
    ],
  ] as const)(
    "rejects %s in the compiler without rows and in the renderer",
    (_, layers, extra, code, path) => {
      const visual = spec(layers, extra);
      expect(compileCanvasVisualization(visual, "bigCube")).toMatchObject({
        ok: false,
        issues: expect.arrayContaining([
          expect.objectContaining({ code, path }),
        ]),
      });
      expect(plane(visual)).toBeNull();
    },
  );

  it.each([
    [
      [mark("line", "line", { x: ref("t"), y: ref("unknown") })],
      {},
      "FIELD_UNKNOWN",
      ["layers", 0, "channels", "y"],
    ],
    [
      [mark("line", "line", { x: ref("g"), y: ref("g") })],
      { scales: [{ axis: "x", type: "time" }] },
      "FIELD_TYPE",
      ["layers", 0, "channels", "x"],
    ],
    [
      [mark("end", "band", { ...good, y2: ref("ms") })],
      {},
      "INCOMPATIBLE_UNIT",
      ["layers", 0, "channels", "y2"],
    ],
    [
      [...layered, mark("bad", "line", { x: ref("g"), y: ref("y") })],
      {},
      "INVALID_LAYOUT",
      ["layers", 2, "channels", "x"],
    ],
    [
      [mark("p", "point", { ...good, shape: ref("y") })],
      {},
      "FIELD_TYPE",
      ["layers", 0, "channels", "shape"],
    ],
    [
      [mark("p", "point", { ...good, color: ref("g") })],
      { scales: [{ axis: "color", type: "linear" }] },
      "FIELD_TYPE",
      ["scales", 0, "type"],
    ],
  ] as const)(
    "reports typed metadata issues even with zero rows (%s)",
    (layers, extra, code, path) => {
      const visual = spec(layers, extra);
      const model = buildCanvasViewModel(
        visual,
        [{ ...table, rows: [] }],
        [],
        "bigCube",
      );
      expect(model.issues).toContainEqual(
        expect.objectContaining({ code, path }),
      );
    },
  );

  it("keeps a positive-only scale valid without observations but rejects observed zero", () => {
    const visual = spec(
      [mark("line", "line", { x: ref("t"), y: ref("zero") })],
      {
        scales: [{ axis: "left", type: "log" }],
      },
    );
    expect(
      buildCanvasViewModel(visual, [{ ...table, rows: [] }], [], "bigCube")
        .issues,
    ).toEqual([]);
    const observed = buildCanvasViewModel(visual, [table], [], "bigCube");
    expect(observed.issues).toContainEqual(
      expect.objectContaining({
        code: "SCALE_DOMAIN",
        path: ["scales", 0, "domain"],
      }),
    );
  });
});
