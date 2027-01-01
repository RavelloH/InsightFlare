import { describe, expect, it } from "vitest";

import {
  exploreColumnLabels,
  nameCanvasSites,
  relabelCanvasDatasets,
} from "@/components/dashboard/custom-dashboards/canvas-column-labels";
import { uniqueSiteNames } from "@/components/dashboard/custom-dashboards/source-catalog";
import { type DatasetTable, datasetValue } from "@/lib/analytics/dataset";
import { dashboardCardV2Schema } from "@/lib/custom-dashboards/contract/config-v2";
import { canvasRawNumericLabel } from "@/lib/custom-dashboards/query/canvas-view-model";

const column = (id: string, label = id) => ({
  id,
  label,
  type: "integer" as const,
  role: "measure" as const,
  unit: null,
  nullable: false,
  aggregation: null,
  additivity: "additive" as const,
  semanticType: null,
});
const dataset = (id: string, ...ids: string[]): DatasetTable => ({
  id,
  kind: "table",
  metadata: {
    factSource: "event",
    provenance: "raw",
    precision: "exact",
    completeness: "complete",
  },
  columns: ids.map((item) => column(item)),
  rows: [],
});

const card = dashboardCardV2Schema.parse({
  id: "c",
  title: "",
  queries: [
    {
      id: "q",
      kind: "explore",
      source: { type: "site", siteId: "s" },
      context: { filterMode: "inherit" },
      definition: {
        source: "event",
        grain: "event",
        eventTargets: ["custom:purchase"],
        measures: [
          { id: "m1", operation: "count", entity: "visitor" },
          {
            id: "m2",
            operation: "sum",
            field: { kind: "property", path: "/amount", valueType: "number" },
          },
        ],
        statistics: [
          {
            id: "p",
            operation: "percentile",
            percentile: 0.95,
            field: { kind: "property", path: "/amount", valueType: "number" },
          },
        ],
        dimensions: [
          { id: "d1", field: { kind: "event", field: "occurredAt" } },
          { id: "d2", field: { kind: "visit", field: "country" } },
          {
            id: "d3",
            field: { kind: "property", path: "/plan", valueType: "string" },
          },
        ],
        interval: "day",
      },
    },
    {
      id: "fixed",
      kind: "fixed",
      source: { type: "site", siteId: "s" },
      context: { filterMode: "inherit" },
      shape: "scalar",
      definitionId: "traffic.views",
    },
  ],
  transforms: [],
  visualization: {
    mode: "preset",
    presetId: "line",
    presetVersion: 1,
    bindings: {},
  },
});
const query = card.queries[0]!;

describe("column labels", () => {
  it("names an event query's columns in words, whatever their ids", () => {
    if (query.kind !== "explore") throw new Error("explore expected");
    expect(exploreColumnLabels(query, "en")).toEqual({
      m1: "Visitors",
      m2: "Sum · /amount",
      p: "P95 · /amount",
      d1: "Time",
      d2: "Country",
      d3: "/plan",
    });
    expect(exploreColumnLabels(query, "zh").d2).toBe("国家");
  });

  it("relabels only columns still named by their id, and keeps explicit names", () => {
    const first = dataset("q", "m1", "d1");
    const data = [
      { ...first, columns: [first.columns[0]!, column("d1", "Day")] },
      dataset("fixed", "value"),
    ];
    const next = relabelCanvasDatasets(card, data, "en");
    expect(next[0]?.columns.map(({ label }) => label)).toEqual([
      "Visitors",
      "Day",
    ]);
    // A fixed read's value is named by the figure it reads.
    expect(next[1]?.columns.map(({ label }) => label)).toEqual(["Views"]);
    // Data no query of the card produced is left as it came.
    const stray = dataset("other", "value");
    expect(relabelCanvasDatasets(card, [stray], "en")[0]).toBe(stray);
  });

  it("applies the names the card sets on a field over everything else", () => {
    const named = dashboardCardV2Schema.parse({
      ...card,
      visualization: {
        ...card.visualization,
        overrides: [
          {
            ref: { datasetId: "q", fieldId: "m1" },
            style: { label: "Buyers" },
          },
          {
            ref: { datasetId: "q", fieldId: "d1" },
            style: { label: "Day of purchase" },
          },
        ],
      },
    });
    const next = relabelCanvasDatasets(named, [dataset("q", "m1", "d1")], "en");
    expect(next[0]?.columns.map(({ label }) => label)).toEqual([
      "Buyers",
      "Day of purchase",
    ]);
  });

  it("returns the same datasets when nothing needs a name", () => {
    const data = [dataset("other", "x")];
    expect(relabelCanvasDatasets(card, data, "en")).toBe(data);
    const bare = dashboardCardV2Schema.parse({ ...card, queries: [] });
    expect(relabelCanvasDatasets(bare, data, "en")).toBe(data);
  });
});

