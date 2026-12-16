import { describe, expect, it } from "vitest";

import {
  type CanvasTransform,
  canvasTransformSchema,
  executeCanvasComparisonTransforms,
  executeCanvasTransforms,
} from "@/lib/analytics/canvas-transforms";
import type {
  DatasetColumn,
  DatasetRow,
  DatasetTable,
  DatasetValue,
} from "@/lib/analytics/dataset";

const v = (value: string | number | boolean): DatasetValue => ({
  kind: "value",
  value,
});
const missing = { kind: "missing" } as const;
const nul = { kind: "null" } as const;
const row = (
  key: DatasetValue[],
  values: Record<string, DatasetValue>,
): DatasetRow => ({ key, values });
const dim = (
  id: string,
  type: DatasetColumn["type"] = "string",
): DatasetColumn => ({
  id,
  label: id,
  type,
  role: "dimension",
  unit: null,
  nullable: true,
  aggregation: null,
  additivity: "unknown",
  semanticType: null,
  dimensionIdentity: id,
});
const measure = (id: string, additive = true): DatasetColumn => ({
  id,
  label: id,
  type: "number",
  role: "measure",
  unit: "count",
  nullable: true,
  aggregation: additive ? "sum" : "distinct",
  additivity: additive ? "additive" : "non-additive",
  semanticType: "count",
});
const hour = 3_600_000;
const metadata: DatasetTable["metadata"] = {
  factSource: "event",
  precision: "exact",
  completeness: "complete",
  provenance: "raw",
  window: { fromMs: 0, toMs: 100 * hour, timeZone: "America/New_York" },
  grain: "day",
};
const table = (
  id: string,
  columns: readonly DatasetColumn[],
  rows: readonly DatasetRow[],
  totals?: DatasetTable["totals"],
): DatasetTable => ({
  id,
  kind: "table",
  metadata,
  columns,
  rows,
  ...(totals ? { totals } : {}),
});

const ordering = (fieldId: string) =>
  [{ fieldId, direction: "asc", absent: "last" }] as const;
const read = (
  result: ReturnType<typeof executeCanvasTransforms>,
  id: string,
) => {
  if (!result.ok) throw Error(JSON.stringify(result.issue));
  return result.datasets.get(id) as DatasetTable;
};
const step = (input: unknown): CanvasTransform =>
  canvasTransformSchema.parse(input);
const itemRows = [
  row([v("a"), v("x")], { k: v("a"), category: v("x"), value: v(4) }),
  row([v("a"), v("y")], { k: v("a"), category: v("y"), value: v(3) }),
  row([v("b"), v("x")], { k: v("b"), category: v("x"), value: v(1) }),
  row([v("b"), v("z")], { k: v("b"), category: v("z"), value: v(2) }),
];
const itemData = table(
  "q",
  [dim("k"), dim("category"), measure("value")],
  itemRows,
  { value: v(10) },
);
const items: DatasetTable = {
  ...itemData,
  metadata: {
    ...metadata,
    totalBasis: "independent-query",
    additivePartitionFields: ["value"],
  },
};
const calendarData = table(
  "q",
  [dim("time", "instant"), dim("end", "instant"), measure("value")],
  [
    row([v(0)], { time: v(0), end: v(23 * hour), value: v(3) }),
    row([v(23 * hour)], { time: v(23 * hour), end: v(48 * hour), value: v(7) }),
    row([v(60 * hour)], {
      time: v(60 * hour),
      end: v(84 * hour),
      value: v(14),
    }),
  ],
  { value: v(28) },
);

const calendar: DatasetTable = {
  ...calendarData,
  metadata: { ...metadata, totalBasis: "independent-query" },
};

