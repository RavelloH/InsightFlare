import { describe, expect, it } from "vitest";

import {
  type CanvasTransform,
  canvasTransformSchema,
  executeCanvasCardTransforms,
  executeCanvasComparisonTransforms,
  executeCanvasTransforms,
  executeInternalDemandedTransforms,
  executeInternalScopedMetricDag,
} from "@/lib/analytics/canvas-transforms";
import {
  CanvasTransformFailure,
  deriveCanvasTable,
  makeCanvasTransformMeter,
} from "@/lib/analytics/canvas-transforms-support";
import type { canonicalCastColumn } from "@/lib/analytics/canvas-transforms-table";
import {
  appendNativeVisitRows,
  inferCanvasTableColumns,
  nativeVisitCountColumns,
  topNativeVisitRows,
} from "@/lib/analytics/canvas-transforms-table";
import {
  type DatasetColumn,
  type DatasetRow,
  type DatasetTable,
  type DatasetValue,
  privateVisitViewsAnalysisSchema,
  RawObservedHistogramPartitions,
  RawObservedSessionPageMomentPartitions,
  RawVisitSiteMetricPartitions,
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

describe("what a rearranged measure may still claim", () => {
  const part = (id: string, aggregation: string): DatasetColumn => ({
    ...measure(id, aggregation === "count_present"),
    aggregation,
    measuredField: '["property","/score","number"]',
  });
  /** One group per page: how many scores it has, their average and variance. */
  const spreads = (id: string, means: readonly [number, number]) =>
    table(
      id,
      [
        dim("page"),
        part("known", "count_present"),
        part("mean", "avg"),
        part("spread", "variance_population"),
      ],
      ["/a", "/b"].map((page, i) =>
        row([v(page)], {
          page: v(page),
          known: v(2),
          mean: v(means[i]!),
          spread: v(0),
        }),
      ),
    );
  type Parts = readonly [spread: string, mean: string, known: string];
  const pooled = (input: string, names: Parts) =>
    step({
      id: "pooled",
      kind: "group",
      inputs: [input],
      params: {
        keys: [],
        measures: [
          {
            as: "variance",
            fieldId: names[0],
            meanFieldId: names[1],
            weightFieldId: names[2],
            operator: "pooledVariance",
          },
        ],
      },
    });
  const refused = { ok: false, issue: { code: "unsupported_shape" } };
  const byPage = (id: string, inputs: readonly string[], prefix: string) =>
    step({
      id,
      kind: "align",
      inputs,
      params: {
        mode: "inner",
        keys: [{ left: "page", right: "page" }],
        matchAbsent: "never",
        broadcast: "none",
        rightFields: ["known", "mean", "spread"].map((fieldId) => ({
          fieldId,
          as: prefix + fieldId,
        })),
      },
    });

  it("pools a spread only from parts of one table", () => {
    const tables = [spreads("one", [0, 0]), spreads("two", [0, 100])];
    const run = (names: Parts) =>
      executeCanvasTransforms(tables, [
        byPage("both", ["one", "two"], "b_"),
        pooled("both", names),
      ]);
    const value = (names: Parts) =>
      read(run(names), "pooled").rows[0]!.values.variance;
    expect(value(["spread", "mean", "known"])).toEqual(v(0));
    expect(value(["b_spread", "b_mean", "b_known"])).toEqual(v(2500));
    for (const names of [
      ["spread", "b_mean", "known"],
      ["b_spread", "mean", "b_known"],
      ["spread", "mean", "b_known"],
    ] as const)
      expect(run(names)).toMatchObject(refused);
  });

  it("keeps tables apart through a rename and a second alignment", () => {
    const tables = ["one", "two", "three"].map((id) => spreads(id, [0, 100]));
    const steps = [
      byPage("ab", ["one", "two"], "b_"),
      step({
        id: "renamed",
        kind: "project",
        inputs: ["ab"],
        params: {
          fields: [
            { fieldId: "page", as: "page" },
            { fieldId: "known", as: "known" },
            { fieldId: "spread", as: "spread" },
            { fieldId: "b_mean", as: "mean" },
          ],
        },
      }),
      byPage("abc", ["renamed", "three"], "c_"),
    ];
    const run = (names: Parts) =>
      executeCanvasTransforms(tables, [...steps, pooled("abc", names)]);
    expect(run(["spread", "mean", "known"])).toMatchObject(refused);
    expect(run(["c_spread", "mean", "c_known"])).toMatchObject(refused);
    expect(
      read(run(["c_spread", "c_mean", "c_known"]), "pooled").rows[0]!.values,
    ).toEqual({ variance: v(2500) });
  });

  it("pools a pivoted spread only within one pivot value", () => {
    const wide = table(
      "q",
      [dim("page"), dim("site"), ...spreads("q", [0, 0]).columns.slice(1)],
      ["/a", "/b"].flatMap((page, i) =>
        ["s1", "s2"].map((site) =>
          row([v(page), v(site)], {
            page: v(page),
            site: v(site),
            known: v(2),
            mean: v(site === "s2" && i ? 100 : 0),
            spread: v(0),
          }),
        ),
      ),
    );
    const pivot = step({
      id: "wide",
      kind: "pivot",
      inputs: ["q"],
      params: {
        rowFields: ["page"],
        columnField: "site",
        measures: ["known", "mean", "spread"],
      },
    });
    const { columns } = read(executeCanvasTransforms([wide], [pivot]), "wide");
    const id = (site: string, aggregation: string) =>
      columns.find(
        (column) =>
          column.label.endsWith(" / " + site) &&
          column.aggregation === aggregation,
      )!.id;
    const run = (spread: string, mean: string, known: string) =>
      executeCanvasTransforms(
        [wide],
        [
          pivot,
          pooled("wide", [
            id(spread, "variance_population"),
            id(mean, "avg"),
            id(known, "count_present"),
          ]),
        ],
      );
    expect(read(run("s2", "s2", "s2"), "pooled").rows[0]!.values).toEqual({
      variance: v(2500),
    });
    expect(run("s1", "s2", "s1")).toMatchObject(refused);
  });

  const sum = (input: string, fieldId: string) =>
    step({
      id: "summed",
      kind: "group",
      inputs: [input],
      params: { keys: [], measures: [{ as: "sum", fieldId, operator: "sum" }] },
    });
  const total = table("total", [measure("all")], [row([], { all: v(10) })]);
  const bySite = (count: number) =>
    table(
      "sites",
      [dim("site"), measure("visits")],
      [3, 7]
        .slice(0, count)
        .map((visits, i) =>
          row([v("s" + i)], { site: v("s" + i), visits: v(visits) }),
        ),
    );
  const copyTotal = (side: "left" | "right") =>
    step({
      id: "copied",
      kind: "align",
      inputs: side === "right" ? ["sites", "total"] : ["total", "sites"],
      params: {
        mode: "inner",
        keys: [],
        matchAbsent: "never",
        broadcast: side,
      },
    });

  it.each(["left", "right"] as const)(
    "never adds up a total repeated on every row (%s)",
    (side) => {
      for (const count of [0, 1, 2]) {
        const sites = bySite(count);
        const run = (...steps: CanvasTransform[]) =>
          executeCanvasTransforms([sites, total], [copyTotal(side), ...steps]);
        const copied = read(run(), "copied");
        // Every row still shows the total, for a share or a comparison.
        expect(copied.rows.map(({ values }) => values.all)).toEqual(
          Array.from({ length: count }, () => v(10)),
        );
        expect(
          inferCanvasTableColumns(
            copyTotal(side) as Extract<CanvasTransform, { kind: "align" }>,
            side === "right" ? [sites, total] : [total, sites],
            { path: [] },
          ),
        ).toEqual(copied.columns);
        expect(run(sum("copied", "all"))).toMatchObject(refused);
        // The rows' own figures were not repeated.
        const visits = read(run(sum("copied", "visits")), "summed");
        if (count === 2) expect(visits.rows[0]!.values.sum).toEqual(v(10));
      }
    },
  );

  it("remembers a repeated total through a rename and another alignment", () => {
    const run = (last: CanvasTransform) =>
      executeCanvasTransforms(
        [bySite(2), total],
        [
          copyTotal("right"),
          step({
            id: "renamed",
            kind: "project",
            inputs: ["copied"],
            params: {
              fields: [
                { fieldId: "site", as: "site" },
                { fieldId: "all", as: "again" },
              ],
            },
          }),
          step({
            id: "joined",
            kind: "align",
            inputs: ["sites", "renamed"],
            params: {
              mode: "inner",
              keys: [{ left: "site", right: "site" }],
              matchAbsent: "never",
              broadcast: "none",
              rightFields: [{ fieldId: "again", as: "again" }],
            },
          }),
          last,
        ],
      );
    expect(run(sum("joined", "again"))).toMatchObject(refused);
    expect(
      run(
        step({
          id: "ratio",
          kind: "group",
          inputs: ["joined"],
          params: {
            keys: [],
            measures: [
              {
                as: "ratio",
                fieldId: "visits",
                denominatorFieldId: "again",
                operator: "ratioOfSums",
              },
            ],
          },
        }),
      ),
    ).toMatchObject(refused);
  });

  it("does not add up fields unpivoted into one column", () => {
    const sites = bySite(2);
    const project = (...names: string[]) =>
      step({
        id: "renamed",
        kind: "project",
        inputs: ["sites"],
        params: {
          fields: [
            { fieldId: "site", as: "site" },
            ...names.map((as) => ({ fieldId: "visits", as })),
          ],
        },
      });
    const unpivot = (input: string, ...fields: string[]) =>
      step({
        id: "long",
        kind: "unpivot",
        inputs: [input],
        params: {
          keyFields: ["site"],
          fields,
          nameField: "name",
          valueField: "value",
        },
      });
    const run = (...steps: CanvasTransform[]) =>
      executeCanvasTransforms([sites], steps);
    const twice = [project("a", "b"), unpivot("renamed", "a", "b")];
    // Every value is still there to show.
    const long = read(run(...twice), "long");
    expect(long.rows.map(({ values }) => values.value)).toEqual(
      [3, 3, 7, 7].map(v),
    );
    // Ten visits, each listed under two names, are not twenty.
    expect(run(...twice, sum("long", "value"))).toMatchObject(refused);
    const summary = (measure: object) =>
      step({
        id: "summary",
        kind: "group",
        inputs: ["long"],
        params: { keys: [], measures: [{ as: "result", ...measure }] },
      });
    for (const measure of [
      {
        fieldId: "value",
        denominatorFieldId: "value",
        operator: "ratioOfSums",
      },
      { fieldId: "value", weightFieldId: "value", operator: "weightedAvg" },
    ])
      expect(run(...twice, summary(measure))).toMatchObject(refused);
    expect(
      run(
        ...twice,
        step({
          id: "share",
          kind: "normalize",
          inputs: ["long"],
          params: {
            fieldId: "value",
            as: "share",
            partitionBy: [],
            method: "percentOfTotal",
          },
        }),
      ),
    ).toMatchObject(refused);

    // Two measures of one unit may count the same visits.
    const wide = table(
      "wide",
      [dim("site"), measure("all"), measure("mobile")],
      [row([v("s0")], { site: v("s0"), all: v(10), mobile: v(4) })],
    );
    expect(
      executeCanvasTransforms(
        [wide],
        [unpivot("wide", "all", "mobile"), sum("long", "value")],
      ),
    ).toMatchObject(refused);

    // A single field repeats nothing.
    const once = run(
      project("a"),
      unpivot("renamed", "a"),
      sum("long", "value"),
    );
    expect(read(once, "summed").rows[0]!.values.sum).toEqual(v(10));
  });

  it("adds up unpivoted fields which are separate parts of one pivot", () => {
    const data = table(
      "q",
      [dim("site"), dim("device"), measure("visits"), measure("mobile")],
      [
        ["s0", "phone", 4],
        ["s0", "desktop", 6],
        ["s1", "phone", 1],
      ].map(([site, device, n]) =>
        row([v(site!), v(device!)], {
          site: v(site!),
          device: v(device!),
          visits: v(n!),
          mobile: v(device === "phone" ? n! : 0),
        }),
      ),
    );
    const pivot = step({
      id: "wide",
      kind: "pivot",
      inputs: ["q"],
      params: {
        rowFields: ["site"],
        columnField: "device",
        measures: ["visits", "mobile"],
      },
    });
    const { columns } = read(executeCanvasTransforms([data], [pivot]), "wide");
    const id = (name: string, device: string) =>
      columns.find(({ label }) => label.endsWith(name + " / " + device))!.id;
    const total = (...fields: string[]) =>
      executeCanvasTransforms(
        [data],
        [
          pivot,
          step({
            id: "renamed",
            kind: "project",
            inputs: ["wide"],
            params: {
              fields: [
                { fieldId: "site", as: "site" },
                ...fields.map((fieldId, i) => ({ fieldId, as: "f" + i })),
              ],
            },
          }),
          step({
            id: "long",
            kind: "unpivot",
            inputs: ["renamed"],
            params: {
              keyFields: ["site"],
              fields: fields.map((_, i) => "f" + i),
              nameField: "name",
              valueField: "value",
            },
          }),
          sum("long", "value"),
        ],
      );
    const phone = id("visits", "phone");
    const desktop = id("visits", "desktop");
    expect(read(total(phone, desktop), "summed").rows[0]!.values.sum).toEqual(
      v(11),
    );
    // One part twice, or parts of two measures, may count a visit twice.
    expect(total(phone, phone)).toMatchObject(refused);
    expect(total(phone, desktop, phone)).toMatchObject(refused);
    expect(total(phone, id("mobile", "phone"))).toMatchObject(refused);
    expect(total(desktop, id("mobile", "phone"))).toMatchObject(refused);
  });

  it("does not add up a measure repeated by unpivot or merged as a key", () => {
    const data = table(
      "q",
      [dim("k"), measure("views"), measure("a"), measure("b")],
      ["x", "y"].map((k) =>
        row([v(k)], { k: v(k), views: v(5), a: v(1), b: v(2) }),
      ),
    );
    const run = (first: CanvasTransform, fieldId: string) =>
      executeCanvasTransforms([data], [first, sum(first.id, fieldId)]);
    const unpivot = step({
      id: "long",
      kind: "unpivot",
      inputs: ["q"],
      params: {
        keyFields: ["k", "views"],
        fields: ["a", "b"],
        nameField: "name",
        valueField: "value",
      },
    });
    expect(run(unpivot, "views")).toMatchObject(refused);
    // Two rows of five views each become one key.
    const keyed = step({
      id: "keyed",
      kind: "group",
      inputs: ["q"],
      params: {
        keys: ["views"],
        measures: [{ as: "a", fieldId: "a", operator: "sum" }],
      },
    });
    expect(run(keyed, "views")).toMatchObject(refused);
    expect(read(run(keyed, "a"), "summed").rows[0]!.values.sum).toEqual(v(2));
  });
});

describe("portable bounded sort", () => {
  const bounded = (limit?: number, absent = "last") =>
    step({
      kind: "sort",
      id: "selected",
      inputs: ["q"],
      params: {
        order: [{ fieldId: "value", direction: "desc", absent }],
        ...(limit === undefined ? {} : { limit }),
      },
    });
  it("refuses two inputs that share one name", () => {
    expect(executeCanvasTransforms([items, items], [])).toMatchObject({
      ok: false,
      issue: { code: "invalid_transform", path: ["queries"] },
    });
  });
  it("resolves boundary ties by tagged canonical row key, independently of input order, without a population total", () => {
    const rows = [
      row([v(2)], { value: v(7) }),
      row([v(10)], { value: v(7) }),
      row([v("latest")], { value: v(12) }),
      row([v("null")], { value: nul }),
      row([v("missing")], {}),
      row([v("zero")], { value: v(0) }),
    ];
    for (const order of [rows, [...rows].reverse()]) {
      const source = {
        ...items,
        columns: [measure("value")],
        rows: order,
        totals: { value: v(26) },
        metadata: {
          ...items.metadata,
          provider: { statistics: ["input only"] },
        },
      };
      const ranked = read(
        executeCanvasTransforms([source], [bounded(2)]),
        "selected",
      );
      // Tagged JSON lexical order is 10 before 2. Not input order or natural numeric key order.
      expect(ranked.rows.map((r) => r.key)).toEqual([[v("latest")], [v(10)]]);
      expect(ranked.metadata).toMatchObject({
        completeness: "partial",
        truncated: true,
        cursor: null,
      });
      expect(ranked.totals).toBeUndefined();
      expect(ranked.metadata.totalBasis).toBeUndefined();
      expect(ranked.metadata.provider).toBeUndefined();
      expect(ranked.metadata.additivePartitionFields).toBeUndefined();
      expect(ranked.columns).toEqual(source.columns);
      const absentFirst = read(
        executeCanvasTransforms([source], [bounded(2, "first")]),
        "selected",
      );
      expect(absentFirst.rows.map((r) => r.key)).toEqual([
        [v("null")],
        [v("missing")],
      ]);
      const all = read(
        executeCanvasTransforms([source], [bounded(6)]),
        "selected",
      );
      expect(all.rows.map((r) => r.key)).toEqual([
        [v("latest")],
        [v(10)],
        [v(2)],
        [v("zero")],
        [v("null")],
        [v("missing")],
      ]);
      expect(all.totals).toEqual(source.totals);
      expect(all.metadata).toMatchObject({
        completeness: "complete",
        totalBasis: "independent-query",
        additivePartitionFields: ["value"],
      });
      expect(
        executeCanvasTransforms(
          [source],
          [
            bounded(2),
            step({
              id: "count",
              kind: "group",
              inputs: ["selected"],
              params: {
                keys: [],
                measures: [{ as: "n", operator: "countRows" }],
              },
            }),
          ],
        ),
      ).toMatchObject({
        ok: false,
        issue: { code: "incomplete_data", path: ["transforms", 1] },
      });
    }
  });
  it("refuses duplicate keys, incomplete coverage and invalid limits only when bounded", () => {
    const dup = {
      ...items,
      rows: [row([], { value: v(9) }), row([], { value: v(1) })],
    };
    expect(executeCanvasTransforms([dup], [bounded(1)])).toMatchObject({
      ok: false,
      issue: { code: "non_unique_key", path: ["transforms", 0, "inputs", 0] },
    });
    expect(
      read(executeCanvasTransforms([dup], [bounded()]), "selected").rows,
    ).toHaveLength(2);
    for (const change of [
      { completeness: "unknown" },
      { completeness: "partial" },
      { truncated: true },
      { cursor: "after" },
    ] as const) {
      const src = { ...items, metadata: { ...items.metadata, ...change } };
      expect(executeCanvasTransforms([src], [bounded(50)])).toMatchObject({
        ok: false,
        issue: { code: "incomplete_data" },
      });
      expect(
        read(executeCanvasTransforms([src], [bounded()]), "selected").rows,
      ).toHaveLength(4);
    }
    for (const count of [0, 51, 1.5]) {
      expect(
        canvasTransformSchema.safeParse({
          ...bounded(1),
          params: { order: ordering("value"), limit: count },
        }).success,
      ).toBe(false);
    }
    for (const rows of [[], [row([], { value: v(0) })]]) {
      const source = table("q", [measure("value")], rows);
      expect(
        read(executeCanvasTransforms([source], [bounded(1)]), "selected").rows,
      ).toEqual(rows);
    }
  });
});

describe("internal native Top eligibility", () => {
  it("refuses unknown coverage, ambiguous tie keys and invalid numeric cells", () => {
    const proof = RawVisitSiteMetricPartitions.fromCompleteCurrentRaw(
      "views",
      "sites",
      { fromMs: 0, toMs: 100, timeZone: "UTC" },
      ["site-z", "site-a"],
      [
        { siteId: "site-z", count: 3 },
        { siteId: "site-a", count: 3 },
      ],
    )!;
    const { table: source } = proof;
    const node = {
      id: "rank",
      kind: "top" as const,
      inputs: ["sites"],
      params: {
        limit: 1,
        order: "views-desc" as const,
        tie: "site-id-asc" as const,
      },
    };
    expect(nativeVisitCountColumns(source.columns)).toEqual({
      site: source.columns[0],
      views: source.columns[1],
    });
    expect(
      nativeVisitCountColumns([measure("views"), dim("label")]),
    ).toBeUndefined();
    const last = source.rows[1]!;
    for (const [input, code] of [
      [
        {
          ...source,
          metadata: { ...source.metadata, completeness: "unknown" as const },
        },
        "incomplete_data",
      ],
      [
        {
          ...source,
          metadata: {
            ...source.metadata,
            completeness: "partial" as const,
            truncated: true,
          },
        },
        "incomplete_data",
      ],
      [
        {
          ...source,
          metadata: { ...source.metadata, precision: "approximate" as const },
        },
        "unsupported_shape",
      ],
      [{ ...source, rows: [last, last] }, "non_unique_key"],
      [
        { ...source, rows: [{ ...last, key: [v("wrong-id")] }] },
        "non_unique_key",
      ],
      [
        {
          ...source,
          rows: [{ ...last, values: { ...last.values, site: missing } }],
        },
        "non_unique_key",
      ],
      [
        {
          ...source,
          rows: [{ ...last, values: { ...last.values, views: nul } }],
        },
        "precision",
      ],
      [
        {
          ...source,
          rows: [{ ...last, values: { ...last.values, views: v(1.5) } }],
        },
        "precision",
      ],
    ] as const) {
      try {
        topNativeVisitRows(node, input, makeCanvasTransformMeter()(0));
        throw new Error("An unsupported Top input was admitted");
      } catch (error) {
        expect(error).toBeInstanceOf(CanvasTransformFailure);
        expect((error as CanvasTransformFailure).issue.code).toBe(code);
      }
    }
    const result = executeInternalScopedMetricDag(proof, [
      {
        ...node,
        params: { ...node.params, tie: "last" },
      } as unknown as typeof node,
    ]);
    expect(result).toMatchObject({
      ok: false,
      issue: {
        code: "invalid_transform",
        path: ["transforms", 0, "params", "tie"],
      },
    });
  });
});

describe("closed native conditional result aggregation", () => {
  const window = { fromMs: 0, toMs: 100, timeZone: "UTC" };
  const condition = (minimum: number, from = "source") => ({
    id: "qualified",
    kind: "conditional" as const,
    inputs: [from],
    params: {
      predicate: {
        fieldId: "views" as const,
        operator: "ge" as const,
        value: minimum,
      },
    },
  });
  function source(
    rows: readonly { siteId: string; count: number }[],
    sites = rows.map(({ siteId }) => siteId),
  ) {
    return RawVisitSiteMetricPartitions.fromCompleteCurrentRaw(
      "views",
      "source",
      window,
      sites,
      rows,
    )!;
  }

  it("separates no measurable scope, observed zero, and a nonmatching population", () => {
    const measuredZero = source([{ siteId: "a", count: 0 }]);
    const blank = source([], ["a"]);
    const empty = source([]);
    for (const [proof, threshold, expected, precision] of [
      [measuredZero, 0, [v(1), v(0)], "complete"],
      [measuredZero, 1, [v(0), nul], "complete"],
      [blank, 0, [v(0), nul], "complete"],
      [empty, 0, [nul, nul], "unknown"],
    ] as const) {
      const result = executeInternalScopedMetricDag(proof, [
        condition(threshold),
      ]);
      if (!result.ok) throw new Error(JSON.stringify(result.issue));
      const qualified = result.datasets.get("qualified")!;
      expect(qualified.rows).toEqual([
        { key: [], values: { countIf: expected[0], sumIf: expected[1] } },
      ]);
      expect(qualified.metadata).toMatchObject({
        precision: "exact",
        completeness: precision,
        grain: "scalar",
        conditionalSummary: {
          phase: "after-site-aggregation",
          minimumViews: threshold,
        },
      });
      expect(qualified.metadata.analysis).toBeUndefined();
      expect(qualified.totals).toBeUndefined();
    }
  });

  it("rejects unsafe thresholds, overflow, detached or unauthorized table proofs", () => {
    const proof = source([
      { siteId: "a", count: Number.MAX_SAFE_INTEGER },
      { siteId: "b", count: 1 },
    ]);
    expect(canvasTransformSchema.safeParse(condition(1)).success).toBe(false);
    expect(executeInternalScopedMetricDag(proof, [condition(1)])).toMatchObject(
      {
        ok: false,
        issue: {
          code: "precision",
          path: ["transforms", 0, "params", "predicate"],
        },
      },
    );
    for (const threshold of [-1, 0.25, Number.MAX_SAFE_INTEGER + 1])
      expect(
        executeInternalScopedMetricDag(proof, [condition(threshold)]),
      ).toMatchObject({
        ok: false,
        issue: {
          code: "invalid_transform",
          path: ["transforms", 0, "params", "predicate", "value"],
        },
      });
    expect(
      executeInternalScopedMetricDag(proof, [
        {
          id: "copy",
          kind: "project",
          inputs: ["source"],
          params: { fields: [{ fieldId: "site" }, { fieldId: "views" }] },
        },
        condition(1, "copy"),
      ]),
    ).toMatchObject({
      ok: false,
      issue: { code: "unsupported_shape", path: ["transforms", 1, "inputs"] },
    });
    expect(
      executeInternalScopedMetricDag(proof, [
        {
          id: "top",
          kind: "top",
          inputs: ["source"],
          params: { limit: 1, order: "views-desc", tie: "site-id-asc" },
        },
        condition(1, "top"),
      ]),
    ).toMatchObject({
      ok: false,
      issue: { code: "unsupported_shape", path: ["transforms", 1, "inputs"] },
    });
  });
});

describe("persisted exact representational casts", () => {
  type Mode = Parameters<typeof canonicalCastColumn>[2];
  const cast = (
    mode: Mode,
    fieldId = "in",
    as = "out",
    input = "source",
    id = "converted",
  ) => ({
    kind: "cast" as const,
    id,
    inputs: [input],
    params: { mode, fieldId, as },
  });
  const count = { ...measure("in"), type: "integer" as const };
  const epoch = { ...dim("in", "instant"), unit: "epoch-ms" };
  const textTime = dim("in");
  const intText = { ...count, type: "string" as const };
  const tagged = (column: DatasetColumn, values: readonly DatasetValue[]) =>
    table(
      "source",
      [column],
      values.map((value, index) => row([v(index)], { in: value })),
    );

  it("keeps units, zero, null and missing explicit without copying identity or proof", () => {
    const native = tagged(count, [
      v(0),
      v(-2),
      v(Number.MAX_SAFE_INTEGER),
      missing,
      nul,
    ]);
    const read = executeCanvasTransforms(
      [native],
      [
        cast("integer-to-text"),
        cast("text-to-integer", "out", "again", "converted", "roundtrip"),
      ],
    );
    if (!read.ok) throw new Error(JSON.stringify(read.issue));
    const restored = read.datasets.get("roundtrip")!;
    expect(restored.rows.map(({ values }) => values.out)).toEqual([
      v("0"),
      v("-2"),
      v("9007199254740991"),
      missing,
      nul,
    ]);
    expect(restored.rows.map(({ values }) => values.again)).toEqual(
      native.rows.map(({ values }) => values.in),
    );
    expect(restored.rows.map(({ key }) => key)).toEqual(
      native.rows.map(({ key }) => key),
    );
    expect(restored.columns[2]).toMatchObject({
      type: "integer",
      role: "measure",
      unit: count.unit,
      aggregation: null,
      additivity: "non-additive",
    });
    expect(restored.columns[2]?.dimensionIdentity).toBeUndefined();
    expect(restored.totals).toBeUndefined();
    expect(canvasTransformSchema.parse(cast("integer-to-text"))).toEqual(
      cast("integer-to-text"),
    );
    expect(
      canvasTransformSchema.safeParse({
        ...cast("integer-to-text"),
        params: { ...cast("integer-to-text").params, proof: true },
      }).success,
    ).toBe(false);
    expect(
      executeCanvasTransforms([native], [cast("integer-to-text", "in", "in")]),
    ).toMatchObject({
      ok: false,
      issue: {
        code: "duplicate_field",
        path: ["transforms", 0, "params", "as"],
      },
    });
  });

  it("uses exact UTC whole milliseconds, including zero and a subsecond without rounding", () => {
    const ms = 123;
    const native = tagged(epoch, [
      v(0),
      v(ms),
      v(253402300799999),
      nul,
      missing,
    ]);
    const result = executeCanvasTransforms(
      [native],
      [
        cast("epoch-ms-to-utc"),
        cast("utc-to-epoch-ms", "out", "again", "converted", "roundtrip"),
      ],
    );
    if (!result.ok) throw new Error(JSON.stringify(result.issue));
    const output = result.datasets.get("roundtrip")!;
    expect(output.rows.map(({ values }) => values.out)).toEqual([
      v("1970-01-01T00:00:00.000Z"),
      v("1970-01-01T00:00:00.123Z"),
      v("9999-12-31T23:59:59.999Z"),
      nul,
      missing,
    ]);
    expect(output.rows.map(({ values }) => values.again)).toEqual(
      native.rows.map(({ values }) => values.in),
    );
    expect(output.columns[1]).toMatchObject({
      type: "string",
      role: "dimension",
      unit: "iso-utc-ms",
    });
    expect(output.columns[2]).toMatchObject({
      type: "instant",
      role: "dimension",
      unit: "epoch-ms",
    });
    expect(output.columns[1]?.dimensionIdentity).toBeUndefined();
    expect(output.columns[2]?.dimensionIdentity).toBeUndefined();
  });

  it("rejects ambiguous or malformed cells at their row/field, not through silent normalization", () => {
    const invalid: [Mode, DatasetColumn, DatasetValue][] = [
      ...[
        "1.0",
        "+1",
        "01",
        "-0",
        "1e2",
        " 1",
        "9007199254740992",
        "-9007199254740992",
      ].map((value): [Mode, DatasetColumn, DatasetValue] => [
        "text-to-integer",
        intText,
        v(value),
      ]),
      ...[-0, 1.5, 9007199254740992].map(
        (value): [Mode, DatasetColumn, DatasetValue] => [
          "integer-to-text",
          count,
          v(value),
        ],
      ),
      ...[
        "2026-11-01T01:30:00.000",
        "2026-11-01T01:30:00.000-04:00",
        "2026-02-30T00:00:00.000Z",
        "2026-11-01T24:00:00.000Z",
        "2026-11-01T05:00:60.000Z",
        "2026-11-01T05:00:00.1234Z",
        "2026-11-01T05:00:00Z",
        "1969-12-31T23:59:59.999Z",
      ].map((value): [Mode, DatasetColumn, DatasetValue] => [
        "utc-to-epoch-ms",
        textTime,
        v(value),
      ]),
      ...[-1, -0, 12.5, 253402300800000].map(
        (value): [Mode, DatasetColumn, DatasetValue] => [
          "epoch-ms-to-utc",
          epoch,
          v(value),
        ],
      ),
    ];
    for (const [mode, column, value] of invalid)
      expect(
        executeCanvasTransforms([tagged(column, [nul, value])], [cast(mode)]),
      ).toMatchObject({
        ok: false,
        issue: {
          code: "precision",
          path: ["transforms", 0, "rows", 1, "values", "in"],
        },
      });
    expect(
      executeCanvasTransforms(
        [tagged(count, [v(1000)])],
        [cast("epoch-ms-to-utc")],
      ),
    ).toMatchObject({
      ok: false,
      issue: {
        code: "incompatible_keys",
        path: ["transforms", 0, "params", "fieldId"],
      },
    });
    const approximate = tagged(count, [v(3)]);
    const result = executeCanvasTransforms(
      [
        {
          ...approximate,
          metadata: { ...approximate.metadata, precision: "approximate" },
        },
      ],
      [cast("integer-to-text")],
    );
    expect(
      result.ok && result.datasets.get("converted")?.metadata.precision,
    ).toBe("approximate");
  });
});

describe("ordinary same-query append", () => {
  const select = (id: string, input: string, fields: string[]) =>
    step({
      kind: "project",
      id,
      inputs: [input],
      params: { fields: fields.map((fieldId) => ({ fieldId })) },
    });
  const both = (left: string, right: string) =>
    step({
      id: "occurrences",
      kind: "union",
      inputs: [left, right],
      params: { mode: "append" },
    });
  const fields = [dim("name"), measure("observed")];
  const leaf = table(
    "read",
    fields,
    [
      row([v("empty")], { name: v("empty"), observed: nul }),
      row([v("missing")], { name: v("missing"), observed: missing }),
      row([v("zero")], { name: v("zero"), observed: v(0) }),
    ],
    { observed: v(0) },
  );
  const sorted = step({
    id: "sorted",
    kind: "sort",
    inputs: ["read"],
    params: {
      order: [{ fieldId: "name", direction: "desc", absent: "last" }],
    },
  });
  const zero = step({
    id: "zero",
    kind: "filter",
    inputs: ["read"],
    params: {
      mode: "all",
      predicates: [{ fieldId: "observed", operator: "eq", value: 0 }],
    },
  });
  it("appends overlapping authorized subsets in declared order without inventing a population or replacing absent values", () => {
    const result = read(
      executeCanvasTransforms([leaf], [sorted, zero, both("sorted", "zero")]),
      "occurrences",
    );
    expect(
      result.rows.map(({ key, values }) => [key, values.observed]),
    ).toEqual([
      [[v(0), v("zero")], v(0)],
      [[v(0), v("missing")], missing],
      [[v(0), v("empty")], nul],
      [[v(1), v("zero")], v(0)],
    ]);
    expect(result.columns).toEqual([
      fields[0],
      { ...fields[1], additivity: "non-additive" },
    ]);
    expect(result.totals).toBeUndefined();
    expect(result.metadata).toMatchObject({
      window: metadata.window,
      completeness: "complete",
      precision: "exact",
      appendSelection: {
        kind: "append",
        order: "left-right",
        leftRows: 3,
        rightRows: 1,
        siteKeyUniqueness: "not-proven",
        population: "unproven",
      },
    });
    expect(result.metadata.totalBasis).toBeUndefined();
    expect(result.metadata.provider).toBeUndefined();
    expect(result.metadata.analysis).toBeUndefined();
    // Occurrences can be counted, but overlapping values cannot be totalled.
    const count = (operator: string) =>
      executeCanvasTransforms(
        [leaf],
        [
          sorted,
          zero,
          both("sorted", "zero"),
          step({
            id: "count",
            kind: "group",
            inputs: ["occurrences"],
            params: {
              keys: ["name"],
              measures: [{ as: "n", fieldId: "observed", operator }],
            },
          }),
        ],
      );
    expect(read(count("countPresent"), "count").rows).toEqual([
      row([v("zero")], { name: v("zero"), n: v(2) }),
      row([v("missing")], { name: v("missing"), n: v(0) }),
      row([v("empty")], { name: v("empty"), n: v(0) }),
    ]);
    expect(count("sum")).toMatchObject({
      ok: false,
      issue: { code: "unsupported_shape", path: ["transforms", 3] },
    });
    const empty = read(
      executeCanvasTransforms(
        [{ ...leaf, rows: [] }],
        [sorted, zero, both("zero", "sorted")],
      ),
      "occurrences",
    );
    expect(empty.rows).toEqual([]);
    expect(empty.totals).toBeUndefined();
  });
  it("rejects look-alike independent reads, key collisions within an input, and partial rows", () => {
    const alias = select("copy", "read", ["name", "observed"]);
    expect(
      executeCanvasTransforms(
        [leaf, { ...leaf, id: "other-site" }],
        [both("read", "other-site")],
      ),
    ).toMatchObject({
      ok: false,
      issue: { code: "unsupported_shape", path: ["transforms", 0, "inputs"] },
    });
    const graph = [alias, both("read", "copy")];
    expect(
      executeCanvasTransforms(
        [{ ...leaf, rows: [leaf.rows[0]!, leaf.rows[0]!] }],
        graph,
      ),
    ).toMatchObject({
      ok: false,
      issue: { code: "non_unique_key", path: ["transforms", 1, "inputs", 0] },
    });
    for (const altered of [
      { completeness: "partial" as const },
      { cursor: "next" },
    ])
      expect(
        executeCanvasTransforms(
          [{ ...leaf, metadata: { ...metadata, ...altered } }],
          graph,
        ),
      ).toMatchObject({
        ok: false,
        issue: { code: "incomplete_data" },
      });
    const differentOrder = select("reverse", "read", ["observed", "name"]);
    expect(
      executeCanvasTransforms(
        [leaf],
        [differentOrder, both("read", "reverse")],
      ),
    ).toMatchObject({
      ok: false,
      issue: { code: "incompatible_keys", path: ["transforms", 1, "inputs"] },
    });
    const unavailable = {
      ...leaf,
      metadata: { ...metadata, window: undefined },
    };
    expect(executeCanvasTransforms([unavailable], graph)).toMatchObject({
      ok: false,
      issue: { code: "incompatible_keys", path: ["transforms", 1, "inputs"] },
    });
  });
  it("does not combine like-named measures of different units or grain-changing branches", () => {
    const mixed = table(
      "read",
      [dim("name"), measure("views"), { ...measure("duration"), unit: "ms" }],
      [row([v("a")], { name: v("a"), views: v(2), duration: v(10) })],
    );
    const rename = (id: string, fieldId: string) =>
      step({
        id,
        kind: "project",
        inputs: ["read"],
        params: {
          fields: [{ fieldId: "name" }, { fieldId, as: "value" }],
        },
      });
    expect(
      executeCanvasTransforms(
        [mixed],
        [
          rename("first", "views"),
          rename("second", "duration"),
          both("first", "second"),
        ],
      ),
    ).toMatchObject({ ok: false, issue: { code: "incompatible_keys" } });
    const group = step({
      id: "byName",
      kind: "group",
      inputs: ["read"],
      params: {
        keys: ["name"],
        measures: [{ fieldId: "observed", operator: "sum", as: "observed" }],
      },
    });
    expect(
      executeCanvasTransforms([leaf], [group, both("read", "byName")]),
    ).toMatchObject({
      ok: false,
      issue: { code: "unsupported_shape", path: ["transforms", 1, "inputs"] },
    });
  });
});

describe("internal native append eligibility", () => {
  const window = { fromMs: 0, toMs: 100, timeZone: "UTC" };
  const project = (id: string, fields = ["site", "views"]) => ({
    id,
    kind: "project" as const,
    inputs: ["root"],
    params: { fields: fields.map((fieldId) => ({ fieldId })) },
  });
  const append = {
    id: "appended",
    kind: "union" as const,
    inputs: ["left", "right"],
    params: { mode: "append" as const },
  };

  it("preserves measured zero occurrences without inventing missing or empty rows", () => {
    const proof = RawVisitSiteMetricPartitions.fromCompleteCurrentRaw(
      "views",
      "root",
      window,
      ["zero", "no_row"],
      [{ siteId: "zero", count: 0 }],
    )!;
    const graph = [project("left"), project("right"), append];
    expect(canvasTransformSchema.safeParse(append).success).toBe(true);
    // A public append description never accepts serialized runtime proof.
    expect(
      canvasTransformSchema.safeParse({ ...append, proof: "trusted" }).success,
    ).toBe(false);
    const out = executeInternalScopedMetricDag(proof, graph);
    if (!out.ok) throw new Error(JSON.stringify(out.issue));
    expect(out.datasets.get("appended")?.rows).toEqual([
      { key: [v(0), v("zero")], values: { site: v("zero"), views: v(0) } },
      { key: [v(1), v("zero")], values: { site: v("zero"), views: v(0) } },
    ]);
    const empty = RawVisitSiteMetricPartitions.fromCompleteCurrentRaw(
      "views",
      "root",
      window,
      [],
      [],
    )!;
    const blank = executeInternalScopedMetricDag(empty, graph);
    if (!blank.ok) throw new Error(JSON.stringify(blank.issue));
    expect(blank.datasets.get("appended")).toMatchObject({
      rows: [],
      metadata: {
        completeness: "unknown",
        appendSelection: { leftRows: 0, rightRows: 0 },
      },
    });
    expect(blank.datasets.get("appended")?.totals).toBeUndefined();
  });

  it("rejects incompatible report windows and invalid occurrences without coercing values", () => {
    const { table: source } =
      RawVisitSiteMetricPartitions.fromCompleteCurrentRaw(
        "views",
        "root",
        window,
        ["a"],
        [{ siteId: "a", count: 2 }],
      )!;
    const row = source.rows[0]!;
    for (const [other, code] of [
      [
        {
          ...source,
          metadata: { ...source.metadata, window: { ...window, toMs: 99 } },
        },
        "incompatible_keys",
      ],
      [
        {
          ...source,
          metadata: {
            ...source.metadata,
            window: { ...window, timeZone: "Asia/Shanghai" },
          },
        },
        "incompatible_keys",
      ],
      [
        {
          ...source,
          metadata: { ...source.metadata, precision: "unknown" as const },
        },
        "incompatible_keys",
      ],
      [{ ...source, rows: [row, row] }, "non_unique_key"],
      [
        {
          ...source,
          rows: [{ ...row, values: { ...row.values, views: missing } }],
        },
        "precision",
      ],
    ] as const) {
      try {
        appendNativeVisitRows(
          append,
          source,
          other,
          makeCanvasTransformMeter()(0),
        );
        throw new Error("An unsupported append input was admitted");
      } catch (error) {
        expect(error).toBeInstanceOf(CanvasTransformFailure);
        expect((error as CanvasTransformFailure).issue.code).toBe(code);
      }
    }
  });

  it("rejects other branches, different field order and oversized materialization on one meter", () => {
    const proof = RawVisitSiteMetricPartitions.fromCompleteCurrentRaw(
      "views",
      "root",
      window,
      ["a"],
      [{ siteId: "a", count: 2 }],
    )!;
    expect(
      executeInternalScopedMetricDag(proof, [
        project("left"),
        project("right", ["views", "site"]),
        append,
      ]),
    ).toMatchObject({
      ok: false,
      issue: { code: "incompatible_keys", path: ["transforms", 2, "inputs"] },
    });
    expect(
      executeInternalScopedMetricDag(proof, [
        project("left"),
        {
          id: "right",
          kind: "top",
          inputs: ["root"],
          params: { limit: 1, order: "views-desc", tie: "site-id-asc" },
        },
        append,
      ]),
    ).toMatchObject({
      ok: false,
      issue: { code: "unsupported_shape", path: ["transforms", 2, "inputs"] },
    });
    expect(
      executeCanvasTransforms(
        [proof.table],
        [append as unknown as CanvasTransform],
      ),
    ).toMatchObject({ ok: false, issue: { code: "unknown_dataset" } });
    // The public operator reaches the same rows, but not a derived population.
    expect(
      executeCanvasTransforms([proof.table], [
        project("left"),
        {
          id: "right",
          kind: "group",
          inputs: ["root"],
          params: {
            keys: ["site"],
            measures: [{ fieldId: "views", as: "views", operator: "max" }],
          },
        },
        append,
      ] as unknown as CanvasTransform[]),
    ).toMatchObject({
      ok: false,
      issue: { code: "unsupported_shape", path: ["transforms", 2, "inputs"] },
    });

    const sites = Array.from({ length: 501 }, (_, index) => "site-" + index);
    const many = RawVisitSiteMetricPartitions.fromCompleteCurrentRaw(
      "views",
      "root",
      window,
      sites,
      sites.map((siteId) => ({ siteId, count: 1 })),
    )!;
    expect(
      executeInternalScopedMetricDag(many, [
        project("left"),
        project("right"),
        append,
      ]),
    ).toMatchObject({
      ok: false,
      issue: { code: "budget", path: ["transforms", 2] },
    });
  });
});

describe("internal demanded transform meter", () => {
  it("does not reset the shared work limit across independent projections", () => {
    const columns = Array.from({ length: 32 }, (_, i) => measure("v" + i));
    const rows = Array.from({ length: 1_000 }, (_, index) =>
      row(
        [v(index)],
        Object.fromEntries(columns.map(({ id }) => [id, v(index)])),
      ),
    );
    const source = table("q", columns, rows);
    const nodes = Array.from({ length: 9 }, (_, index) => ({
      index,
      node: {
        kind: "project" as const,
        id: "p" + index,
        inputs: ["q"],
        params: { fields: columns.map(({ id }) => ({ fieldId: id })) },
      },
    }));
    const result = executeInternalDemandedTransforms(
      new Map([["q", { status: "success", dataset: source }]]),
      nodes,
    );
    for (let index = 0; index < 7; index++)
      expect(result.get("p" + index)?.status).toBe("success");
    expect(result.get("p7")).toMatchObject({
      status: "failed",
      issue: { code: "budget", path: ["transforms", 7] },
    });
    expect(result.get("p8")).toMatchObject({
      status: "failed",
      issue: { code: "budget", path: ["transforms", 8] },
    });
  });

  it("propagates partial data, refuses a partial pivot and preserves an independent projection", () => {
    const partial = {
      ...itemData,
      metadata: { ...itemData.metadata, completeness: "partial" as const },
    };
    const result = executeInternalDemandedTransforms(
      new Map([["q", { status: "partial", dataset: partial }]]),
      [
        {
          index: 1,
          node: {
            id: "projection",
            inputs: ["q"],
            kind: "project",
            params: { fields: [{ fieldId: "value" }] },
          },
        },
        {
          index: 4,
          node: {
            id: "pivot",
            inputs: ["q"],
            kind: "pivot",
            params: {
              rowFields: ["k"],
              columnField: "category",
              measures: ["value"],
            },
          },
        },
        {
          index: 5,
          node: {
            id: "blocked",
            inputs: ["pivot"],
            kind: "project",
            params: { fields: [{ fieldId: "k" }] },
          },
        },
      ],
    );
    expect(result.get("projection")?.status).toBe("partial");
    expect(result.get("pivot")).toMatchObject({
      status: "failed",
      issue: { code: "incomplete_data", path: ["transforms", 4] },
    });
    expect(result.get("blocked")).toEqual({
      status: "blocked",
      dependencyId: "pivot",
    });
  });
});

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

  describe("conditional and weighted summaries", () => {
    const summarize = (
      measures: readonly Record<string, unknown>[],
      keys: readonly string[] = ["k"],
    ) =>
      step({
        id: "g",
        kind: "group",
        inputs: ["q"],
        params: { keys, measures },
      });
    const where = (...predicates: unknown[]) => ({ mode: "all", predicates });
    const run = (
      input: DatasetTable,
      measures: readonly Record<string, unknown>[],
      keys?: readonly string[],
    ) => executeCanvasTransforms([input], [summarize(measures, keys)]);

    it("narrows one summary without dropping the group, and keeps zero, null and missing apart", () => {
      const input = table(
        "q",
        [dim("k"), measure("value")],
        [
          row([v(0)], { k: v("a"), value: v(0) }),
          row([v(1)], { k: v("a"), value: v(5) }),
          row([v(2)], { k: v("a"), value: nul }),
          row([v(3)], { k: v("a"), value: missing }),
          row([v(4)], { k: v("b"), value: v(-1) }),
        ],
      );
      const nonNegative = where({ fieldId: "value", operator: "ge", value: 0 });
      const out = read(
        run(input, [
          { as: "all", operator: "countRows" },
          { as: "matched", operator: "countRows", where: nonNegative },
          { as: "sum", fieldId: "value", operator: "sum", where: nonNegative },
          { as: "avg", fieldId: "value", operator: "avg", where: nonNegative },
          {
            as: "blank",
            operator: "countRows",
            where: where({ fieldId: "value", operator: "isNull" }),
          },
          {
            as: "either",
            operator: "countRows",
            where: {
              mode: "any",
              predicates: [
                { fieldId: "value", operator: "isMissing" },
                { fieldId: "value", operator: "eq", value: 5 },
              ],
            },
          },
        ]),
        "g",
      );
      expect(out.rows.map(({ values }) => values)).toEqual([
        {
          k: v("a"),
          all: v(4),
          matched: v(2),
          sum: v(5),
          avg: v(2.5),
          blank: v(1),
          either: v(2),
        },
        {
          k: v("b"),
          all: v(1),
          matched: v(0),
          sum: nul,
          avg: nul,
          blank: v(0),
          either: v(0),
        },
      ]);
      expect(out.columns.map(({ id, additivity }) => [id, additivity])).toEqual(
        [
          ["k", "unknown"],
          ["all", "additive"],
          ["matched", "additive"],
          ["sum", "additive"],
          ["avg", "non-additive"],
          ["blank", "additive"],
          ["either", "additive"],
        ],
      );
      // Every choice stays distinguishable where fields are picked by label.
      expect(out.columns.map(({ label }) => label)).toEqual(
        out.columns.map(({ id }) => id),
      );
      expect(out.totals).toBeUndefined();
    });

    it("weights a mean by its denominator instead of averaging the averages", () => {
      const mean = { ...measure("mean", false), unit: "ms" };
      const input = table(
        "q",
        [dim("k"), mean, measure("weight")],
        [
          row([v(0)], { k: v("a"), mean: v(100), weight: v(3) }),
          row([v(1)], { k: v("a"), mean: v(500), weight: v(1) }),
          // Neither an unknown mean nor an unknown weight enters either sum.
          row([v(2)], { k: v("a"), mean: nul, weight: v(100) }),
          row([v(3)], { k: v("a"), mean: v(900), weight: missing }),
          row([v(4)], { k: v("a"), mean: v(900), weight: v(0) }),
          row([v(5)], { k: v("b"), mean: v(7), weight: v(0) }),
        ],
      );
      const weighted = {
        as: "weighted",
        fieldId: "mean",
        weightFieldId: "weight",
        operator: "weightedAvg",
      };
      const out = read(
        run(input, [
          weighted,
          {
            ...weighted,
            as: "large",
            where: where({ fieldId: "weight", operator: "gt", value: 1 }),
          },
        ]),
        "g",
      );
      expect(out.rows.map(({ values }) => values)).toEqual([
        { k: v("a"), weighted: v(200), large: v(100) },
        { k: v("b"), weighted: nul, large: nul },
      ]);
      expect(
        run(input, [{ as: "naive", fieldId: "mean", operator: "avg" }]),
      ).toMatchObject({
        ok: false,
        issue: {
          code: "unsupported_shape",
          message: expect.stringMatching(/weightedAvg.*ratioOfSums/),
        },
      });
      expect(out.columns[1]).toMatchObject({
        id: "weighted",
        unit: "ms",
        additivity: "non-additive",
      });
      // Two fields make this value, so neither field's label may name it.
      expect(read(run(input, [weighted]), "g").columns[1]).toMatchObject({
        label: "weighted",
      });
      // Only a count-like additive value can be a weight.
      expect(
        run(input, [{ ...weighted, weightFieldId: "mean" }]),
      ).toMatchObject({ ok: false, issue: { code: "unsupported_shape" } });
      expect(
        run(
          {
            ...input,
            rows: [row([v(0)], { k: v("a"), mean: v(1), weight: v(-1) })],
          },
          [weighted],
        ),
      ).toMatchObject({ ok: false, issue: { code: "unsupported_shape" } });
    });

    it("rejects unweighted averages on non-additive bounce-rate and avg-duration metrics while allowing additive counts", () => {
      const bounceRate: DatasetColumn = {
        ...measure("bounce_rate", false),
        label: "traffic.bounce-rate",
        unit: "ratio",
        semanticType: "ratio",
      };
      const avgDuration: DatasetColumn = {
        ...measure("avg_duration", false),
        label: "traffic.avg-duration",
        unit: "ms",
        semanticType: "duration",
      };
      const input = table(
        "q",
        [dim("time", "instant"), measure("views"), bounceRate, avgDuration],
        [
          row([v(0)], {
            time: v(0),
            views: v(100),
            bounce_rate: v(0.1),
            avg_duration: v(10_000),
          }),
          row([v(hour)], {
            time: v(hour),
            views: v(1),
            bounce_rate: v(1),
            avg_duration: v(100_000),
          }),
        ],
      );

      for (const fieldId of ["bounce_rate", "avg_duration"]) {
        expect(
          executeCanvasTransforms(
            [input],
            [
              step({
                id: "g",
                kind: "group",
                inputs: ["q"],
                params: {
                  keys: [],
                  measures: [{ as: "avg", fieldId, operator: "avg" }],
                },
              }),
            ],
          ),
        ).toMatchObject({
          ok: false,
          issue: {
            code: "unsupported_shape",
            message: expect.stringMatching(/weightedAvg.*ratioOfSums/),
          },
        });

        for (const [operation, extra] of [
          ["rollingAvg", { frame: 2 }],
          ["cumulativeAvg", {}],
        ] as const) {
          expect(
            executeCanvasTransforms(
              [input],
              [
                step({
                  id: "w",
                  kind: "window",
                  inputs: ["q"],
                  params: {
                    operation,
                    fieldId,
                    as: "avg",
                    partitionBy: [],
                    order: ordering("time"),
                    ...extra,
                  },
                }),
              ],
            ),
          ).toMatchObject({
            ok: false,
            issue: {
              code: "unsupported_shape",
              message: expect.stringMatching(
                /rollingSum.*cumulativeSum.*formula/,
              ),
            },
          });
        }
      }

      // Additive count metrics AND non-additive per-row distinct count
      // observations (e.g. daily distinct visitors/sessions) pass equal-weight
      // averages, while sums still reject non-additive distinct counts.
      const visitors: DatasetColumn = {
        ...measure("visitors", false),
        label: "traffic.visitors",
        type: "integer",
        unit: "count",
        aggregation: "traffic.visitors",
        semanticType: "count",
      };
      const sessions: DatasetColumn = {
        ...measure("sessions", false),
        label: "traffic.sessions",
        type: "integer",
        unit: "count",
        aggregation: "traffic.sessions",
        semanticType: "count",
      };
      const withCounts = table(
        "q",
        [
          dim("time", "instant"),
          measure("views"),
          visitors,
          sessions,
          bounceRate,
          avgDuration,
        ],
        [
          row([v(0)], {
            time: v(0),
            views: v(100),
            visitors: v(40),
            sessions: v(60),
            bounce_rate: v(0.1),
            avg_duration: v(10_000),
          }),
          row([v(hour)], {
            time: v(hour),
            views: v(1),
            visitors: v(10),
            sessions: v(20),
            bounce_rate: v(1),
            avg_duration: v(100_000),
          }),
        ],
      );
      for (const [fieldId, expected] of [
        ["views", 50.5],
        ["visitors", 25],
        ["sessions", 40],
      ] as const) {
        expect(
          read(
            executeCanvasTransforms(
              [withCounts],
              [
                step({
                  id: "g",
                  kind: "group",
                  inputs: ["q"],
                  params: {
                    keys: [],
                    measures: [{ as: "avg", fieldId, operator: "avg" }],
                  },
                }),
              ],
            ),
            "g",
          ).rows[0]!.values.avg,
        ).toEqual(v(expected));
        for (const [operation, extra] of [
          ["rollingAvg", { frame: 2 }],
          ["cumulativeAvg", {}],
        ] as const) {
          const out = read(
            executeCanvasTransforms(
              [withCounts],
              [
                step({
                  id: "w",
                  kind: "window",
                  inputs: ["q"],
                  params: {
                    operation,
                    fieldId,
                    as: "avg",
                    partitionBy: [],
                    order: ordering("time"),
                    ...extra,
                  },
                }),
              ],
            ),
            "w",
          );
          expect(out.rows[1]!.values.avg).toEqual(v(expected));
        }
      }
      // Summing non-additive distinct counts remains rejected.
      for (const fieldId of ["visitors", "sessions"]) {
        expect(
          executeCanvasTransforms(
            [withCounts],
            [
              step({
                id: "g",
                kind: "group",
                inputs: ["q"],
                params: {
                  keys: [],
                  measures: [{ as: "total", fieldId, operator: "sum" }],
                },
              }),
            ],
          ),
        ).toMatchObject({ ok: false, issue: { code: "unsupported_shape" } });
        for (const [operation, extra] of [
          ["rollingSum", { frame: 2 }],
          ["cumulativeSum", {}],
        ] as const) {
          expect(
            executeCanvasTransforms(
              [withCounts],
              [
                step({
                  id: "w",
                  kind: "window",
                  inputs: ["q"],
                  params: {
                    operation,
                    fieldId,
                    as: "total",
                    partitionBy: [],
                    order: ordering("time"),
                    ...extra,
                  },
                }),
              ],
            ),
          ).toMatchObject({ ok: false, issue: { code: "unsupported_shape" } });
        }
      }
      // Shifted qualifying counts (lag/lead) remain eligible for equal-weight
      // group.avg, while shifted ratios/durations and sums stay rejected.
      for (const shiftOp of ["lag", "lead"] as const) {
        for (const [fieldId, expected] of [
          ["visitors", shiftOp === "lag" ? 40 : 10],
          ["sessions", shiftOp === "lag" ? 60 : 20],
          ["views", shiftOp === "lag" ? 100 : 1],
        ] as const) {
          const shiftedGroupAvg = read(
            executeCanvasTransforms(
              [withCounts],
              [
                step({
                  id: "s",
                  kind: "window",
                  inputs: ["q"],
                  params: {
                    operation: shiftOp,
                    fieldId,
                    as: "shifted",
                    offset: 1,
                    partitionBy: [],
                    order: ordering("time"),
                  },
                }),
                step({
                  id: "g",
                  kind: "group",
                  inputs: ["s"],
                  params: {
                    keys: [],
                    measures: [
                      { as: "avg", fieldId: "shifted", operator: "avg" },
                    ],
                  },
                }),
              ],
            ),
            "g",
          );
          expect(shiftedGroupAvg.rows[0]!.values.avg).toEqual(v(expected));
          expect(
            executeCanvasTransforms(
              [withCounts],
              [
                step({
                  id: "s",
                  kind: "window",
                  inputs: ["q"],
                  params: {
                    operation: shiftOp,
                    fieldId,
                    as: "shifted",
                    offset: 1,
                    partitionBy: [],
                    order: ordering("time"),
                  },
                }),
                step({
                  id: "g",
                  kind: "group",
                  inputs: ["s"],
                  params: {
                    keys: [],
                    measures: [
                      { as: "total", fieldId: "shifted", operator: "sum" },
                    ],
                  },
                }),
              ],
            ),
          ).toMatchObject({ ok: false, issue: { code: "unsupported_shape" } });
        }
        for (const fieldId of ["bounce_rate", "avg_duration"]) {
          expect(
            executeCanvasTransforms(
              [withCounts],
              [
                step({
                  id: "s",
                  kind: "window",
                  inputs: ["q"],
                  params: {
                    operation: shiftOp,
                    fieldId,
                    as: "shifted",
                    offset: 1,
                    partitionBy: [],
                    order: ordering("time"),
                  },
                }),
                step({
                  id: "g",
                  kind: "group",
                  inputs: ["s"],
                  params: {
                    keys: [],
                    measures: [
                      { as: "avg", fieldId: "shifted", operator: "avg" },
                    ],
                  },
                }),
              ],
            ),
          ).toMatchObject({ ok: false, issue: { code: "unsupported_shape" } });
        }
      }
      // Re-averaging a prior rollingAvg output (even of a count) is rejected.
      expect(
        executeCanvasTransforms(
          [withCounts],
          [
            step({
              id: "w1",
              kind: "window",
              inputs: ["q"],
              params: {
                operation: "rollingAvg",
                fieldId: "views",
                as: "smoothed",
                partitionBy: [],
                order: ordering("time"),
                frame: 2,
              },
            }),
            step({
              id: "g2",
              kind: "group",
              inputs: ["w1"],
              params: {
                keys: [],
                measures: [
                  { as: "reavg", fieldId: "smoothed", operator: "avg" },
                ],
              },
            }),
          ],
        ),
      ).toMatchObject({ ok: false, issue: { code: "unsupported_shape" } });
    });

    it("rejects conditions that do not fit the field, partial input and malformed parameters", () => {
      const matched = {
        as: "n",
        operator: "countRows",
        where: where({ fieldId: "value", operator: "eq", value: "4" }),
      };
      expect(run(items, [matched])).toMatchObject({
        ok: false,
        issue: { code: "incompatible_keys" },
      });
      expect(
        run(items, [
          { ...matched, where: where({ fieldId: "nope", operator: "isNull" }) },
        ]),
      ).toMatchObject({ ok: false, issue: { code: "unknown_field" } });
      expect(
        run({ ...items, metadata: { ...items.metadata, truncated: true } }, [
          { as: "n", operator: "countRows" },
        ]),
      ).toMatchObject({ ok: false, issue: { code: "incomplete_data" } });
      for (const bad of [
        { as: "n", fieldId: "value", operator: "weightedAvg" },
        { as: "n", fieldId: "value", operator: "avg", weightFieldId: "value" },
        { as: "n", fieldId: "value", operator: "ratioOfSums" },
        { as: "n", fieldId: "value", operator: "sum", meanFieldId: "value" },
        {
          as: "n",
          fieldId: "value",
          operator: "pooledVariance",
          weightFieldId: "value",
        },
        { as: "n", operator: "countRows", where: where() },
        { as: "n", operator: "countRows", where: { mode: "all" } },
      ])
        expect(
          canvasTransformSchema.safeParse({
            id: "g",
            kind: "group",
            inputs: ["q"],
            params: { keys: [], measures: [bad] },
          }).success,
        ).toBe(false);
    });
  });

  describe("combined statistics", () => {
    const parts = [
      dim("k"),
      { ...measure("sum"), unit: "ms" },
      measure("n"),
      { ...measure("mean", false), aggregation: "avg", measuredField: "f" },
      { ...measure("known"), aggregation: "count_present", measuredField: "f" },
      {
        ...measure("spread", false),
        type: "decimal" as const,
        aggregation: "variance_sample",
        measuredField: "f",
      },
    ];
    const group = (...measures: object[]) =>
      step({
        id: "g",
        kind: "group",
        inputs: ["q"],
        params: { keys: ["k"], measures },
      });
    const ratio = {
      as: "ratio",
      fieldId: "sum",
      denominatorFieldId: "n",
      operator: "ratioOfSums",
    };
    const pooled = {
      as: "pooled",
      fieldId: "spread",
      meanFieldId: "mean",
      weightFieldId: "known",
      operator: "pooledVariance",
    };

    it("divides sums, skips empty groups and stays unknown when a part is", () => {
      const cells = (k: string, sum: DatasetValue, n: DatasetValue) => ({
        k: v(k),
        sum,
        n,
      });
      const out = read(
        executeCanvasTransforms(
          [
            table("q", parts, [
              row([v(0)], cells("a", v(100), v(1))),
              row([v(1)], cells("a", v(20), v(5))),
              // No known values: the sum is null and the count is zero.
              row([v(2)], cells("a", nul, v(0))),
              row([v(3)], cells("exact", v("0.1"), v(3))),
              row([v(4)], cells("none", nul, v(0))),
              row([v(5)], cells("zero", v(0), v(0))),
              row([v(6)], cells("gap", v(8), v(2))),
              row([v(7)], cells("gap", nul, v(2))),
              row([v(8)], cells("lost", v(8), missing)),
            ]),
          ],
          [group(ratio)],
        ),
        "g",
      );
      expect(out.rows.map(({ values }) => values.ratio)).toEqual([
        v(20),
        v(0.1 / 3),
        nul,
        nul,
        nul,
        nul,
      ]);
      // A time per count is a time, and it cannot be summed again.
      expect(out.columns[1]).toMatchObject({
        unit: "ms",
        additivity: "non-additive",
        label: "ratio",
      });
      const alike = read(
        executeCanvasTransforms(
          [table("q", parts, [])],
          [group({ ...ratio, fieldId: "n", denominatorFieldId: "known" })],
        ),
        "g",
      );
      expect(alike.columns[1]).toMatchObject({ unit: "ratio" });
      expect(
        executeCanvasTransforms(
          [table("q", parts, [])],
          [group({ ...ratio, denominatorFieldId: "mean" })],
        ),
      ).toMatchObject({ ok: false, issue: { code: "unsupported_shape" } });
    });

    it("pools a spread from counts, averages and group spreads", () => {
      const cells = (
        k: string,
        known: DatasetValue,
        mean: DatasetValue,
        spread: DatasetValue,
      ) => ({ k: v(k), known, mean, spread });
      const out = read(
        executeCanvasTransforms(
          [
            table("q", parts, [
              // 1, 3, 5 and the single value 11: their sample variance is 56/3.
              row([v(0)], cells("a", v(3), v(3), v("4"))),
              row([v(1)], cells("a", v(1), v(11), nul)),
              row([v(2)], cells("a", v(0), nul, nul)),
              row([v(3)], cells("one", v(1), v(11), nul)),
              row([v(4)], cells("lost", v(2), v(3), missing)),
              row([v(5)], cells("lost", v(2), v(3), v("1"))),
            ]),
          ],
          [group(pooled)],
        ),
        "g",
      );
      const [first, ...rest] = out.rows.map(({ values }) => values.pooled);
      expect(first?.kind === "value" && first.value).toBeCloseTo(56 / 3, 12);
      expect(rest).toEqual([nul, nul]);
      for (const wrong of [
        { fieldId: "mean" },
        { meanFieldId: "sum" },
        { weightFieldId: "n" },
      ])
        expect(
          executeCanvasTransforms(
            [table("q", parts, [])],
            [group({ ...pooled, ...wrong })],
          ),
        ).toMatchObject({ ok: false, issue: { code: "unsupported_shape" } });
      const other = parts.map((column) =>
        column.id === "mean" ? { ...column, measuredField: "g" } : column,
      );
      expect(
        executeCanvasTransforms([table("q", other, [])], [group(pooled)]),
      ).toMatchObject({ ok: false, issue: { code: "unsupported_shape" } });
    });
  });

  describe("appending separate queries", () => {
    const append = (source?: unknown) =>
      step({
        id: "u",
        kind: "union",
        inputs: ["q", "r"],
        params: { mode: "append", ...(source ? { source } : {}) },
      });
    const named = append({ as: "from", labels: ["Alpha", "Beta"] });
    const second = { ...items, id: "r" };

    it("names the input of every row and claims no total", () => {
      const out = read(
        executeCanvasTransforms(
          [{ ...items, totals: { value: v(10) } }, second],
          [named],
        ),
        "u",
      );
      expect(out.rows).toHaveLength(8);
      expect(out.rows[0]).toEqual({
        key: [v(0), v("a"), v("x")],
        values: {
          from: v("Alpha"),
          k: v("a"),
          category: v("x"),
          value: v(4),
        },
      });
      expect(out.rows[4]?.values).toMatchObject({
        from: v("Beta"),
        k: v("a"),
      });
      expect(out.columns[0]).toMatchObject({
        id: "from",
        role: "dimension",
        type: "string",
      });
      expect(out.columns.at(-1)).toMatchObject({ additivity: "non-additive" });
      expect(out.totals).toBeUndefined();
      // Different kinds of facts can stand side by side once they are named.
      const visits = { ...second, metadata: { ...metadata, grain: "visit" } };
      expect(executeCanvasTransforms([items, visits], [named]).ok).toBe(true);
    });

    it("refuses unnamed queries, other periods, fields and duplicate names", () => {
      expect(
        executeCanvasTransforms([items, second], [append()]),
      ).toMatchObject({ ok: false, issue: { code: "unsupported_shape" } });
      for (const right of [
        {
          ...second,
          metadata: {
            ...metadata,
            window: { ...metadata.window!, toMs: hour },
          },
        },
        {
          ...second,
          columns: second.columns.map((column) =>
            column.id === "value" ? { ...column, unit: "ms" } : column,
          ),
        },
      ])
        expect(executeCanvasTransforms([items, right], [named])).toMatchObject({
          ok: false,
          issue: { code: "incompatible_keys" },
        });
      expect(
        executeCanvasTransforms(
          [items, { ...second, metadata: { ...metadata, truncated: true } }],
          [named],
        ),
      ).toMatchObject({ ok: false, issue: { code: "incomplete_data" } });
      expect(
        executeCanvasTransforms(
          [items, second],
          [append({ as: "k", labels: ["Alpha", "Beta"] })],
        ),
      ).toMatchObject({ ok: false, issue: { code: "duplicate_field" } });
      expect(
        canvasTransformSchema.safeParse({
          ...named,
          params: {
            mode: "append",
            source: { as: "from", labels: ["Same", "Same"] },
          },
        }).success,
      ).toBe(false);
    });
  });

  describe("shared and unused steps", () => {
    const sort = (id: string, input = "q") =>
      step({
        id,
        kind: "sort",
        inputs: [input],
        params: { order: ordering("value") },
      });

    it("evaluates identical steps once, with the result of separate ones", () => {
      const extra = Array.from({ length: 24 }, (_, i) => `extra${i}`);
      const wide = {
        ...items,
        columns: [...items.columns, ...extra.map((id) => measure(id))],
        rows: Array.from({ length: 900 }, (_, i) =>
          row([v(i)], {
            k: v("k" + i),
            category: v("x"),
            value: v(i),
            ...Object.fromEntries(extra.map((id) => [id, v(i)])),
          }),
        ),
      };
      const copies = Array.from({ length: 14 }, (_, i) => sort(`s${i}`));
      const result = executeCanvasTransforms([wide], copies);
      const first = read(result, "s0");
      for (const { id } of copies)
        expect(read(result, id)).toEqual({ ...first, id });
      // Fourteen different sorts of this table exceed the same work limit.
      expect(
        executeCanvasTransforms(
          [wide],
          copies.map(({ id }, i) =>
            step({
              id,
              kind: "sort",
              inputs: ["q"],
              params: { order: ordering("value"), limit: i + 1 },
            }),
          ),
        ),
      ).toMatchObject({ ok: false, issue: { code: "budget" } });
      // Each formula reads its own earlier output, so neither replaces the other.
      const formula = (id: string) =>
        step({
          id,
          kind: "formula",
          inputs: ["q"],
          params: {
            dialect: "expr-v1",
            outputs: [
              {
                fieldId: "twice",
                expression: "x * 2",
                variables: [
                  { name: "x", ref: { datasetId: "q", fieldId: "value" } },
                ],
              },
              {
                fieldId: "more",
                expression: "y * 3",
                variables: [
                  { name: "y", ref: { datasetId: id, fieldId: "twice" } },
                ],
              },
            ],
          },
        });
      const formulas = executeCanvasTransforms(
        [items],
        [formula("f1"), formula("f2")],
      );
      expect(read(formulas, "f1").rows).toEqual(read(formulas, "f2").rows);
      expect(read(formulas, "f2").rows[0]?.values.more).toEqual(v(24));
    });

    it("skips steps outside the live set without calling the card incomplete", () => {
      const broken = step({
        id: "broken",
        kind: "sort",
        inputs: ["q"],
        params: { order: ordering("absent") },
      });
      const steps = [broken, sort("wanted"), sort("child", "broken")];
      const all = executeCanvasCardTransforms([items], [], steps);
      expect(all.current).toMatchObject({ complete: false });
      expect(all.current.issues).toHaveLength(2);
      const visible = executeCanvasCardTransforms(
        [items],
        [items],
        steps,
        undefined,
        new Set(["q", "wanted"]),
      );
      for (const side of [visible.current, visible.reference!]) {
        expect(side).toMatchObject({ complete: true, issues: [] });
        expect(side.datasets.map(({ id }) => id)).toEqual(["q", "wanted"]);
      }
      expect(visible.current.datasets[1]).toEqual(
        all.current.datasets.find(({ id }) => id === "wanted"),
      );
    });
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

describe("typed filtering and deterministic mixed presentation axes", () => {
  const amounts = table(
    "q",
    [dim("k"), measure("value")],
    [
      row([v("below")], { k: v("below"), value: v(-1) }),
      row([v("zero")], { k: v("zero"), value: v(0) }),
      row([v("above")], { k: v("above"), value: v(1) }),
      row([v("null")], { k: v("null"), value: nul }),
      row([v("missing")], { k: v("missing") }),
    ],
  );

  it.each([
    ["isNull", undefined, ["null"]],
    ["isMissing", undefined, ["missing"]],
    ["isPresent", undefined, ["below", "zero", "above"]],
    ["ne", 0, ["below", "above"]],
    ["gt", 0, ["above"]],
    ["lt", 0, ["below"]],
    ["le", 0, ["below", "zero"]],
  ] as const)(
    "keeps only the explicitly matched rows for %s",
    (operator, literal, expected) => {
      const filter = step({
        id: "f",
        kind: "filter",
        inputs: ["q"],
        params: {
          mode: "all",
          predicates: [
            {
              fieldId: "value",
              operator,
              ...(literal === undefined ? {} : { value: literal }),
            },
          ],
        },
      });
      expect(
        read(executeCanvasTransforms([amounts], [filter]), "f").rows.map(
          (r) => r.key[0],
        ),
      ).toEqual(expected.map(v));
    },
  );

  it("supports disjunction without defaulting an absent field to zero", () => {
    const filter = (value: number | string) =>
      step({
        id: "f",
        kind: "filter",
        inputs: ["q"],
        params: {
          mode: "any",
          predicates: [
            { fieldId: "value", operator: "gt", value },
            { fieldId: "value", operator: "isNull" },
          ],
        },
      });
    expect(
      read(executeCanvasTransforms([amounts], [filter(0)]), "f").rows.map(
        (r) => r.key[0],
      ),
    ).toEqual([v("above"), v("null")]);
    expect(executeCanvasTransforms([amounts], [filter("0")])).toMatchObject({
      ok: false,
      issue: { code: "incompatible_keys" },
    });
  });

  it("orders interval endpoints and closure, then boolean values and tagged absence", () => {
    const interval = (lower: number, upper: number, upperInclusive: boolean) =>
      ({
        kind: "value",
        value: { lower, upper, upperInclusive },
      }) as const;
    const data = table(
      "q",
      [dim("band", "interval"), dim("flag", "boolean")],
      [
        row([v("closed")], { band: interval(1, 2, true), flag: v(false) }),
        row([v("open-true")], { band: interval(1, 2, false), flag: v(true) }),
        row([v("missing")], { band: missing, flag: v(false) }),
        row([v("wide")], { band: interval(1, 3, false), flag: v(false) }),
        row([v("open-false")], { band: interval(1, 2, false), flag: v(false) }),
        row([v("null")], { band: nul, flag: v(false) }),
      ],
    );
    const sort = step({
      id: "s",
      kind: "sort",
      inputs: ["q"],
      params: {
        order: [
          { fieldId: "band", direction: "asc", absent: "first" },
          ...ordering("flag"),
        ],
      },
    });
    expect(
      read(executeCanvasTransforms([data], [sort]), "s").rows.map(
        (r) => r.key[0],
      ),
    ).toEqual(
      ["missing", "null", "open-false", "open-true", "closed", "wide"].map(v),
    );
  });
});

describe("aggregate shape and exact diagnostic oracles", () => {
  const decimal = { ...measure("value"), type: "decimal" } as const;
  const group = step({
    id: "g",
    kind: "group",
    inputs: ["q"],
    params: {
      keys: [],
      measures: [
        { as: "rows", operator: "countRows" },
        { fieldId: "value", as: "present", operator: "countPresent" },
        { fieldId: "value", as: "min", operator: "min" },
        { fieldId: "value", as: "max", operator: "max" },
      ],
    },
  });

  it("produces an empty scalar with zero counts while extrema remain null", () => {
    const empty = read(
      executeCanvasTransforms([table("q", [decimal], [])], [group]),
      "g",
    );
    expect(empty.rows).toEqual([
      row([], { rows: v(0), present: v(0), min: nul, max: nul }),
    ]);
  });

  it("computes exact extrema independently of input order and excludes absent cells", () => {
    const values = [
      "9007199254740993.10",
      "9007199254740993.09",
      "-0.01",
      "9007199254740993.11",
    ];
    const data = table(
      "q",
      [decimal],
      [
        ...values.map((x, i) => row([v(i)], { value: v(x) })),
        row([v(4)], { value: nul }),
        row([v(5)], {}),
      ],
    );
    const grouped = read(executeCanvasTransforms([data], [group]), "g");
    expect(grouped.rows).toEqual([
      row([], {
        rows: v(6),
        present: v(4),
        min: v("-0.01"),
        max: v("9007199254740993.11"),
      }),
    ]);
    const mixed = table(
      "q",
      [decimal],
      [row([v(0)], { value: v("0.11") }), row([v(1)], { value: v(0.1) })],
    );
    expect(executeCanvasTransforms([mixed], [group])).toMatchObject({
      ok: false,
      issue: { code: "precision" },
    });
  });

  it("keeps exact formula cells, deduplicates value errors, and downgrades only precision evidence", () => {
    const data = table(
      "q",
      [decimal, { ...decimal, id: "divisor" }],
      [
        row([v(0)], { value: v("1"), divisor: v("3") }),
        row([v(1)], { value: v("2"), divisor: v("3") }),
        row([v(2)], { value: v("1"), divisor: v("0") }),
        row([v(3)], { value: v("9"), divisor: v("4") }),
        row([v(4)], { divisor: v("2") }),
      ],
    );
    const params = {
      dialect: "expr-v1",
      outputs: [
        {
          fieldId: "ratio",
          expression: "a / b",
          variables: [
            { name: "a", ref: { datasetId: "q", fieldId: "value" } },
            { name: "b", ref: { datasetId: "q", fieldId: "divisor" } },
          ],
        },
      ],
    };
    const evaluate = step({ id: "f", kind: "formula", inputs: ["q"], params });
    const result = executeCanvasTransforms([data], [evaluate]);
    const evaluated = read(result, "f");
    expect(evaluated.rows.map((r) => r.values.ratio)).toEqual([
      nul,
      nul,
      nul,
      v("2.25"),
      missing,
    ]);
    expect(evaluated.columns.at(-1)).toMatchObject({
      id: "ratio",
      type: "decimal",
    });
    expect(evaluated.metadata).toMatchObject({
      precision: "unknown",
      completeness: "partial",
    });
    if (!result.ok) throw Error("formula should collect cell-level issues");
    expect(result.issues.map((issue) => issue.code)).toEqual([
      "precision",
      "invalid_formula",
    ]);
    const alter = (
      fieldId: string,
      expression: string,
      variableField = "value",
    ) =>
      step({
        id: "f",
        kind: "formula",
        inputs: ["q"],
        params: {
          ...params,
          outputs: [
            {
              fieldId,
              expression,
              variables: [
                { name: "a", ref: { datasetId: "q", fieldId: variableField } },
              ],
            },
          ],
        },
      });
    expect(
      executeCanvasTransforms([data], [alter("value", "a")]),
    ).toMatchObject({ ok: false, issue: { code: "duplicate_field" } });
    expect(
      executeCanvasTransforms([data], [alter("result", "a", "absentColumn")]),
    ).toMatchObject({ ok: false, issue: { code: "unknown_field" } });
    expect(
      executeCanvasTransforms([data], [alter("result", "sqrt(")]),
    ).toMatchObject({ ok: false, issue: { code: "invalid_formula" } });
  });
});

describe("calendar boundary windows and conservative normalization", () => {
  const starts = [
    Date.UTC(2026, 2, 8, 5),
    Date.UTC(2026, 2, 9, 4),
    Date.UTC(2026, 2, 10, 4),
    Date.UTC(2026, 2, 12, 4),
    Date.UTC(2026, 2, 13, 4),
    Date.UTC(2026, 2, 14, 4),
  ];
  const end = [
    ...starts.slice(1, 3),
    Date.UTC(2026, 2, 11, 4),
    ...starts.slice(4),
    Date.UTC(2026, 2, 15, 4),
  ];
  const buckets: DatasetTable = {
    ...table(
      "q",
      [dim("time", "instant"), dim("end", "instant"), measure("value")],
      [v(0), v(10), nul, v(6), missing, v(12)].map((value, i) =>
        row([v(starts[i]!)], { time: v(starts[i]!), end: v(end[i]!), value }),
      ),
    ),
    metadata: {
      ...metadata,
      window: {
        fromMs: starts[0]!,
        toMs: end.at(-1)!,
        timeZone: "America/New_York",
      },
    },
  };
  const window = (operation: string, extra: Record<string, unknown> = {}) =>
    step({
      id: "w",
      kind: "window",
      inputs: ["q"],
      params: {
        operation,
        fieldId: "value",
        as: "calc",
        partitionBy: [],
        order: ordering("time"),
        gap: "contiguous",
        bucketEndField: "end",
        ...extra,
      },
    });
  const normalize = (method: string, extra: Record<string, unknown> = {}) =>
    step({
      id: "n",
      kind: "normalize",
      inputs: ["q"],
      params: {
        method,
        fieldId: "value",
        as: "normalized",
        partitionBy: [],
        ...extra,
      },
    });

  it("retains real 23-hour bucket adjacency through DST without bridging the absent report day", () => {
    expect(starts[1]! - starts[0]!).toBe(23 * hour);
    expect(
      read(executeCanvasTransforms([buckets], [window("lead")]), "w").rows.map(
        (r) => r.values.calc,
      ),
    ).toEqual([v(10), nul, missing, missing, v(12), missing]);
    expect(
      read(
        executeCanvasTransforms([buckets], [window("rateOfChange")]),
        "w",
      ).rows.map((r) => r.values.calc),
    ).toEqual([missing, nul, nul, missing, missing, missing]);
  });

  it("rejects overlapping or unproven bounds and a non-additive rolling sum", () => {
    const overlaps = {
      ...buckets,
      rows: buckets.rows.map((r, i) =>
        i === 0
          ? { ...r, values: { ...r.values, end: v(starts[1]! + hour) } }
          : r,
      ),
    };
    expect(executeCanvasTransforms([overlaps], [window("lag")])).toMatchObject({
      ok: false,
      issue: { code: "non_unique_key" },
    });
    expect(
      executeCanvasTransforms(
        [{ ...buckets, metadata: { ...metadata, window: undefined } }],
        [window("lag")],
      ),
    ).toMatchObject({ ok: false, issue: { code: "incompatible_keys" } });
    const distinct = {
      ...buckets,
      columns: [
        dim("time", "instant"),
        dim("end", "instant"),
        measure("value", false),
      ],
    };
    expect(
      executeCanvasTransforms([distinct], [window("rollingSum", { frame: 2 })]),
    ).toMatchObject({ ok: false, issue: { code: "unsupported_shape" } });
  });

  it("retains absence, handles zero totals without infinity, and rejects negative shares", () => {
    const data = (values: DatasetValue[], total = v(0)): DatasetTable => ({
      ...table(
        "q",
        [measure("value"), dim("time", "instant")],
        values.map((value, i) => row([v(i)], { value, time: v(i) })),
        { value: total },
      ),
      metadata: { ...metadata, totalBasis: "independent-query" },
    });
    const output = (input: DatasetTable, method: string) =>
      read(executeCanvasTransforms([input], [normalize(method)]), "n").rows.map(
        (r) => r.values.normalized,
      );
    expect(output(data([v(5), nul, v(2), missing, v(5)]), "minMax")).toEqual([
      v(1),
      nul,
      v(0),
      missing,
      v(1),
    ]);
    expect(output(data([v(0), nul, missing]), "percentOfTotal")).toEqual([
      nul,
      nul,
      missing,
    ]);
    expect(
      executeCanvasTransforms(
        [data([v(-1), v(6)], v(5))],
        [normalize("percentOfTotal")],
      ),
    ).toMatchObject({ ok: false, issue: { code: "unsupported_shape" } });
    expect(
      executeCanvasTransforms(
        [{ ...data([v(1)], v(2)), metadata }],
        [normalize("percentOfTotal")],
      ),
    ).toMatchObject({ ok: false, issue: { code: "incomplete_data" } });
    expect(
      executeCanvasTransforms(
        [items],
        [normalize("indexBase100", { order: ordering("k") })],
      ),
    ).toMatchObject({ ok: false, issue: { code: "non_unique_key" } });
  });
});

describe("fail-closed shapes and independent ranked series", () => {
  const split = (other: "off" | "verified", ranked = false) =>
    step({
      id: "s",
      kind: "seriesSplit",
      inputs: ranked ? ["q", "ranked"] : ["q"],
      params: {
        seriesField: "category",
        periodKeys: ["k"],
        weightField: "value",
        limit: 1,
        other,
        ...(ranked
          ? { ranking: { seriesField: "category", weightField: "value" } }
          : {}),
      },
    });
  const setFirst = (value: DatasetValue) => ({
    ...items,
    rows: items.rows.map((r, i) =>
      i === 0 ? { ...r, values: { ...r.values, value } } : r,
    ),
  });

  it("rejects missing/negative weights for verified Other but does not count them when Other is off", () => {
    expect(
      executeCanvasTransforms([setFirst(nul)], [split("verified")]),
    ).toMatchObject({ ok: false, issue: { code: "incomplete_data" } });
    expect(
      executeCanvasTransforms([setFirst(v(-1))], [split("verified")]),
    ).toMatchObject({ ok: false, issue: { code: "unsupported_shape" } });
    const top = read(
      executeCanvasTransforms([setFirst(nul)], [split("off")]),
      "s",
    );
    expect(top.rows.map((r) => r.values.category)).toEqual([v("y")]);
    expect(
      executeCanvasTransforms([setFirst(v(false))], [split("off")]),
    ).toMatchObject({ ok: false, issue: { code: "unsupported_shape" } });
  });

  it("rejects duplicate within-period series and independent ranks which omit a visible group", () => {
    const duplicates = { ...items, rows: [...items.rows, items.rows[0]!] };
    expect(executeCanvasTransforms([duplicates], [split("off")])).toMatchObject(
      { ok: false, issue: { code: "non_unique_key" } },
    );
    const ranked = table(
      "ranked",
      [dim("category"), measure("value")],
      [
        row([v("x")], { category: v("x"), value: v(5) }),
        row([v("y")], { category: v("y"), value: v(3) }),
      ],
    );
    expect(
      executeCanvasTransforms([items, ranked], [split("off", true)]),
    ).toMatchObject({ ok: false, issue: { code: "incomplete_data" } });
  });

  it("rejects heterogeneous unpivot measures, duplicate output keys and keyed scalar broadcast", () => {
    const unfold = (fields: string[]) =>
      step({
        id: "u",
        kind: "unpivot",
        inputs: ["q"],
        params: {
          keyFields: ["k"],
          fields,
          nameField: "field",
          valueField: "cell",
        },
      });
    expect(
      executeCanvasTransforms([items], [unfold(["category", "value"])]),
    ).toMatchObject({ ok: false, issue: { code: "incompatible_keys" } });
    expect(executeCanvasTransforms([items], [unfold(["value"])])).toMatchObject(
      { ok: false, issue: { code: "non_unique_key" } },
    );
    const keyed = table(
      "s",
      [measure("scale")],
      [row([v("keyed")], { scale: v(2) })],
    );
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
    expect(executeCanvasTransforms([items, keyed], [broadcast])).toMatchObject({
      ok: false,
      issue: { code: "non_unique_key" },
    });
  });

  it("fails an overly long graph or deep chain before reading another intermediate result", () => {
    const project = (id: string, input: string) =>
      step({
        id,
        kind: "project",
        inputs: [input],
        params: { fields: [{ fieldId: "value" }] },
      });
    expect(
      executeCanvasTransforms(
        [items],
        Array.from({ length: 17 }, (_, i) => project("n" + i, "q")),
      ),
    ).toMatchObject({ ok: false, issue: { code: "budget" } });
    expect(
      executeCanvasTransforms(
        [items],
        Array.from({ length: 9 }, (_, i) =>
          project("n" + i, i === 0 ? "q" : "n" + (i - 1)),
        ),
      ),
    ).toMatchObject({ ok: false, issue: { code: "budget" } });
    const wide = table(
      "q",
      Array.from({ length: 33 }, (_, i) => measure("m" + i)),
      [],
    );
    expect(executeCanvasTransforms([wide], [project("p", "q")])).toMatchObject({
      ok: false,
      issue: { code: "budget" },
    });
  });
});

describe("authored Canvas contract rejects operations whose semantics are ambiguous", () => {
  const single = {
    fieldId: "result",
    expression: "A",
    variables: [{ name: "A", ref: { datasetId: "q", fieldId: "value" } }],
  };
  const order = ordering("time");
  const window = {
    id: "w",
    kind: "window",
    inputs: ["q"],
    params: {
      operation: "lag",
      fieldId: "value",
      as: "out",
      partitionBy: [],
      order,
    },
  };
  const norm = {
    id: "n",
    kind: "normalize",
    inputs: ["q"],
    params: {
      method: "percentOfTotal",
      fieldId: "value",
      as: "out",
      partitionBy: [],
    },
  };
  const aligned = {
    id: "a",
    kind: "align",
    inputs: ["q", "other"],
    params: {
      mode: "inner",
      keys: [],
      matchAbsent: "never",
      broadcast: "none",
    },
  };
  const formula = {
    id: "f",
    kind: "formula",
    inputs: ["q"],
    params: { dialect: "expr-v1", outputs: [single] },
  };
  it.each([
    [
      "rank without its independent query",
      {
        id: "s",
        kind: "seriesSplit",
        inputs: ["q"],
        params: {
          seriesField: "category",
          periodKeys: ["k"],
          weightField: "value",
          limit: 2,
          other: "off",
          ranking: { seriesField: "category", weightField: "value" },
        },
      },
      ["params", "ranking"],
    ],
    ["keyless keyed join", aligned, ["params", "keys"]],
    [
      "outer scalar broadcast",
      {
        ...aligned,
        params: { ...aligned.params, broadcast: "right", mode: "full" },
      },
      ["params", "mode"],
    ],
    [
      "unaligned expr inputs",
      { ...formula, inputs: ["q", "other"] },
      ["inputs"],
    ],
    [
      "multiple legacy outputs",
      {
        ...formula,
        params: {
          dialect: "legacy-af",
          outputs: [single, { ...single, fieldId: "second" }],
        },
      },
      ["params", "outputs"],
    ],
    [
      "duplicate named output",
      { ...formula, params: { ...formula.params, outputs: [single, single] } },
      ["params", "outputs", 1, "fieldId"],
    ],
    [
      "forward self-reference",
      {
        ...formula,
        params: {
          ...formula.params,
          outputs: [
            {
              ...single,
              variables: [
                { name: "A", ref: { datasetId: "f", fieldId: "later" } },
              ],
            },
            { ...single, fieldId: "later" },
          ],
        },
      },
      ["params", "outputs", 0, "variables", 0],
    ],
    [
      "rolling without a declared frame",
      { ...window, params: { ...window.params, operation: "rollingAvg" } },
      ["params", "frame"],
    ],
    [
      "rank offset",
      { ...window, params: { ...window.params, operation: "rank", offset: 2 } },
      ["params", "offset"],
    ],
    [
      "contiguous without end bounds",
      { ...window, params: { ...window.params, gap: "contiguous" } },
      ["params", "bucketEndField"],
    ],
    [
      "backward contiguous order",
      {
        ...window,
        params: {
          ...window.params,
          gap: "contiguous",
          bucketEndField: "end",
          order: [{ fieldId: "time", direction: "desc", absent: "last" }],
        },
      },
      ["params", "order"],
    ],
    [
      "unsorted base 100",
      { ...norm, params: { ...norm.params, method: "indexBase100" } },
      ["params", "order"],
    ],
    [
      "unproved partition denominator",
      { ...norm, params: { ...norm.params, partitionBy: ["k"] } },
      ["params", "partitionBy"],
    ],
  ] as const)(
    "reports the actionable field path for %s",
    (_label, input, issuePath) => {
      const saved = canvasTransformSchema.safeParse(input);
      expect(saved.success).toBe(false);
      if (saved.success) throw Error("invalid chart contract accepted");
      expect(saved.error.issues.map((issue) => issue.path)).toContainEqual([
        ...issuePath,
      ]);
    },
  );
});

describe("remaining join and materialization guardrails", () => {
  it("does not coerce differently typed category keys into a join", () => {
    const right = table(
      "right",
      [dim("key", "integer"), measure("count")],
      [row([v(1)], { key: v(1), count: v(4) })],
    );
    const join = step({
      id: "j",
      kind: "align",
      inputs: ["q", "right"],
      params: {
        mode: "inner",
        keys: [{ left: "k", right: "key" }],
        matchAbsent: "never",
        broadcast: "none",
        rightFields: [{ fieldId: "count", as: "rightCount" }],
      },
    });
    expect(executeCanvasTransforms([items, right], [join])).toMatchObject({
      ok: false,
      issue: {
        code: "incompatible_keys",
        message: "Key types or units differ",
      },
    });
  });

  it("rejects materializing a wide pivot even though the long-form input fits the row and column budgets", () => {
    const input = table(
      "q",
      [dim("k"), dim("category"), measure("value")],
      Array.from({ length: 33 }, (_, i) =>
        row([v(i)], {
          k: v("group"),
          category: v("category" + i),
          value: v(i + 1),
        }),
      ),
    );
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
    expect(executeCanvasTransforms([input], [pivot])).toMatchObject({
      ok: false,
      issue: {
        code: "budget",
        message: "Materialized table exceeds row, column or cell limit",
      },
    });
  });

  it("rejects corrupted mixed-key storage types rather than sorting by string coercion", () => {
    const input = table(
      "q",
      [dim("key")],
      [
        row([v("left")], { key: v("true") }),
        row([v("right")], { key: v(true) }),
      ],
    );
    const sort = step({
      id: "s",
      kind: "sort",
      inputs: ["q"],
      params: { order: ordering("key") },
    });
    expect(executeCanvasTransforms([input], [sort])).toMatchObject({
      ok: false,
      issue: { code: "incompatible_keys", message: "Mixed key types" },
    });
  });
});

describe("archived A–F input validation", () => {
  const old = (expression: string, two = false) =>
    step({
      id: "f",
      kind: "formula",
      inputs: two ? ["q", "second"] : ["q"],
      params: {
        dialect: "legacy-af",
        outputs: [
          {
            expression,
            fieldId: "result",
            variables: [
              { name: "A", ref: { datasetId: "q", fieldId: "value" } },
              ...(two
                ? [
                    {
                      name: "B",
                      ref: { datasetId: "second", fieldId: "value" },
                    },
                  ]
                : []),
            ],
          },
        ],
      },
    });

  it("rejects invalid grammar and referenced but unbound operands before evaluation", () => {
    expect(executeCanvasTransforms([calendar], [old("A + )")])).toMatchObject({
      ok: false,
      issue: { code: "invalid_formula", message: "Invalid legacy formula" },
    });
    expect(executeCanvasTransforms([calendar], [old("A + B")])).toMatchObject({
      ok: false,
      issue: { code: "unknown_dataset", message: "Missing legacy operand B" },
    });
  });

  it("preserves the scalar-versus-timeline boundary and refuses duplicate or untyped epochs", () => {
    const scalar = table(
      "second",
      [measure("value")],
      [row([], { value: v(2) })],
    );
    expect(
      executeCanvasTransforms([calendar, scalar], [old("A / B", true)]),
    ).toMatchObject({
      ok: false,
      issue: {
        code: "incompatible_keys",
        message: "Legacy time series and scalar formulas cannot be mixed",
      },
    });
    const malformed = {
      ...calendar,
      rows: [row([v("iso")], { time: v("2026-12-17T00:00:00Z"), value: v(1) })],
    };
    expect(executeCanvasTransforms([malformed], [old("A")])).toMatchObject({
      ok: false,
      issue: {
        code: "incompatible_keys",
        message: "Legacy timeline requires epoch milliseconds",
      },
    });
    const duplicate = {
      ...calendar,
      rows: [
        row([v("one")], { time: v(0), value: v(2) }),
        row([v("two")], { time: v(0), value: v(5) }),
      ],
    };
    expect(executeCanvasTransforms([duplicate], [old("A")])).toMatchObject({
      ok: false,
      issue: {
        code: "non_unique_key",
        message: "Duplicate legacy operand time bucket",
      },
    });
  });
});

describe("conservative composition and window numerical boundaries", () => {
  it("does not rank incomparable exact decimals and binary fractions from an independent ranking", () => {
    const ranking = table(
      "ranked",
      [dim("category"), measure("value")],
      [
        row([v("x")], { category: v("x"), value: v("0.1") }),
        row([v("y")], { category: v("y"), value: v(0.2) }),
        row([v("z")], { category: v("z"), value: v("0.3") }),
      ],
    );
    const split = step({
      id: "p",
      kind: "seriesSplit",
      inputs: ["q", "ranked"],
      params: {
        seriesField: "category",
        periodKeys: ["k"],
        weightField: "value",
        limit: 1,
        other: "off",
        ranking: { seriesField: "category", weightField: "value" },
      },
    });
    expect(executeCanvasTransforms([items, ranking], [split])).toMatchObject({
      ok: false,
      issue: {
        code: "precision",
        message: "Cannot compare series without losing precision",
      },
    });
  });

  it("requires deterministic window order and additive denominators for compositional shares", () => {
    const window = step({
      id: "w",
      kind: "window",
      inputs: ["q"],
      params: {
        operation: "lag",
        fieldId: "value",
        as: "out",
        partitionBy: [],
        order: ordering("k"),
      },
    });
    expect(executeCanvasTransforms([items], [window])).toMatchObject({
      ok: false,
      issue: {
        code: "non_unique_key",
        message:
          "Window order must uniquely identify rows within each partition",
      },
    });
    const normalize = (method: "minMax" | "percentOfTotal") =>
      step({
        id: "n",
        kind: "normalize",
        inputs: ["q"],
        params: { method, fieldId: "value", as: "out", partitionBy: [] },
      });
    const distinct = {
      ...items,
      columns: [dim("k"), dim("category"), measure("value", false)],
    };
    expect(
      executeCanvasTransforms([distinct], [normalize("percentOfTotal")]),
    ).toMatchObject({
      ok: false,
      issue: {
        code: "unsupported_shape",
        message: "Percent of total requires an additive field",
      },
    });
    const exact = table(
      "q",
      [{ ...measure("value"), type: "decimal" }],
      [
        row([v(0)], { value: v("0") }),
        row([v(1)], { value: v("1") }),
        row([v(2)], { value: v("3") }),
      ],
    );
    expect(
      executeCanvasTransforms([exact], [normalize("minMax")]),
    ).toMatchObject({
      ok: false,
      issue: {
        code: "precision",
        message: "Numeric precision cannot be preserved",
      },
    });
  });
});

describe("internal trusted Visit reaggregation", () => {
  const report = { fromMs: 1, toMs: 10, timeZone: "UTC" };
  const a = { siteId: "a", numerator: 1, denominator: 1 };
  const b = { siteId: "b", numerator: 0, denominator: 4 };
  const create = RawVisitSiteMetricPartitions.fromCompleteCurrentRaw.bind(
    RawVisitSiteMetricPartitions,
    "bounceRate",
    "query",
    report,
  );

  const node = {
    id: "merged",
    kind: "reaggregate" as const,
    inputs: ["query"],
    params: { fieldId: "bounceRate", as: "ratio" },
  };

  it("rejects overlapping, unauthorized, unsafe, or unidentified partitions", () => {
    expect(create(["a", "b"], [a, a])).toBeNull();
    expect(create(["a", "a"], [a])).toBeNull();
    expect(create(["a"], [a, b])).toBeNull();
    expect(create([""], [{ ...a, siteId: "" }])).toBeNull();
    expect(create(["a"], [{ ...a, denominator: 0 }])).toBeNull();
    expect(
      RawVisitSiteMetricPartitions.fromCompleteCurrentRaw(
        "bounceRate",
        "query",
        { ...report, toMs: report.fromMs },
        ["a"],
        [a],
      ),
    ).toBeNull();
    const tooBig = create(
      ["a", "b"],
      [{ ...a, denominator: Number.MAX_SAFE_INTEGER }, b],
    )!;
    expect(executeInternalScopedMetricDag(tooBig, [node])).toMatchObject({
      ok: false,
      issue: {
        code: "precision",
        path: ["transforms", 0, "params", "fieldId"],
      },
    });
  });

  it("does not accept another window, disclosed rates, or cloned partial/rollup metadata as state", () => {
    const first = create(["a", "b"], [a, b])!;
    const another = RawVisitSiteMetricPartitions.fromCompleteCurrentRaw(
      "bounceRate",
      "query",
      { ...report, fromMs: 9, toMs: 11 },
      ["a", "b"],
      [b, a],
    )!;
    expect(first.reaggregate(another.table, "bounceRate", () => {})).toEqual({
      kind: "unsupported",
    });
    for (const metadata of [
      first.table.metadata,
      { ...first.table.metadata, completeness: "partial" },
      { ...first.table.metadata, precision: "approximate" },
      { ...first.table.metadata, provenance: "rollup" },
      { ...first.table.metadata, completeness: "unknown" },
    ] as const) {
      expect(
        first.reaggregate({ ...first.table, metadata }, "bounceRate", () => {}),
      ).toEqual({
        kind: "unsupported",
      });
    }
    expect(
      executeInternalScopedMetricDag(first, [
        {
          ...node,
          inputs: ["query", "other"],
        },
      ]),
    ).toMatchObject({ ok: false, issue: { code: "invalid_transform" } });
    expect(
      executeInternalScopedMetricDag(first, [
        {
          ...node,
          params: { ...node.params, fieldId: "site" },
        },
      ]),
    ).toMatchObject({ ok: false, issue: { code: "unsupported_shape" } });
    expect(
      executeInternalScopedMetricDag(first, [
        node,
        {
          ...node,
          id: "again",
          inputs: ["merged"],
          params: { ...node.params, fieldId: "ratio" },
        },
      ]),
    ).toMatchObject({
      ok: false,
      issue: {
        code: "unsupported_shape",
        path: ["transforms", 1, "params", "fieldId"],
      },
    });
  });
});

describe("internal sealed Session observed fixed bands", () => {
  const report = { fromMs: 1, toMs: 10, timeZone: "UTC" };
  const counts = { one: 1, two: 0, threeToFive: 0, sixPlus: 0 };
  const a = { siteIds: ["a"], scannedPages: 1, counts };
  const b = {
    siteIds: ["b"],
    scannedPages: 5,
    counts: { ...counts, one: 0, threeToFive: 1 },
  };
  const source = () =>
    RawObservedHistogramPartitions.fromSealedReport(
      "session",
      "bands",
      report,
      ["a", "b"],
      [b, a],
    )!;
  const node = {
    id: "merged",
    kind: "reaggregate" as const,
    inputs: ["bands"],
    params: { fieldId: "observedSessions", as: "count" },
  };

  it("requires unique, complete partitions and refuses contradictory atom evidence", () => {
    const make = RawObservedHistogramPartitions.fromSealedReport;
    expect(make("session", "bands", report, ["a", "b"], [a])).toBeNull();
    expect(make("session", "bands", report, ["a", "b"], [a, a])).toBeNull();
    expect(make("session", "bands", report, ["a"], [a, b])).toBeNull();
    expect(make("session", "bands", report, ["a", "a"], [a])).toBeNull();
    expect(
      make("session", "bands", report, ["a"], [{ ...a, scannedPages: 0 }]),
    ).toBeNull();
    expect(
      make(
        "session",
        "bands",
        report,
        ["a"],
        [{ ...a, counts: { ...a.counts, one: 0.5 } }],
      ),
    ).toBeNull();
    const foreignBand = { ...a.counts, threePlus: 1 };
    expect(
      make("session", "bands", report, ["a"], [{ ...a, counts: foreignBand }]),
    ).toBeNull();
    const proof = source();
    const same = make("session", "bands", report, ["a", "b"], [a, b])!;
    const left = executeInternalScopedMetricDag(proof, [node]);
    const right = executeInternalScopedMetricDag(same, [node]);
    expect(read(left, "merged")).toEqual(read(right, "merged"));
  });

  it("refuses a finalized or copied table, other time windows, and colliding output fields", () => {
    const proof = source();
    const another = RawObservedHistogramPartitions.fromSealedReport(
      "session",
      "bands",
      { ...report, fromMs: 5 },
      ["a", "b"],
      [a, b],
    )!;
    expect(
      proof.reaggregate(another.table, "observedSessions", () => {}),
    ).toEqual({ kind: "unsupported" });
    expect(
      proof.reaggregate(
        {
          ...proof.table,
          metadata: { ...proof.table.metadata, completeness: "partial" },
        },
        "observedSessions",
        () => {},
      ),
    ).toEqual({ kind: "unsupported" });
    expect(
      executeInternalScopedMetricDag(proof, [
        node,
        {
          ...node,
          id: "second",
          inputs: ["merged"],
          params: { ...node.params, fieldId: "count" },
        },
      ]),
    ).toMatchObject({ ok: false, issue: { code: "unsupported_shape" } });
    expect(
      executeInternalScopedMetricDag(proof, [
        { ...node, params: { ...node.params, as: "band" } },
      ]),
    ).toMatchObject({ ok: false, issue: { code: "duplicate_field" } });
  });
});

it("does not combine replayed Visitor shards or reinterpret Visitor bands as Session bands", () => {
  const window = { fromMs: 1, toMs: 2, timeZone: "UTC" };
  const v = {
    siteIds: ["site"],
    scannedPages: 1,
    counts: { zero: 1, one: 0, two: 0, threePlus: 0 },
  };
  const s = {
    siteIds: ["site"],
    scannedPages: 1,
    counts: { one: 1, two: 0, threeToFive: 0, sixPlus: 0 },
  };
  const make = RawObservedHistogramPartitions.fromSealedReport;
  expect(make("visitor", "bands", window, ["site"], [v, v])).toBeNull();
  expect(make("visitor", "bands", window, ["site", "other"], [v])).toBeNull();
  expect(make("session", "bands", window, ["site"], [v])).toBeNull();
  expect(make("visitor", "bands", window, ["site"], [s])).toBeNull();
  const visitor = make("visitor", "bands", window, ["site"], [v])!;
  const session = make("session", "bands", window, ["site"], [s])!;
  expect(
    visitor.reaggregate(session.table, "observedVisitors", () => {}),
  ).toEqual({
    kind: "unsupported",
  });
  expect(
    session.reaggregate(visitor.table, "observedSessions", () => {}),
  ).toEqual({
    kind: "unsupported",
  });
});

it("keeps raw View counts bounded and tied to an exactly admitted domain", () => {
  const window = { fromMs: 1, toMs: 10, timeZone: "UTC" };
  const make = RawVisitSiteMetricPartitions.fromCompleteCurrentRaw;
  const view = { siteId: "a", count: 2 };
  const max = { siteId: "b", count: Number.MAX_SAFE_INTEGER };
  const execute = (input: RawVisitSiteMetricPartitions) =>
    executeInternalScopedMetricDag(input, [
      {
        id: "result",
        kind: "reaggregate",
        inputs: ["raw"],
        params: { fieldId: "views", as: "count" },
      },
    ]);
  expect(make("views", "raw", window, ["a", "b"], [view, view])).toBeNull();
  expect(
    make(
      "views",
      "raw",
      window,
      ["a"],
      [{ siteId: "a", numerator: 1, denominator: 1 }],
    ),
  ).toBeNull();
  expect(make("bounceRate", "raw", window, ["a"], [view])).toBeNull();
  expect(
    execute(make("views", "raw", window, ["a", "b"], [view, max])!),
  ).toMatchObject({
    ok: false,
    issue: { code: "precision" },
  });
  for (const [ids, expected] of [
    [[], null],
    [["a"], 0],
  ] as const) {
    const proof = make("views", "raw", window, ids, [])!;
    expect(read(execute(proof), "result").rows[0]?.values.count).toEqual(
      expected === null ? nul : v(expected),
    );
  }
  const proof = make("views", "raw", window, ["a"], [view])!;
  expect(
    proof.reaggregate(
      {
        ...proof.table,
        metadata: { ...proof.table.metadata, completeness: "unknown" },
      },
      "views",
      () => {},
    ),
  ).toEqual({ kind: "unsupported" });
});

it("keeps a sealed duration statistic family separate from means, duplicated scope, and partial datasets", () => {
  const make = RawVisitSiteMetricPartitions.fromCompleteCurrentRaw;
  const window = { fromMs: 1, toMs: 10, timeZone: "UTC" };
  const a = {
    siteId: "a",
    durations: { validCount: 1, sumMs: 5, minMs: 5, maxMs: 5 },
  };
  expect(
    make("durationSampleStatistics", "raw", window, ["a"], [a, a]),
  ).toBeNull();
  expect(make("durationSampleMeanMs", "raw", window, ["a"], [a])).toBeNull();
  expect(
    make(
      "durationSampleStatistics",
      "raw",
      window,
      ["a"],
      [{ siteId: "a", numerator: 5, denominator: 1 }],
    ),
  ).toBeNull();
  const family = make("durationSampleStatistics", "raw", window, ["a"], [a])!;
  expect(
    family.reaggregate(
      {
        ...family.table,
        metadata: { ...family.table.metadata, completeness: "partial" },
      },
      "durationSampleMinMs",
      () => {},
    ),
  ).toEqual({ kind: "unsupported" });
  expect(
    family.reaggregate(family.table, "durationSampleMeanMs", () => {}),
  ).toEqual({ kind: "unsupported" });
});

it("refuses a replayed or incomplete Session moment scope and drops proof on derived tables", () => {
  const window = { fromMs: 1, toMs: 10, timeZone: "UTC" };
  const a = {
    siteIds: ["a"],
    scannedPages: 1,
    moments: { sessions: 1, pages: 1, squaredPages: 1 },
  };
  const make = RawObservedSessionPageMomentPartitions.fromSealedReport;
  expect(make("raw", window, ["a", "b"], [a])).toBeNull();
  expect(make("raw", window, ["a"], [a, a])).toBeNull();
  expect(make("raw", window, ["a"], [{ ...a, scannedPages: 0 }])).toBeNull();
  expect(
    make("raw", window, ["a"], [{ ...a, scannedPages: 20001 }]),
  ).toBeNull();
  const source = make("raw", window, ["a"], [a])!;
  const other = make("raw", { ...window, toMs: 11 }, ["a"], [a])!;
  expect(
    source.reaggregate(other.table, "sessionPageSampleVariance", () => {}),
  ).toEqual({ kind: "unsupported" });
  expect(
    source.reaggregate(
      {
        ...source.table,
        metadata: { ...source.table.metadata, completeness: "partial" },
      },
      "sessionPagePopulationVariance",
      () => {},
    ),
  ).toEqual({ kind: "unsupported" });
});

describe("private descriptive Visit/views metadata bridge", () => {
  const report = { fromMs: 100, toMs: 400, timeZone: "America/New_York" };
  const make = RawVisitSiteMetricPartitions.fromCompleteCurrentRaw;
  const makeCount = () =>
    make(
      "views",
      "raw",
      report,
      ["opaque-site-key"],
      [{ siteId: "opaque-site-key", count: 2 }],
    )!;
  const apply = (proof: RawVisitSiteMetricPartitions) =>
    executeInternalScopedMetricDag(proof, [
      {
        id: "final",
        kind: "reaggregate",
        inputs: ["raw"],
        params: { fieldId: "views", as: "n" },
      },
    ]);

  it("checks the reported/evidence coordinates, scope and codec without allowing hidden identities or state", () => {
    const source = makeCount();
    const descriptor = source.table.metadata.analysis!;
    expect(descriptor).toEqual({
      version: 1,
      metric: "visit.views",
      unit: "count",
      representation: "integer",
      coverage: "complete",
      precision: "exact",
      population: "observed",
      side: "current",
      report,
      evidence: { kind: "report-only", window: report },
      subject: { kind: "authorized-site-domain", siteCount: 1 },
      keys: { field: "site", unique: true },
      grain: "site",
      lineage: "private-raw-query",
      reaggregation: "unavailable",
    });
    expect(Object.isFrozen(descriptor)).toBe(true);
    expect(Object.isFrozen(descriptor.evidence.window)).toBe(true);
    const decoded: unknown = JSON.parse(JSON.stringify(descriptor));
    expect(JSON.stringify(decoded)).not.toContain("opaque-site-key");
    expect(privateVisitViewsAnalysisSchema.parse(decoded)).toEqual(descriptor);
    for (const invalid of [
      {
        ...descriptor,
        subject: { ...descriptor.subject, siteIds: ["opaque-site-key"] },
      },
      { ...descriptor, rawState: { views: 2 } },
      { ...descriptor, reaggregation: "allowed" },
      { ...descriptor, side: "reference" },
      { ...descriptor, metric: "visit.visitors" },
      { ...descriptor, unit: "ms" },
      { ...descriptor, report: { ...report, timeZone: "Not/A_Time_Zone" } },
      {
        ...descriptor,
        evidence: { ...descriptor.evidence, window: { ...report, fromMs: 90 } },
      },
      { ...descriptor, subject: { ...descriptor.subject, siteCount: 1_001 } },
      { ...descriptor, keys: { field: "site", unique: false } },
      { ...descriptor, population: "empty-scope" },
      { ...descriptor, coverage: "partial" },
    ])
      expect(privateVisitViewsAnalysisSchema.safeParse(invalid).success).toBe(
        false,
      );
    expect(
      source.reaggregate(
        {
          ...source.table,
          metadata: {
            ...source.table.metadata,
            analysis: privateVisitViewsAnalysisSchema.parse(decoded),
          },
        },
        "views",
        () => {},
      ),
    ).toEqual({ kind: "unsupported" });
  });

  it("only describes trusted scalar finalization and leaves unchanged zero, empty and historical dataset semantics", () => {
    for (const [ids, population, expected] of [
      [[], "empty-scope", nul],
      [["fresh"], "no-observations", v(0)],
    ] as const) {
      const source = make("views", "raw", report, ids, [])!;
      const result = read(apply(source), "final");
      expect(result.rows[0]?.values.n).toEqual(expected);
      expect(result.metadata.analysis).toMatchObject({
        grain: "scalar",
        keys: null,
        lineage: "private-state-finalization",
        population,
        reaggregation: "unavailable",
      });
    }
    const active = makeCount();
    expect(read(apply(active), "final").metadata.analysis).toMatchObject({
      grain: "scalar",
      report,
      side: "current",
      population: "observed",
    });
    const old = table("old", [measure("x")], [row([], { x: v(10) })]);
    expect(old.metadata).not.toHaveProperty("analysis");
    expect(
      deriveCanvasTable("copied", old, old.columns, old.rows).metadata,
    ).not.toHaveProperty("analysis");
    const bounce = make(
      "bounceRate",
      "raw",
      report,
      ["a"],
      [{ siteId: "a", numerator: 1, denominator: 2 }],
    )!;
    expect(bounce.table.metadata).not.toHaveProperty("analysis");
  });

  it("does not carry raw descriptive validity through generic, partial, or mixed derivations", () => {
    const live = makeCount().table;
    const result = executeCanvasTransforms(
      [live],
      [
        {
          id: "selected",
          kind: "project",
          inputs: ["raw"],
          params: { fields: [{ fieldId: "views" }] },
        },
      ],
    );
    expect(read(result, "selected").metadata).not.toHaveProperty("analysis");
    const partial: DatasetTable = {
      ...live,
      metadata: { ...live.metadata, completeness: "partial" },
    };
    const unknown: DatasetTable = {
      ...live,
      metadata: { ...live.metadata, completeness: "unknown" },
    };
    const shifted: DatasetTable = {
      ...live,
      metadata: {
        ...live.metadata,
        window: { ...report, toMs: 500 },
      },
    };
    const options = {
      metadataGrain: "scalar",
      finalizePrivateVisitViewsAnalysis: true,
    } as const;
    for (const input of [partial, unknown, shifted])
      expect(
        deriveCanvasTable("forged", input, input.columns, input.rows, options)
          .metadata,
      ).not.toHaveProperty("analysis");
    expect(
      deriveCanvasTable("mixed", live, live.columns, live.rows, {
        ...options,
        additionalInputs: [unknown],
      }).metadata,
    ).not.toHaveProperty("analysis");
  });
});