describe("site names in ordinary cards", () => {
  const sites = [
    { id: "a", name: "Shop", domain: "a.test", teamId: "t" },
    { id: "b", name: "Shop", domain: "b.test", teamId: "t" },
    { id: "c", name: "Blog", domain: "c.test", teamId: "t" },
    { id: "d", name: "Twin", domain: "twin.test", teamId: "t" },
    { id: "e", name: "Twin", domain: "twin.test", teamId: "t" },
  ];

  it("keeps two sites of one name apart by domain, then by ID", () => {
    expect([...uniqueSiteNames(sites)]).toEqual([
      ["a", "Shop · a.test"],
      ["b", "Shop · b.test"],
      ["c", "Blog"],
      ["d", "Twin · twin.test · d"],
      ["e", "Twin · twin.test · e"],
    ]);
  });

  it("names site values and pivoted site columns, not keys or other text", () => {
    const names = uniqueSiteNames(sites);
    const base = dataset("q", "s", "path", "n");
    const table: DatasetTable = {
      ...base,
      columns: base.columns.map((item) =>
        item.id === "s"
          ? { ...item, dimensionIdentity: JSON.stringify(["visit", "site"]) }
          : item,
      ),
      rows: ["a", "gone"].map((id) => ({
        key: [datasetValue(id)],
        values: {
          s: datasetValue(id),
          path: datasetValue("a"),
          n: datasetValue(1),
        },
      })),
    };
    const pivoted: DatasetTable = {
      ...dataset("p"),
      columns: [column("p1", "b"), column("p2", "Views")],
    };
    const plain = dataset("other", "n");
    const [named, wide, untouched] = nameCanvasSites(
      [table, pivoted, plain],
      names,
    ) as DatasetTable[];
    expect(named!.rows.map(({ key, values }) => [key, values])).toEqual([
      [
        [datasetValue("a")],
        {
          s: datasetValue("Shop · a.test"),
          path: datasetValue("a"),
          n: datasetValue(1),
        },
      ],
      // A site no longer in the catalog keeps its ID rather than vanishing.
      [
        [datasetValue("gone")],
        {
          s: datasetValue("gone"),
          path: datasetValue("a"),
          n: datasetValue(1),
        },
      ],
    ]);
    expect(wide!.columns.map(({ id, label }) => [id, label])).toEqual([
      ["p1", "Shop · b.test"],
      ["p2", "Views"],
    ]);
    expect(untouched).toBe(plain);
    // Whole Sessions and Visitors belong to a site as visits do.
    for (const kind of ["session", "visitor"]) {
      const [entity] = nameCanvasSites(
        [
          {
            ...table,
            columns: table.columns.map((item) =>
              item.id === "s"
                ? { ...item, dimensionIdentity: JSON.stringify([kind, "site"]) }
                : item,
            ),
          },
        ],
        names,
      ) as DatasetTable[];
      expect(entity!.rows[0]!.values.s).toEqual(datasetValue("Shop · a.test"));
    }
    const all = [table];
    expect(nameCanvasSites(all, new Map())).toBe(all);
    const same = [plain];
    expect(nameCanvasSites(same, names)).toBe(same);
  });
});