describe("bounded Canvas transform DAG", () => {
  it("runs project/sort/result-filter without mutating fact totals", () => {
    const result = executeCanvasTransforms(
      [items],
      [
        step({
          id: "p",
          kind: "project",
          inputs: ["q"],
          params: {
            fields: [{ fieldId: "category" }, { fieldId: "value", as: "n" }],
          },
        }),
        step({
          id: "filter",
          kind: "filter",
          inputs: ["p"],
          params: {
            mode: "all",
            predicates: [{ fieldId: "n", operator: "ge", value: 2 }],
          },
        }),
        step({
          id: "sort",
          kind: "sort",
          inputs: ["filter"],
          params: { order: ordering("n") },
        }),
      ],
    );
    expect(read(result, "p").totals).toEqual({ n: v(10) });
    expect(read(result, "sort").rows.map((r) => r.values.n)).toEqual([
      v(2),
      v(3),
      v(4),
    ]);
    expect(read(result, "sort").totals).toBeUndefined();
  });

  it("blocks cycles, forward refs, overwrite, cancellation, caps and specialized datasets", () => {
    const projection = step({
      id: "x",
      kind: "project",
      inputs: ["future"],
      params: { fields: [{ fieldId: "k" }] },
    });
    expect(executeCanvasTransforms([items], [projection])).toMatchObject({
      ok: false,
      issue: { code: "unknown_dataset" },
    });
    expect(
      executeCanvasTransforms([items], [{ ...projection, inputs: ["x"] }]),
    ).toMatchObject({ ok: false, issue: { code: "invalid_transform" } });
    const over = { ...projection, id: "q", inputs: ["q"] };
    expect(executeCanvasTransforms([items], [over])).toMatchObject({
      ok: false,
      issue: { code: "invalid_transform" },
    });
    const controller = new AbortController();
    controller.abort();
    expect(
      executeCanvasTransforms([items], [], controller.signal),
    ).toMatchObject({ ok: false, issue: { code: "aborted" } });
    expect(
      executeCanvasTransforms(
        [{ ...items, rows: Array(1001).fill(itemRows[0]) }],
        [{ ...projection, inputs: ["q"] }],
      ),
    ).toMatchObject({ ok: false, issue: { code: "budget" } });
    expect(
      executeCanvasTransforms(
        [items],
        Array(17).fill(projection) as CanvasTransform[],
      ),
    ).toMatchObject({ ok: false, issue: { code: "budget" } });
  });

  it("aligns explicit unique typed keys, with intentional nonmatching absence and full join", () => {
    const columns = [dim("id"), measure("value")];
    const left = table("left", columns, [
      row([v("1")], { id: v("1"), value: v(4) }),
      row([nul], { id: nul, value: v(5) }),
    ]);
    const right = table("right", columns, [
      row([v("1")], { id: v("1"), value: v(3) }),
      row([nul], { id: nul, value: v(2) }),
    ]);
    const join = step({
      id: "a",
      kind: "align",
      inputs: ["left", "right"],
      params: {
        mode: "full",
        keys: [{ left: "id", right: "id" }],
        matchAbsent: "never",
        broadcast: "none",
        rightFields: [{ fieldId: "value", as: "right" }],
      },
    });
    expect(
      read(executeCanvasTransforms([left, right], [join]), "a").rows.map(
        (r) => [r.values.value, r.values.right],
      ),
    ).toEqual([
      [v(4), v(3)],
      [v(5), missing],
      [missing, v(2)],
    ]);
    const duplicate = { ...right, rows: [...right.rows, right.rows[0]!] };
    expect(executeCanvasTransforms([left, duplicate], [join])).toMatchObject({
      ok: false,
      issue: { code: "non_unique_key" },
    });
  });

  it("requires equal actual bucket windows for keyed time alignment, with separate scalar broadcast", () => {
    const fact = { ...calendar, id: "b" };
    const mismatch = {
      ...fact,
      metadata: {
        ...metadata,
        window: { ...metadata.window!, timeZone: "UTC" },
      },
    };
    const join = step({
      id: "a",
      kind: "align",
      inputs: ["q", "b"],
      params: {
        mode: "inner",
        keys: [{ left: "time", right: "time" }],
        matchAbsent: "tagged",
        broadcast: "none",
        rightFields: [{ fieldId: "value", as: "b" }],
      },
    });
    expect(executeCanvasTransforms([calendar, mismatch], [join])).toMatchObject(
      { ok: false, issue: { code: "incompatible_keys" } },
    );
    const scalar = table("s", [measure("scale")], [row([], { scale: v(2) })]);
    const broadcast = step({
      id: "a",
      kind: "align",
      inputs: ["q", "s"],
      params: {
        mode: "inner",
        keys: [],
        matchAbsent: "tagged",
        broadcast: "right",
      },
    });
    expect(
      read(
        executeCanvasTransforms([calendar, scalar], [broadcast]),
        "a",
      ).rows.map((r) => r.values.scale),
    ).toEqual([v(2), v(2), v(2)]);
  });

  it("groups actual cells and refuses to add nonadditive results", () => {
    const group = step({
      id: "g",
      kind: "group",
      inputs: ["q"],
      params: {
        keys: ["k"],
        measures: [
          { fieldId: "value", as: "sum", operator: "sum" },
          { fieldId: "value", as: "avg", operator: "avg" },
          { as: "rows", operator: "countRows" },
          { fieldId: "category", as: "distinct", operator: "countDistinct" },
        ],
      },
    });
    expect(
      read(executeCanvasTransforms([items], [group]), "g").rows.map(
        (r) => r.values,
      ),
    ).toEqual([
      { k: v("a"), sum: v(7), avg: v(3.5), rows: v(2), distinct: v(2) },
      { k: v("b"), sum: v(3), avg: v(1.5), rows: v(2), distinct: v(2) },
    ]);
    expect(
      executeCanvasTransforms(
        [
          {
            ...items,
            columns: [dim("k"), dim("category"), measure("value", false)],
          },
        ],
        [group],
      ),
    ).toMatchObject({ ok: false, issue: { code: "unsupported_shape" } });
  });

  it("uses full-window series totals, with verified Other separate from missing and real labels", () => {
    const split = step({
      id: "s",
      kind: "seriesSplit",
      inputs: ["q"],
      params: {
        seriesField: "category",
        periodKeys: ["k"],
        weightField: "value",
        limit: 1,
        other: "verified",
      },
    });
    const result = read(executeCanvasTransforms([items], [split]), "s");
    expect(
      result.rows.map((r) => [
        r.values.k,
        r.values.category,
        r.values.value,
        r.values["canvas-other"],
      ]),
    ).toEqual([
      [v("a"), v("x"), v(4), v(false)],
      [v("b"), v("x"), v(1), v(false)],
      [v("a"), missing, v(3), v(true)],
      [v("b"), missing, v(2), v(true)],
    ]);
    expect(
      executeCanvasTransforms(
        [{ ...items, totals: { value: v(11) } }],
        [split],
      ),
    ).toMatchObject({ ok: false, issue: { code: "incomplete_data" } });
    expect(
      executeCanvasTransforms(
        [{ ...items, metadata: { ...metadata, truncated: true } }],
        [split],
      ),
    ).toMatchObject({ ok: false, issue: { code: "incomplete_data" } });
  });

  it("pivots a sparse matrix and deterministically unpivots typed fields", () => {
    const pivot = step({
      id: "p",
      kind: "pivot",
      inputs: ["q"],
      params: {
        rowFields: ["k"],
        columnField: "category",
        measures: ["value"],
      },
    });
    const result = read(executeCanvasTransforms([items], [pivot]), "p");
    const width = result.columns.filter((c) => c.id !== "k").map((c) => c.id);
    expect(width).toHaveLength(3);
    expect(result.rows[0]?.values[width[2]!]).toEqual(missing);
    const unpivot = step({
      id: "u",
      kind: "unpivot",
      inputs: ["p"],
      params: {
        keyFields: ["k"],
        fields: width,
        nameField: "series",
        valueField: "amount",
      },
    });
    const long = read(executeCanvasTransforms([result], [unpivot]), "u");
    expect(long.rows).toHaveLength(6);
    expect(
      long.rows.filter((r) => r.values.amount?.kind === "missing"),
    ).toHaveLength(2);
    expect(
      executeCanvasTransforms(
        [{ ...items, rows: [...items.rows, items.rows[0]!] }],
        [pivot],
      ),
    ).toMatchObject({ ok: false, issue: { code: "non_unique_key" } });
  });

  it.each([
    ["rollingAvg", { frame: 2 }, [nul, v(5), nul]],
    ["rollingSum", { frame: 2 }, [nul, v(10), nul]],
    ["cumulativeSum", {}, [v(3), v(10), v(14)]],
    ["difference", {}, [missing, v(4), missing]],
    ["rateOfChange", {}, [missing, v(4 / 3), missing]],
    ["lag", {}, [missing, v(3), missing]],
    ["lead", {}, [v(7), missing, missing]],
  ])(
    "uses declared bucket bounds for %s, even across non-24h days",
    (operation, options, expected) => {
      const node = step({
        id: "w",
        kind: "window",
        inputs: ["q"],
        params: {
          operation,
          fieldId: "value",
          as: "output",
          partitionBy: [],
          order: ordering("time"),
          gap: "contiguous",
          bucketEndField: "end",
          ...options,
        },
      });
      expect(
        read(executeCanvasTransforms([calendar], [node]), "w").rows.map(
          (r) => r.values.output,
        ),
      ).toEqual(expected);
    },
  );

  it("ranks ties explicitly and uses authoritative totals or stable base for normalization", () => {
    const tied = {
      ...items,
      rows: items.rows.map((r, i) =>
        i === 1 ? { ...r, values: { ...r.values, value: v(4) } } : r,
      ),
    };
    const rank = step({
      id: "r",
      kind: "window",
      inputs: ["q"],
      params: {
        operation: "rank",
        fieldId: "value",
        as: "rank",
        partitionBy: [],
        order: ordering("value"),
        ties: "competition",
      },
    });
    expect(
      read(executeCanvasTransforms([tied], [rank]), "r").rows.map(
        (r) => r.values.rank,
      ),
    ).toEqual([v(1), v(2), v(3), v(3)]);
    for (const [method, expected] of [
      ["minMax", [v(0), v(4 / 11), v(1)]],
      ["percentOfTotal", [v(3 / 28), v(7 / 28), v(14 / 28)]],
      ["indexBase100", [v(100), v((7 / 3) * 100), v((14 / 3) * 100)]],
    ] as const) {
      const node = step({
        id: "n",
        kind: "normalize",
        inputs: ["q"],
        params: {
          method,
          fieldId: "value",
          as: "normalized",
          partitionBy: [],
          ...(method === "indexBase100" ? { order: ordering("time") } : {}),
        },
      });
      expect(
        read(executeCanvasTransforms([calendar], [node]), "n").rows.map(
          (r) => r.values.normalized,
        ),
      ).toEqual(expected);
    }
  });
  it("runs sequential named output refs and current/reference totals independently", () => {
    const node = step({
      id: "f",
      kind: "formula",
      inputs: ["q"],
      params: {
        dialect: "expr-v1",
        outputs: [
          {
            fieldId: "double",
            expression: "current * 2",
            variables: [
              { name: "current", ref: { datasetId: "q", fieldId: "value" } },
            ],
          },
          {
            fieldId: "ratio",
            expression: "twice / current",
            variables: [
              { name: "twice", ref: { datasetId: "f", fieldId: "double" } },
              { name: "current", ref: { datasetId: "q", fieldId: "value" } },
            ],
          },
        ],
      },
    });
    const reference = { ...calendar, totals: { value: v(50) } };
    const pair = executeCanvasComparisonTransforms(
      [calendar],
      [reference],
      [node],
    );
    expect(read(pair.current, "f").totals).toEqual({
      value: v(28),
      double: v(56),
      ratio: v(2),
    });
    expect(read(pair.reference, "f").totals).toEqual({
      value: v(50),
      double: v(100),
      ratio: v(2),
    });
    expect(read(pair.current, "f").rows[0]?.values).toMatchObject({
      double: v(6),
      ratio: v(2),
    });
  });

  it("preserves the old A–F grammar and leaves missing legacy buckets available for old/new projections", () => {
    const b = {
      ...calendar,
      id: "b",
      rows: calendar.rows.slice(1),
      totals: { value: v(2) },
    };
    const formula = step({
      id: "f",
      kind: "formula",
      inputs: ["q", "b", "unused"],
      params: {
        dialect: "legacy-af",
        outputs: [
          {
            fieldId: "value",
            expression: "a / b",
            variables: [
              { name: "A", ref: { datasetId: "q", fieldId: "value" } },
              { name: "B", ref: { datasetId: "b", fieldId: "value" } },
              { name: "F", ref: { datasetId: "unused", fieldId: "value" } },
            ],
          },
        ],
      },
    });
    const result = read(executeCanvasTransforms([calendar, b], [formula]), "f");
    expect(result.rows.map((r) => r.values.value)).toEqual([nul, v(1), v(1)]);
    expect(result.totals).toEqual({ value: v(14) });
  });
});

