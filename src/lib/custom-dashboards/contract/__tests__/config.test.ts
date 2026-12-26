import { describe, expect, it } from "vitest";

import {
  DASHBOARD_LIMITS,
  type DashboardConfig,
  parseDashboardConfig,
} from "@/lib/custom-dashboards/contract/config";

function config(overrides: Partial<DashboardConfig> = {}): unknown {
  return {
    defaults: {},
    cards: [
      {
        id: "c1",
        title: "Visitors",
        visualization: { type: "metric", options: { trend: "area" } },
        slots: {
          value: {
            type: {
              definitionId: "traffic.visitors",
              shape: "scalar",
              semanticParams: {},
            },
            bindings: [
              {
                id: "b1",
                source: { type: "site", siteId: "site-1" },
                context: { filterMode: "inherit" },
              },
            ],
          },
        },
      },
    ],
    layout: { baseColumns: 6, items: [{ cardId: "c1", size: "cube" }] },
    ...overrides,
  };
}

const parse = (value: unknown) => parseDashboardConfig(JSON.stringify(value));

describe("dashboard config contract", () => {
  it("accepts a minimal config and fills defaults", () => {
    const result = parse(config());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.config.defaults).toEqual({
      range: { preset: "30d" },
      filterDsl: "",
      scopePreference: "auto",
      comparison: { mode: "off" },
    });
    expect(result.config.cards[0]?.slots.value?.bindings[0]?.context).toEqual({
      filterMode: "inherit",
      filterDsl: "",
      scopePreference: "auto",
    });
    expect(result.config.layout.overrides).toEqual({});
  });

  it("accepts optional independent dates and rejects inverted or oversized fixed ranges", () => {
    const parsed = parse(config());
    if (!parsed.ok) throw new Error("fixture");
    const binding = parsed.config.cards[0]!.slots.value!.bindings[0]!;
    binding.context.range = { preset: "custom", from: 1000, to: 2000 };
    expect(parse(parsed.config).ok).toBe(true);
    binding.context.range = { preset: "custom", from: 2000, to: 1000 };
    expect(parse(parsed.config).ok).toBe(false);
    binding.context.range = { preset: "custom", from: 0, to: 367 * 86400000 };
    expect(parse(parsed.config).ok).toBe(false);
  });

  it("round-trips the empty config", () => {
    const empty = {
      defaults: {
        range: { preset: "30d" },
        comparison: { mode: "off" },
        filterDsl: "",
        scopePreference: "auto",
      },
      cards: [],
      layout: { baseColumns: 6, items: [], overrides: {} },
    };
    expect(parse(empty)).toEqual({ ok: true, config: empty });
  });

  it("requires every card in the layout exactly once", () => {
    const missing = parse(
      config({ layout: { baseColumns: 6, items: [], overrides: {} } }),
    );
    const twice = parse(
      config({
        layout: {
          baseColumns: 6,
          items: [
            { cardId: "c1", size: "cube" },
            { cardId: "c1", size: "fat" },
          ],
          overrides: {},
        },
      }),
    );
    const unknown = parse(
      config({
        layout: {
          baseColumns: 6,
          items: [
            { cardId: "c1", size: "cube" },
            { cardId: "nope", size: "cube" },
          ],
          overrides: {},
        },
      }),
    );
    for (const result of [missing, twice, unknown])
      expect(result.ok).toBe(false);
  });

  it("rejects duplicate ids, untyped slots with bindings and bad sources", () => {
    const base = config() as { cards: Array<Record<string, unknown>> };
    const card = base.cards[0] as Record<string, unknown>;
    const duplicateCard = parse({
      ...base,
      cards: [card, card],
      layout: { baseColumns: 6, items: [{ cardId: "c1", size: "cube" }] },
    });
    const untyped = parse(
      config({
        cards: [
          {
            ...(card as object),
            slots: {
              value: {
                type: null,
                bindings: [
                  {
                    id: "b1",
                    source: { type: "site", siteId: "s" },
                    context: { filterMode: "inherit" },
                  },
                ],
              },
            },
          } as never,
        ],
      }),
    );
    const singleSiteSet = parse(
      config({
        cards: [
          {
            ...(card as object),
            slots: {
              value: {
                type: {
                  definitionId: "traffic.visitors",
                  shape: "scalar",
                  semanticParams: {},
                },
                bindings: [
                  {
                    id: "b1",
                    source: { type: "sites", siteIds: ["only-one"] },
                    context: { filterMode: "inherit" },
                  },
                ],
              },
            },
          } as never,
        ],
      }),
    );
    for (const result of [duplicateCard, untyped, singleSiteSet])
      expect(result.ok).toBe(false);
  });

  it("rejects duplicate sites in a source set", () => {
    const parsed = parse(config());
    if (!parsed.ok) throw new Error("invalid fixture");
    const binding = parsed.config.cards[0]!.slots.value!.bindings[0]!;
    binding.source = { type: "sites", siteIds: ["site-1", "site-1"] };
    expect(parse(parsed.config).ok).toBe(false);
  });

  it("rejects overrides for the base column count and unknown fields", () => {
    expect(
      parse(
        config({
          layout: {
            baseColumns: 6,
            items: [{ cardId: "c1", size: "cube" }],
            overrides: { "6": { sizes: {} } },
          },
        }),
      ).ok,
    ).toBe(false);
    expect(parse({ ...(config() as object), extra: true }).ok).toBe(false);
  });

  it("enforces the byte budget before parsing", () => {
    const huge = "x".repeat(DASHBOARD_LIMITS.configBytes + 1);
    expect(parseDashboardConfig(huge)).toEqual({
      ok: false,
      reason: "too_large",
      issues: [],
    });
    expect(parseDashboardConfig("{")).toMatchObject({
      ok: false,
      reason: "invalid",
    });
  });
});
