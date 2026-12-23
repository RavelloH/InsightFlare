import { describe, expect, it } from "vitest";

import {
  DASHBOARD_LIMITS,
  type DashboardConfig,
  dashboardConfigSchema,
} from "@/lib/custom-dashboards/contract/config";
import {
  type DashboardCardV2,
  dashboardConfigV2Schema,
  dashboardV2UnknownQueries,
  dropRetiredCanvasFields,
  migrateDashboardConfigV1,
  normalizeDashboardConfig,
  serializeDashboardConfigV2,
} from "@/lib/custom-dashboards/contract/config-v2";
import { VISUALIZATIONS } from "@/lib/custom-dashboards/contract/visualizations";
import { demoShowcaseDashboards } from "@/lib/custom-dashboards/demo/showcase";
import { instantiateTemplate } from "@/lib/custom-dashboards/templates";

// The presets no longer use metric-list or radar, so those two old shapes
// come from a test-only template built the way the presets were.
const legacyOnly = instantiateTemplate(
  {
    id: "legacy-only",
    version: 1,
    sourceSlots: ["primary"],
    cards: [
      {
        visualization: "metric-list",
        size: "fat",
        slots: {
          duration: {
            definitionId: "traffic.avg-duration",
            shape: "scalar",
            sources: ["primary"],
          },
          depth: {
            definitionId: "traffic.views-per-session",
            shape: "scalar",
            sources: ["primary"],
          },
        },
      },
      {
        visualization: "radar",
        size: "bigCube",
        slots: {
          axes: {
            definitionId: "traffic.visitors",
            shape: "category-series",
            semanticParams: { dimension: "client.browser" },
            sources: ["primary"],
          },
        },
      },
    ],
  },
  { primary: { type: "site", siteId: "demo-site-001" } },
);
const fixtures = [
  ...demoShowcaseDashboards(),
  ...(legacyOnly ? [{ name: "Legacy-only shapes", config: legacyOnly }] : []),
];
const pairs = Object.values(VISUALIZATIONS).flatMap((type) =>
  type.sizes.map((size) => ({ type: type.type, size })),
);

function getFixture(type: (typeof pairs)[number]["type"]) {
  const found = fixtures
    .flatMap(({ config }) => config.cards)
    .find((card) => card.visualization.type === type);
  if (!found) throw Error("Missing V1 showcase fixture " + type);
  return structuredClone(found);
}

function single(
  type: (typeof pairs)[number]["type"],
  size: (typeof pairs)[number]["size"],
): DashboardConfig {
  const card = getFixture(type);
  return dashboardConfigSchema.parse({
    defaults: {
      range: { preset: "yesterday" },
      comparison: { mode: "previous" },
    },
    cards: [card],
    layout: {
      baseColumns: 6,
      items: [{ cardId: card.id, size }],
      overrides: {
        "2": { sizes: { [card.id]: size }, order: [card.id] },
        "4": { sizes: { [card.id]: size }, order: [card.id] },
      },
    },
  });
}