describe("independent ranking, genuine absent values and operation budgets", () => {
  it("ranks nonadditive categories from a separate complete same-window query", () => {
    const nonAdditive = {
      ...items,
      columns: [dim("k"), dim("category"), measure("value", false)],
    };
    const rank = table(
      "rank",
      [dim("category"), measure("whole", false)],
      [
        row([v("x")], { category: v("x"), whole: v(4) }),
        row([v("y")], { category: v("y"), whole: v(5) }),
        row([v("z")], { category: v("z"), whole: v(2) }),
      ],
    );
    const split = step({
      id: "s",
      kind: "seriesSplit",
      inputs: ["q", "rank"],
      params: {
        seriesField: "category",
        periodKeys: ["k"],
        weightField: "value",
        limit: 1,
        other: "off",
        ranking: { seriesField: "category", weightField: "whole" },
      },
    });
    expect(
      read(executeCanvasTransforms([nonAdditive, rank], [split]), "s").rows.map(
        (r) => r.values.category,
      ),
    ).toEqual([v("y")]);
    expect(
      executeCanvasTransforms(
        [nonAdditive, { ...rank, rows: rank.rows.slice(1) }],
        [split],
      ),
    ).toMatchObject({ ok: false, issue: { code: "incomplete_data" } });
    expect(
      executeCanvasTransforms(
        [nonAdditive, { ...rank, rows: [...rank.rows, rank.rows[0]!] }],
        [split],
      ),
    ).toMatchObject({ ok: false, issue: { code: "non_unique_key" } });
    expect(
      executeCanvasTransforms(
        [
          nonAdditive,
          { ...rank, metadata: { ...metadata, precision: "approximate" } },
        ],
        [split],
      ),
    ).toMatchObject({ ok: false, issue: { code: "incompatible_keys" } });
  });

  it("does not invent a cumulative reset or partial rolling frame when an observation is missing", () => {
    const changed = {
      ...calendar,
      rows: calendar.rows.map((r, i) =>
        i === 1 ? { ...r, values: { ...r.values, value: missing } } : r,
      ),
    };
    for (const [operation, extra] of [
      ["cumulativeSum", {}],
      ["rollingSum", { frame: 2 }],
    ] as const) {
      const node = step({
        id: "w",
        kind: "window",
        inputs: ["q"],
        params: {
          operation,
          fieldId: "value",
          as: "output",
          partitionBy: [],
          order: ordering("time"),
          warmup: "partial",
          ...extra,
        },
      });
      expect(
        read(executeCanvasTransforms([changed], [node]), "w").rows.map(
          (r) => r.values.output,
        ),
      ).toEqual([v(3), missing, missing]);
    }
  });

  it("shares one explicit work budget across the comparison pair", () => {
    const columns = Array.from({ length: 32 }, (_, i) => measure("m" + i));
    const values = Object.fromEntries(columns.map((col) => [col.id, v(7)]));
    const large = table(
      "q",
      columns,
      Array.from({ length: 1000 }, (_, i) => row([v(i)], values)),
    );
    const derivations = Array.from({ length: 4 }, (_, i) =>
      step({
        id: "p" + i,
        kind: "project",
        inputs: [i === 0 ? "q" : "p" + (i - 1)],
        params: { fields: columns.map((col) => ({ fieldId: col.id })) },
      }),
    );
    const results = executeCanvasComparisonTransforms(
      [large],
      [large],
      derivations,
    );
    expect(read(results.current, "p3").rows).toHaveLength(1000);
    expect(results.reference).toMatchObject({
      ok: false,
      issue: { code: "budget" },
    });
  });
});

