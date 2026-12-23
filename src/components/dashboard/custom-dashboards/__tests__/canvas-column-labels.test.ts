import { describe, expect, it } from "vitest";

import {
  exploreColumnLabels,
  nameCanvasSites,
  presentPrivateSiteRanking,
  relabelCanvasDatasets,
} from "@/components/dashboard/custom-dashboards/canvas-column-labels";
import { canvasShownValue } from "@/components/dashboard/custom-dashboards/canvas-view-model";
import { uniqueSiteNames } from "@/components/dashboard/custom-dashboards/source-catalog";
import { type DatasetTable, datasetValue } from "@/lib/analytics/dataset";
import {
  dashboardCardV2Schema,
  dashboardConfigV2Schema,
  privateCanvasConversionCard,
  withPrivateCanvasPreviewSource,
} from "@/lib/custom-dashboards/contract/config-v2";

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

describe("private site rankings", () => {
  it("looks up names only for display without changing keys, metrics or provider order", () => {
    const base = {
      id: "ranking",
      queries: [
        {
          kind: "explore",
          id: "q",
          source: { type: "site", siteId: "site-a" },
          context: { filterMode: "inherit", comparison: "never" },
          definition: {
            source: "visit",
            dimensions: [{ id: "s", field: { kind: "visit", field: "site" } }],
            measures: [{ id: "n", operation: "metric", metric: "views" }],
            sort: { id: "n", direction: "desc" },
          },
        },
      ],
      transforms: [],
      visualization: {
        mode: "preset",
        presetVersion: 1,
        presetId: "table",
        bindings: {
          dimensions: [{ datasetId: "q", fieldId: "s" }],
          measures: [{ datasetId: "q", fieldId: "n" }],
        },
      },
    };
    const config = (card: unknown) =>
      dashboardConfigV2Schema.parse({
        version: 2,
        defaults: {},
        layout: { baseColumns: 6, items: [{ cardId: "ranking", size: "fat" }] },
        cards: [card],
      });
    const [query] = base.queries;
    const comparison = config({
      ...base,
      queries: [
        { ...query, context: { ...query!.context, comparison: "off" } },
      ],
    });
    expect(privateCanvasConversionCard(comparison)).toBeNull();
    const otherSort = config({
      ...base,
      queries: [
        {
          ...query,
          definition: {
            ...query!.definition,
            sort: { id: "n", direction: "asc" },
          },
        },
      ],
    });
    expect(privateCanvasConversionCard(otherSort)).toBeNull();
    const portable = privateCanvasConversionCard(config(base));
    expect(portable?.source).toEqual({ type: "site", siteId: "site-a" });
    const card = withPrivateCanvasPreviewSource(portable!.card, {
      type: "team",
      teamId: "team",
    });
    expect(card).not.toBeNull();
    const original: DatasetTable = {
      ...dataset("q", "n"),
      columns: [
        {
          ...column("s"),
          role: "dimension",
          type: "string",
          dimensionIdentity: '["visit","site"]',
        },
        column("n"),
      ],
      rows: [
        ["site-b", 3],
        ["site-a", 2],
        ["site-other", 1],
      ].map(([id, n]) => ({
        key: [datasetValue(id)],
        values: { s: datasetValue(id), n: datasetValue(n) },
      })),
    };
    const [presented] = presentPrivateSiteRanking(
      card!,
      [original],
      (id) => (id === "site-a" || id === "site-b" ? "Shared name" : undefined),
      "Unavailable",
    );
    expect(presented!.columns).toHaveLength(3);
    expect(presented!.rows.map((row) => row.key)).toEqual(
      original.rows.map((row) => row.key),
    );
    expect(presented!.rows.map((row) => [row.values.s, row.values.n])).toEqual(
      original.rows.map((row) => [row.values.s, row.values.n]),
    );
    expect(presented!.metadata).toBe(original.metadata);
    expect(
      presented!.rows.map((row) =>
        canvasShownValue(
          {
            ref: { datasetId: "q", fieldId: "s" },
            column: presented!.columns[0]!,
            dataset: presented!,
          },
          row,
        ),
      ),
    ).toEqual([
      datasetValue("Shared name"),
      datasetValue("Shared name"),
      datasetValue("Unavailable"),
    ]);
    expect(original.columns).toHaveLength(2);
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