describe("V1 dashboard conversion", () => {
  it("contains the frozen 38 old visualization and size pairs", () => {
    expect(pairs).toHaveLength(38);
  });

  it.each(pairs)(
    "converts $type at $size into an ordinary V2 card, keeping the layout",
    ({ type, size }) => {
      const initial = single(type, size);
      const v2 = migrateDashboardConfigV1(initial);
      expect(v2.version).toBe(2);
      expect(v2.layout).toEqual(initial.layout);
      expect(v2.cards[0]).not.toHaveProperty("legacy");
      expect(dashboardConfigV2Schema.parse(v2)).toEqual(v2);
      expect(migrateDashboardConfigV1(initial)).toEqual(v2);
      expect(initial.cards[0]?.visualization.type).toBe(type);
    },
  );

  it("converts actual old personal/team/multi-site fixtures, references and A–F", () => {
    for (const { config } of fixtures) {
      const v2 = migrateDashboardConfigV1(dashboardConfigSchema.parse(config));
      expect(JSON.stringify(v2)).not.toContain('"legacy"');
      expect(dashboardV2UnknownQueries(v2)).toEqual([]);
    }
    const conversion = fixtures.find(({ name }) => name === "Conversions");
    if (!conversion) throw Error("Missing Conversions");
    const v2 = migrateDashboardConfigV1(
      dashboardConfigSchema.parse(conversion.config),
    );
    const calculated = v2.cards.flatMap((card) => card.transforms);
    expect(calculated.length).toBeGreaterThan(0);
    expect(calculated).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "formula",
          params: expect.objectContaining({ dialect: "legacy-af" }),
        }),
      ]),
    );
  });

  it("drops V1 options V2 has no meaning for", () => {
    const v1 = single("metric", "cube");
    const card = v1.cards[0]!;
    card.visualization.options["futureColor"] = "url(example.org/not-a-style)";
    card.visualization.options["futureNested"] = { opaque: [true, null, 4] };
    const serialized = serializeDashboardConfigV2(migrateDashboardConfigV1(v1));
    expect(serialized).not.toBeNull();
    expect(serialized).not.toContain("futureColor");
    expect(serialized).not.toContain("futureNested");
  });

  it("reads exact-cap V1 without truncating and writes it back as V2", () => {
    const v1 = single("text", "cube");
    const card = v1.cards[0]!;
    card.visualization.options["opaque"] = "";
    const base = new TextEncoder().encode(JSON.stringify(v1)).byteLength;
    card.visualization.options["opaque"] = "x".repeat(
      DASHBOARD_LIMITS.configBytes - base,
    );
    const original = JSON.stringify(v1);
    expect(new TextEncoder().encode(original).byteLength).toBe(
      DASHBOARD_LIMITS.configBytes,
    );
    const read = normalizeDashboardConfig(original, 1);
    if (!read.ok) throw Error("Valid at-cap V1 rejected");
    expect(read.storedVersion).toBe(1);
    expect(read.migrated).toBe(true);
    const written = serializeDashboardConfigV2(read.config);
    expect(written).not.toBeNull();
    expect(written).not.toContain("xxxx");
  });

  it("checks UTF-8 bytes and refuses future or mismatched stored versions", () => {
    const v1 = single("text", "cube");
    expect(normalizeDashboardConfig(JSON.stringify(v1), 3)).toMatchObject({
      ok: false,
      reason: "unsupported_version",
    });
    expect(normalizeDashboardConfig(JSON.stringify(v1), 2)).toMatchObject({
      ok: false,
      reason: "invalid",
    });
    v1.cards[0]!.visualization.options.opaque = "馃檪".repeat(
      DASHBOARD_LIMITS.configBytes / 4,
    );
    expect(normalizeDashboardConfig(JSON.stringify(v1), 1)).toMatchObject({
      ok: false,
      reason: "too_large",
    });
  });

  it("keeps a stale old figure as a query the reader reports, never a fabricated value", () => {
    const v1 = single("metric", "cube");
    const binding = v1.cards[0]!.slots.value!;
    binding.type!.definitionId = "legacy.no-longer-available";
    const v2 = migrateDashboardConfigV1(v1);
    const card = v2.cards[0]!;
    expect(card.queries).toHaveLength(1);
    expect(card.queries[0]).toMatchObject({
      kind: "fixed",
      definitionId: "legacy.no-longer-available",
    });
    expect(dashboardV2UnknownQueries(v2)).toEqual([
      card.id + "." + card.queries[0]!.id,
    ]);
  });

  it("rejects cross-card data references and arbitrary provider options", () => {
    const v2 = migrateDashboardConfigV1(single("metric", "cube"));
    const card = v2.cards[0]!;
    if (card.visualization.mode !== "preset") throw Error("Invalid fixture");
    card.visualization.bindings.value = [
      { datasetId: "other-card", fieldId: "value" },
    ];
    expect(dashboardConfigV2Schema.safeParse(v2).success).toBe(false);
  });
});