describe("Session and Visitor column names", () => {
  it("names whole-row time apart from one page's time", () => {
    const labels = (source: "session" | "visitor") => {
      const query = dashboardCardV2Schema.parse({
        ...card,
        queries: [
          {
            ...card.queries[0]!,
            definition: {
              source,
              grain: source,
              dimensions: [
                {
                  id: "d",
                  field: {
                    kind: source,
                    field: source === "session" ? "entryPage" : "firstSeenAt",
                  },
                },
              ],
              ...(source === "visitor" ? { interval: "day" } : {}),
              measures: [
                {
                  id: "m",
                  operation: "avg",
                  field: { kind: source, field: "durationMs" },
                },
              ],
              statistics: [
                {
                  id: "s",
                  operation: "median",
                  field: { kind: source, field: "views" },
                },
              ],
            },
          },
        ],
        transforms: [],
        visualization: {
          mode: "preset",
          presetId: "metric",
          presetVersion: 1,
          bindings: { value: [{ datasetId: "q", fieldId: "m" }] },
        },
      }).queries[0]!;
      if (query.kind !== "explore") throw new Error("not an explore query");
      return exploreColumnLabels(query, "en");
    };
    expect(labels("session")).toEqual({
      d: "Entry page",
      m: "Average · Time in session",
      s: "Median · Views",
    });
    expect(labels("visitor")).toEqual({
      d: "First seen in range",
      m: "Average · Time on site",
      s: "Median · Views",
    });
  });
});