describe("independent total and exact partition provenance", () => {
  it("preserves proof through a harmless sort and an exact projection/rename", () => {
    const sorted = step({
      id: "s",
      kind: "sort",
      inputs: ["q"],
      params: { order: ordering("value") },
    });
    const project = step({
      id: "p",
      kind: "project",
      inputs: ["s"],
      params: {
        fields: [
          { fieldId: "category" },
          { fieldId: "value", as: "weighted-observations" },
        ],
      },
    });
    const out = executeCanvasTransforms([items], [sorted, project]);
    expect(read(out, "s").metadata).toMatchObject({
      totalBasis: "independent-query",
      additivePartitionFields: ["value"],
    });
    expect(read(out, "p").metadata).toMatchObject({
      totalBasis: "independent-query",
      additivePartitionFields: ["weighted-observations"],
    });
    expect(read(out, "p").totals).toEqual({ "weighted-observations": v(10) });
  });
  it("drops proof for filtered rows, changed grain or projected-away measure", () => {
    const filtered = step({
      id: "f",
      kind: "filter",
      inputs: ["q"],
      params: {
        mode: "all",
        predicates: [{ fieldId: "category", operator: "eq", value: "x" }],
      },
    });
    const regrouped = step({
      id: "g",
      kind: "group",
      inputs: ["q"],
      params: {
        keys: ["category"],
        measures: [{ fieldId: "value", operator: "sum", as: "value" }],
      },
    });
    const withoutMeasure = step({
      id: "p",
      kind: "project",
      inputs: ["q"],
      params: { fields: [{ fieldId: "category" }] },
    });
    const out = executeCanvasTransforms(
      [items],
      [filtered, regrouped, withoutMeasure],
    );
    for (const id of ["f", "g", "p"]) {
      expect(read(out, id).metadata.totalBasis).toBeUndefined();
      expect(read(out, id).metadata.additivePartitionFields).toBeUndefined();
    }
  });
  it("rejects an equal numeric total when disjoint partition proof is absent", () => {
    const noProof = {
      ...items,
      metadata: { ...metadata, totalBasis: "independent-query" as const },
    };
    const split = step({
      id: "s",
      kind: "seriesSplit",
      inputs: ["q"],
      params: {
        seriesField: "category",
        periodKeys: ["k"],
        weightField: "value",
        limit: 1,
        other: "verified",
      },
    });
    expect(executeCanvasTransforms([noProof], [split])).toMatchObject({
      ok: false,
      issue: { code: "incomplete_data" },
    });
    expect(
      read(executeCanvasTransforms([items], [split]), "s").metadata,
    ).toMatchObject({
      totalBasis: "independent-query",
      additivePartitionFields: ["value"],
    });
  });
});