describe("V1 capabilities carried into V2", () => {
  function metricCard(slotType: object, options: object = {}) {
    return dashboardConfigSchema.parse({
      defaults: {},
      layout: { baseColumns: 6, items: [{ cardId: "tile", size: "cube" }] },
      cards: [
        {
          id: "tile",
          visualization: { type: "metric", options },
          slots: {
            value: {
              type: slotType,
              bindings: [
                {
                  id: "read",
                  source: { type: "site", siteId: "s1" },
                  context: { filterMode: "inherit" },
                },
              ],
            },
          },
        },
      ],
    });
  }
  const preset = (card: DashboardCardV2) => {
    if (card.visualization.mode !== "preset") throw Error("Expected preset");
    return card.visualization;
  };

  it("reads a metric's history from a time-series twin bound to the trend", () => {
    const card = migrateDashboardConfigV1(
      metricCard({ definitionId: "traffic.views", shape: "scalar" }),
    ).cards[0]!;
    expect(
      card.queries.map((query) => [query.id, "shape" in query && query.shape]),
    ).toEqual([
      ["read", "scalar"],
      ["read-trend", "time-series"],
    ]);
    expect(preset(card).bindings.trend).toEqual([
      { datasetId: "read-trend", fieldId: "value" },
    ]);
    const off = migrateDashboardConfigV1(
      metricCard(
        { definitionId: "traffic.views", shape: "scalar" },
        { trend: "off" },
      ),
    ).cards[0]!;
    expect(off.queries).toHaveLength(1);
    expect(preset(off).bindings.trend).toBeUndefined();
    // A figure without a per-bucket read keeps a tile without history.
    const live = migrateDashboardConfigV1(
      metricCard({ definitionId: "realtime.active-visitors", shape: "scalar" }),
    ).cards[0]!;
    expect(live.queries).toHaveLength(1);
    expect(preset(live).bindings.trend).toBeUndefined();
  });

  it("does not start a site-set history the per-card read budget cannot finish", () => {
    const of = (siteIds: string[]) => {
      const v1 = metricCard({ definitionId: "traffic.views", shape: "scalar" });
      v1.cards[0]!.slots.value!.bindings[0]!.source = {
        type: "sites",
        siteIds,
      };
      return migrateDashboardConfigV1(v1).cards[0]!;
    };
    // Two sites: two reads each for the figure and its history fit eight.
    expect(of(["s1", "s2"]).queries).toHaveLength(2);
    const three = of(["s1", "s2", "s3"]);
    expect(three.queries).toHaveLength(1);
    expect(preset(three).bindings.trend).toBeUndefined();
  });

  it("computes a calculated metric's history with the same formula over twin reads", () => {
    const card = migrateDashboardConfigV1(
      metricCard({
        definitionId: "calculated",
        shape: "scalar",
        semanticParams: {
          formula: "A / B",
          operands: {
            A: { definitionId: "traffic.views", source: "inherit" },
            B: { definitionId: "traffic.sessions", source: "inherit" },
          },
          format: { kind: "decimal", decimals: 2 },
          polarity: "neutral",
        },
      }),
    ).cards[0]!;
    expect(card.transforms).toHaveLength(2);
    const [value, trend] = card.transforms;
    expect(value?.id).toBe("read");
    expect(trend?.id).toBe("read-trend");
    const inputs = value!.inputs;
    expect(trend!.inputs).toEqual(inputs.map((id) => id + "-trend"));
    for (const id of trend!.inputs)
      expect(card.queries.find((query) => query.id === id)).toMatchObject({
        shape: "time-series",
      });
    const at = (id: string | undefined) =>
      card.queries.findIndex((query) => query.id === id);
    expect(at(trend!.inputs[0])).toBeGreaterThan(at(inputs.at(-1)));
    expect(preset(card).bindings.trend).toEqual([
      { datasetId: "read-trend", fieldId: "value" },
    ]);
  });

  it("rates Web Vitals tiles with the performance page's bands", () => {
    const card = migrateDashboardConfigV1(
      metricCard({ definitionId: "performance.lcp", shape: "scalar" }),
    ).cards[0]!;
    expect(preset(card).options.threshold).toEqual([
      { value: 0, color: { kind: "semanticRole", role: "threshold-good" } },
      { value: 2500, color: { kind: "semanticRole", role: "threshold-warn" } },
      { value: 4000, color: { kind: "semanticRole", role: "threshold-bad" } },
    ]);
    const views = migrateDashboardConfigV1(
      metricCard({ definitionId: "traffic.views", shape: "scalar" }),
    ).cards[0]!;
    expect(preset(views).options.threshold).toBeUndefined();
  });

  it("shows all three counts of a traffic breakdown table", () => {
    const config = dashboardConfigSchema.parse({
      defaults: {},
      layout: { baseColumns: 6, items: [{ cardId: "t", size: "fat" }] },
      cards: [
        {
          id: "t",
          visualization: { type: "table" },
          slots: {
            data: {
              type: {
                definitionId: "traffic.visitors",
                shape: "category-series",
                semanticParams: { dimension: "page.path" },
              },
              bindings: [
                {
                  id: "read",
                  source: { type: "site", siteId: "s1" },
                  context: { filterMode: "inherit" },
                },
              ],
            },
          },
        },
      ],
    });
    const card = migrateDashboardConfigV1(config).cards[0]!;
    expect(
      preset(card).bindings.measures?.map(({ fieldId }) => fieldId),
    ).toEqual(["views", "visitors", "sessions"]);
  });

  it("drops fields earlier Canvas releases wrote before reading stored V2", () => {
    const v2 = migrateDashboardConfigV1(single("metric", "cube"));
    const card = v2.cards[0]!;
    const stored = {
      ...v2,
      cards: [
        {
          ...card,
          legacy: { options: { anything: true } },
          visualization: {
            ...card.visualization,
            options: { ...preset(card).options, legacyPalette: true },
          },
        },
      ],
    };
    expect(dashboardConfigV2Schema.safeParse(stored).success).toBe(false);
    expect(dropRetiredCanvasFields(stored)).toEqual(v2);
    const read = normalizeDashboardConfig(JSON.stringify(stored), 2);
    expect(read).toMatchObject({ ok: true, config: v2 });
    // Only the retired fields: other unknown fields still fail closed.
    const unknown = { ...v2, cards: [{ ...card, extra: 1 }] };
    expect(dropRetiredCanvasFields(unknown)).toBe(unknown);
    expect(normalizeDashboardConfig(JSON.stringify(unknown), 2)).toMatchObject({
      ok: false,
      reason: "invalid",
    });
  });
});