describe("names kept through a card's steps", () => {
  const visits = (id: string) => ({
    id,
    kind: "explore",
    source: { type: "site", siteId: "s" },
    context: { filterMode: "inherit" },
    definition: {
      source: "visit",
      grain: "visit",
      dimensions: [
        { id: "source", field: { kind: "visit", field: "referrerHost" } },
      ],
      measures: [{ id: "sessions", operation: "metric", metric: "sessions" }],
    },
  });
  const report = {
    id: "r",
    kind: "fixed",
    source: { type: "site", siteId: "s" },
    context: { filterMode: "inherit" },
    shape: "time-series",
    definitionId: "traffic.views",
  };
  const sorted = (id: string, input: string, fieldId: string) => ({
    id,
    kind: "sort",
    inputs: [input],
    params: { order: [{ fieldId, direction: "desc", absent: "last" }] },
  });
  const steps = dashboardCardV2Schema.parse({
    ...card,
    queries: [visits("q1"), visits("q2"), report],
    transforms: [
      sorted("s1", "q1", "sessions"),
      {
        id: "j",
        kind: "align",
        inputs: ["s1", "q2"],
        params: {
          mode: "inner",
          keys: [{ left: "source", right: "source" }],
          matchAbsent: "never",
          broadcast: "none",
          rightFields: [{ fieldId: "sessions", as: "q2_sessions" }],
        },
      },
      sorted("s2", "r", "value"),
    ],
  });
  // As the server stores them: a field's label is its id in its query.
  const data = [
    dataset("s1", "source", "sessions"),
    {
      ...dataset("j"),
      columns: [column("sessions"), column("q2_sessions", "sessions")],
    },
    dataset("s2", "time", "value"),
  ];

  it.each([
    ["en", "Sessions", "Referrer host", "Time", "Views"],
    ["zh", "会话数", "来源主机", "时间", "浏览量"],
  ] as const)("%s", (locale, sessions, source, time, views) => {
    expect(
      relabelCanvasDatasets(steps, data, locale).map(({ columns }) =>
        columns.map(({ label }) => label),
      ),
    ).toEqual([
      [source, sessions],
      [sessions, sessions],
      [time, views],
    ]);
  });

  it("keeps the names of figures that are not the field itself", () => {
    const measure = (as: string, operator: string, more = {}) => ({
      fieldId: "sessions",
      as,
      operator,
      ...more,
    });
    const grouped = (...measures: object[]) =>
      relabelCanvasDatasets(
        dashboardCardV2Schema.parse({
          ...card,
          queries: [visits("q1")],
          transforms: [
            {
              id: "g",
              kind: "group",
              inputs: ["q1"],
              params: { keys: ["source"], measures },
            },
          ],
        }),
        [dataset("g", "source", "total")],
        "en",
      )[0]!.columns.map(({ label }) => label);
    expect(grouped(measure("total", "sum"))).toEqual([
      "Referrer host",
      "Sessions",
    ]);
    for (const own of [
      measure("total", "sum", {
        where: {
          mode: "all",
          predicates: [{ fieldId: "sessions", operator: "gt", value: 1 }],
        },
      }),
      measure("total", "ratioOfSums", { denominatorFieldId: "sessions" }),
    ])
      expect(grouped(own)).toEqual(["Referrer host", "total"]);
  });

  it.each([
    [
      "project",
      { fields: [{ fieldId: "source" }, { fieldId: "sessions", as: "other" }] },
      "Sessions",
    ],
    [
      "unpivot",
      {
        keyFields: ["source"],
        fields: ["sessions"],
        nameField: "name",
        valueField: "other",
      },
      "Sessions",
    ],
    [
      "pivot",
      { rowFields: ["source"], columnField: "day", measures: ["sessions"] },
      "sessions",
    ],
  ])("forgets the fields that %s leaves out", (kind, params, other) => {
    const align = {
      id: "j",
      kind: "align",
      inputs: ["r", "p"],
      params: {
        mode: "inner",
        keys: [{ left: "source", right: "source" }],
        matchAbsent: "never",
        broadcast: "none",
      },
    };
    const joined = dashboardCardV2Schema.parse({
      ...card,
      queries: [
        visits("q1"),
        {
          ...visits("r"),
          definition: {
            ...visits("r").definition,
            measures: [
              { id: "sessions", operation: "metric", metric: "visitors" },
            ],
          },
        },
      ],
      transforms: [
        {
          id: "p",
          kind,
          inputs: ["q1"],
          params,
        },
        align,
      ],
    });
    expect(
      relabelCanvasDatasets(
        joined,
        [
          {
            ...dataset("j"),
            columns: [column("sessions"), column("other", "sessions")],
          },
        ],
        "en",
      )[0]!.columns.map(({ label }) => label),
    ).toEqual(["Visitors", other]);
  });

  it("leaves a name written for a field as it is", () => {
    const named = dashboardCardV2Schema.parse({
      ...steps,
      visualization: {
        ...card.visualization,
        overrides: [
          {
            ref: { datasetId: "s1", fieldId: "sessions" },
            style: { label: "sessions" },
          },
        ],
      },
    });
    expect(relabelCanvasDatasets(named, data, "zh")[0]!.columns[1]!.label).toBe(
      "sessions",
    );
  });

  it.each(["en", "zh"] as const)(
    "writes a count without its unit word (%s)",
    (locale) => {
      const [read] = relabelCanvasDatasets(steps, data, locale);
      const field = {
        ref: { datasetId: "s1", fieldId: "sessions" },
        column: { ...read!.columns[1]!, unit: "count" },
        dataset: read!,
      };
      expect(canvasRawNumericLabel(datasetValue(1345), field)).toBe("1345");
      expect(
        canvasRawNumericLabel(datasetValue(1345), {
          ...field,
          column: { ...field.column, unit: "ms" },
        }),
      ).toBe("1345 ms");
    },
  );
});

it("names the columns of data that no query reads", () => {
  const read = (locale: "en" | "zh") =>
    relabelCanvasDatasets(
      { ...card, queries: [], transforms: [] },
      [
        {
          ...dataset("q1", "sessions", "own"),
          columns: [
            {
              ...column("channel"),
              role: "dimension",
              dimensionIdentity: "source.channel",
            },
            column("sessions"),
            column("own"),
          ],
        },
      ],
      locale,
    )[0]!.columns.map(({ label }) => label);
  expect(read("en")).toEqual(["Channel", "Sessions", "own"]);
  expect(read("zh")).toEqual(["来源渠道", "会话数", "own"]);
});
