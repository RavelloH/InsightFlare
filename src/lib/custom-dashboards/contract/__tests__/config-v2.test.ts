import { describe, expect, it } from "vitest";

import {
  DASHBOARD_LIMITS,
  type DashboardConfig,
  dashboardConfigSchema,
} from "@/lib/custom-dashboards/contract/config";
import {
  dashboardConfigV2Schema,
  dashboardV2UnknownQueries,
  migrateDashboardConfigV1,
  normalizeDashboardConfig,
  projectLegacyDashboardCard,
  projectLegacyDashboardConfig,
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

describe("P3 legacy dashboard migration", () => {
  it("contains the frozen 38 old visualization and size pairs", () => {
    expect(pairs).toHaveLength(38);
  });

  it.each(pairs)(
    "round-trips $type at $size and both responsive overrides",
    ({ type, size }) => {
      const initial = single(type, size);
      const v2 = migrateDashboardConfigV1(initial);
      expect(v2.version).toBe(2);
      expect(v2.layout).toEqual(initial.layout);
      expect(projectLegacyDashboardConfig(v2)).toEqual(initial);
      expect(migrateDashboardConfigV1(initial)).toEqual(v2);
      expect(initial.cards[0]?.visualization.type).toBe(type);
    },
  );

  it("preserves actual old personal/team/multi-site fixtures, references and A–F", () => {
    for (const { config } of fixtures) {
      const normalized = dashboardConfigSchema.parse(config);
      const v2 = migrateDashboardConfigV1(normalized);
      expect(projectLegacyDashboardConfig(v2)).toEqual(normalized);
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

  it("keeps opaque V1 options inert and does not let a new V2 edit masquerade as V1", () => {
    const v1 = single("metric", "cube");
    const card = v1.cards[0]!;
    card.visualization.options["futureColor"] = "url(example.org/not-a-style)";
    card.visualization.options["futureNested"] = { opaque: [true, null, 4] };
    const v2 = migrateDashboardConfigV1(v1);
    const migrated = v2.cards[0]!;
    if (migrated.visualization.mode !== "preset")
      throw Error("Invalid fixture");
    expect(migrated.visualization.options).not.toHaveProperty("futureColor");
    expect(migrated.legacy?.options).toMatchObject({
      futureColor: "url(example.org/not-a-style)",
      futureNested: { opaque: [true, null, 4] },
    });
    expect(projectLegacyDashboardConfig(v2)).toEqual(v1);
    migrated.visualization.options.legacyPalette = false;
    expect(projectLegacyDashboardConfig(v2)).toBeNull();
  });

  it("reads exact-cap V1 without truncating, rejects cap expansion on V2 write", () => {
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
    expect(projectLegacyDashboardConfig(read.config)).toEqual(v1);
    expect(serializeDashboardConfigV2(read.config)).toBeNull();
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

  it("resolves pending stale old slots without fabricating their values", () => {
    const v1 = single("metric", "cube");
    const binding = v1.cards[0]!.slots.value!;
    binding.type!.definitionId = "legacy.no-longer-available";
    const v2 = migrateDashboardConfigV1(v1);
    expect(v2.cards[0]!.queries[0]).toMatchObject({
      kind: "fixed",
      definitionId: "legacy.no-longer-available",
    });
    expect(projectLegacyDashboardConfig(v2)).toEqual(v1);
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

describe("strict Canvas persistence and recovery", () => {
  function native() {
    const v2 = migrateDashboardConfigV1(single("metric", "cube"));
    delete v2.cards[0]!.legacy;
    return v2;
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

  it("reconstructs inert old source parameters and archives broken formulas without executing them", () => {
    const legacy = single("metric", "cube");
    const slot = legacy.cards[0]!.slots.value!;
    slot.bindings[0]!.sourceParams.futureSort = "original opaque value";
    const reasonable = migrateDashboardConfigV1(legacy);
    const card = reasonable.cards[0]!;
    expect(card.legacy?.slots.value?.sourceParams).toEqual({
      [slot.bindings[0]!.id]: { futureSort: "original opaque value" },
    });
    expect(projectLegacyDashboardCard(card)).toEqual(legacy.cards[0]);
    expect(dashboardV2UnknownQueries(reasonable)).toEqual([]);
    const fixed = card.queries[0]!;
    if (fixed.kind !== "fixed") throw Error("Expected fixed fixture");
    fixed.definitionId = "legacy.missing";
    expect(dashboardV2UnknownQueries(reasonable)).toEqual([
      card.id + "." + fixed.id,
    ]);
    expect(projectLegacyDashboardCard(card)).toBeNull();

    slot.type = {
      definitionId: "calculated",
      shape: "scalar",
      semanticParams: { formula: "C +", operands: {} },
    };
    const broken = migrateDashboardConfigV1(legacy);
    expect(broken.cards[0]).toMatchObject({ queries: [], transforms: [] });
    expect(projectLegacyDashboardConfig(broken)).toEqual(legacy);
  });

  it("fails closed for invalid or non-JSON archived data without hanging on a cycle", () => {
    expect(normalizeDashboardConfig("invalid", 1)).toMatchObject({
      ok: false,
      reason: "invalid",
    });
    expect(normalizeDashboardConfig("invalid", 2)).toMatchObject({
      ok: false,
      reason: "invalid",
    });
    const v2 = migrateDashboardConfigV1(single("metric", "cube"));
    const archive = v2.cards[0]!.legacy!;
    const loop: Record<string, unknown> = {};
    loop.self = loop;
    for (const invalid of [Number.POSITIVE_INFINITY, new Date(0), loop]) {
      const candidate = {
        ...v2,
        cards: [
          { ...v2.cards[0], legacy: { ...archive, options: { invalid } } },
        ],
      };
      expect(paths(candidate)).toContain("cards.0.legacy.options.invalid");
    }
  });
});