describe("strict Canvas persistence and recovery", () => {
  function native() {
    // One query: the tile without a history read.
    const v1 = single("metric", "cube");
    v1.cards[0]!.visualization.options.trend = "off";
    return migrateDashboardConfigV1(v1);
  }

  function paths(value: unknown) {
    const parsed = dashboardConfigV2Schema.safeParse(value);
    expect(parsed.success).toBe(false);
    return parsed.success
      ? []
      : parsed.error.issues.map((issue) => issue.path.join("."));
  }

  const formula = (id: string, input: string) => ({
    id,
    kind: "formula" as const,
    inputs: [input],
    params: {
      dialect: "legacy-af" as const,
      outputs: [
        {
          fieldId: "value",
          expression: "A",
          variables: [
            {
              name: "A",
              ref: { datasetId: input, fieldId: "value" },
            },
          ],
        },
      ],
    },
  });

  it("rejects authored over-limit sets and DAG aliases, forward references and excessive depth", () => {
    const tooMany = native();
    const card = tooMany.cards[0]!;
    const query = card.queries[0]!;
    card.queries.push(
      ...Array.from({ length: 32 }, (_, i) => ({
        ...query,
        id: "query-" + i,
      })),
    );
    card.transforms.push(
      ...Array.from({ length: 17 }, (_, i) =>
        formula("formula-" + i, card.queries[0]!.id),
      ),
    );
    expect(paths(tooMany)).toEqual(
      expect.arrayContaining(["cards.0.queries", "cards.0.transforms"]),
    );

    const invalid = native();
    const duplicate = invalid.cards[0]!.queries[0]!;
    invalid.cards[0]!.queries.push({ ...duplicate });
    invalid.cards[0]!.transforms = [
      formula(duplicate.id, "future"),
      ...Array.from({ length: 9 }, (_, i) =>
        formula("chain-" + i, i === 0 ? duplicate.id : "chain-" + (i - 1)),
      ),
    ];
    expect(paths(invalid)).toEqual(
      expect.arrayContaining([
        "cards.0.queries.1.id",
        "cards.0.transforms.0.id",
        "cards.0.transforms.0.inputs",
        "cards.0.transforms.9",
      ]),
    );
  });

  it("checks named layers, facets and specialized dataset refs against the card and no other scope", () => {
    const invalid = native();
    const card = invalid.cards[0]!;
    const ref = (datasetId: string) => ({ datasetId, fieldId: "value" });
    card.visualization = {
      mode: "spec",
      specVersion: 1,
      coordinate: "cartesian",
      layers: [
        {
          id: "mark",
          mark: "line",
          channels: { x: ref("foreign-layer") },
          axis: "left",
        },
      ],
      scales: [],
      composition: { kind: "facet", by: ref("foreign-facet"), visible: 2 },
      interaction: { hover: true, selection: "none", crossFilter: false },
      specialized: { kind: "funnel", datasetId: "foreign-specialized" },
      overrides: [],
    };
    expect(paths(invalid)).toEqual(
      expect.arrayContaining([
        "cards.0.visualization.layers.0.channels.x",
        "cards.0.visualization.composition.by",
        "cards.0.visualization.specialized.datasetId",
      ]),
    );
  });

  it("refuses duplicate cards, unknown layout identities, and independently unplaced cards", () => {
    const invalid = native();
    invalid.cards.push({ ...invalid.cards[0]! });
    invalid.layout.items.push({ cardId: "not-a-card", size: "cube" });
    expect(paths(invalid)).toEqual(
      expect.arrayContaining(["cards.1.id", "layout.items.1.cardId"]),
    );

    const unplaced = native();
    unplaced.cards.push({ ...unplaced.cards[0]!, id: "unplaced" });
    expect(paths(unplaced)).toEqual(["layout.items"]);
  });

  it("enforces P2 Explore column uniqueness and sorting in the persisted card, not only during queries", () => {
    const invalid = native();
    const card = invalid.cards[0]!;
    card.queries[0] = {
      id: card.queries[0]!.id,
      kind: "explore",
      source: { type: "site", siteId: "project" },
      context: {
        filterMode: "inherit",
        filterDsl: "",
        scopePreference: "auto",
      },
      definition: {
        source: "visit",
        grain: "visit",
        dimensions: [],
        measures: [
          { id: "duplicate", operation: "metric", metric: "views" },
          { id: "duplicate", operation: "metric", metric: "sessions" },
        ],
        sort: { id: "missing", direction: "asc" },
      },
    };
    expect(paths(invalid)).toEqual(
      expect.arrayContaining([
        "cards.0.queries.0.definition.measures",
        "cards.0.queries.0.definition.sort.id",
      ]),
    );
  });

  it("keeps only the source parameters a query understands and skips broken formulas", () => {
    const v1 = single("metric", "cube");
    const slot = v1.cards[0]!.slots.value!;
    slot.bindings[0]!.sourceParams.futureSort = "original opaque value";
    const card = migrateDashboardConfigV1(v1).cards[0]!;
    expect(card.queries[0]?.kind).toBe("fixed");
    expect(JSON.stringify(card)).not.toContain("futureSort");
    slot.type = {
      definitionId: "calculated",
      shape: "scalar",
      semanticParams: { formula: "C +", operands: {} },
    };
    const broken = migrateDashboardConfigV1(v1);
    expect(broken.cards[0]).toMatchObject({ queries: [], transforms: [] });
  });

  it("fails closed for invalid stored JSON", () => {
    expect(normalizeDashboardConfig("invalid", 1)).toMatchObject({
      ok: false,
      reason: "invalid",
    });
    expect(normalizeDashboardConfig("invalid", 2)).toMatchObject({
      ok: false,
      reason: "invalid",
    });
  });
});

describe("scoped sources on an ordinary dashboard", () => {
  const scoped = (source: unknown, extra: object = {}) => ({
    version: 2,
    defaults: {},
    layout: { baseColumns: 6, items: [{ cardId: "scoped", size: "cube" }] },
    cards: [
      {
        id: "scoped",
        queries: [
          {
            kind: "explore",
            id: "q",
            source,
            context: { filterMode: "inherit" },
            definition: {
              source: "visit",
              grain: "visit",
              measures: [{ id: "views", operation: "metric", metric: "views" }],
            },
          },
        ],
        transforms: [],
        visualization: {
          mode: "preset",
          presetId: "metric",
          presetVersion: 1,
          bindings: { value: [{ datasetId: "q", fieldId: "views" }] },
        },
        ...extra,
      },
    ],
  });

  it.each([
    { type: "site", siteId: "site-a" },
    { type: "sites", siteIds: ["site-b", "site-a"] },
    { type: "team", teamId: "team-a" },
  ])("stores and reads back a $type query", (source) => {
    const config = dashboardConfigV2Schema.parse(scoped(source));
    expect(config.cards[0]?.queries[0]?.source).toEqual(source);
    expect(
      normalizeDashboardConfig(serializeDashboardConfigV2(config)!, 2),
    ).toMatchObject({ ok: true, config });
  });

  it.each([
    [["site-a"]],
    [["site-a", "site-a"]],
    [Array.from({ length: 51 }, (_, i) => "site-" + i)],
  ])("rejects an illegal site set", (siteIds) => {
    expect(
      dashboardConfigV2Schema.safeParse(scoped({ type: "sites", siteIds }))
        .success,
    ).toBe(false);
  });

  it("rejects steps that need a covered time grid", () => {
    const fill = (kind: string, params: object) =>
      dashboardConfigV2Schema.safeParse(
        scoped(
          { type: "team", teamId: "team-a" },
          { transforms: [{ id: "step", kind, inputs: ["q"], params }] },
        ),
      );
    expect(
      fill("fillTimeGaps", { missing: "confirmed-stored-absence" }),
    ).toMatchObject({
      success: false,
      error: { issues: [{ path: ["cards", 0, "transforms"] }] },
    });
    expect(
      fill("sort", {
        order: [{ fieldId: "views", direction: "desc", absent: "last" }],
      }).success,
    ).toBe(true);
  });
});

describe("unreadable stored configurations", () => {
  it.each(["{", '{"version":2,"cards":7}', '{"cards":7}'])(
    "reports %s as invalid",
    (json) => {
      expect(normalizeDashboardConfig(json, 2)).toMatchObject({
        ok: false,
        reason: "invalid",
      });
    },
  );

  it("does not read the withdrawn storage version 3", () => {
    expect(
      normalizeDashboardConfig(
        JSON.stringify({
          version: 3,
          defaults: {},
          cards: [],
          layout: { baseColumns: 6, items: [] },
        }),
        3,
      ),
    ).toMatchObject({ ok: false, reason: "unsupported_version" });
  });

  it("does not serialize what JSON cannot hold", () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(serializeDashboardConfigV2(cyclic as never)).toBeNull();
  });
});
