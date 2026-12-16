import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import {
  legacyCanvasDefaultTitle,
  legacyCanvasSourceLabels,
} from "@/components/dashboard/custom-dashboards/canvas-card-heading";
import { CanvasBasicPlot } from "@/components/dashboard/custom-dashboards/canvas-plot-basic";
import { buildCanvasViewModel } from "@/components/dashboard/custom-dashboards/canvas-view-model";
import { datasetValue, type TypedDataset } from "@/lib/analytics/dataset";
import {
  dashboardConfigSchema,
  type DataSource,
  type VisualizationType,
} from "@/lib/custom-dashboards/contract/config";
import { migrateDashboardConfigV1 } from "@/lib/custom-dashboards/contract/config-v2";
import { getMessages } from "@/lib/i18n/messages";

const messages = getMessages("zh");
const labels = messages.customDashboards;
const definitions = labels.definitions as Readonly<Record<string, string>>;
const dimensions = labels.dimensions as Readonly<Record<string, string>>;
const visualizations = labels.visualizations as Readonly<
  Record<string, string>
>;

function archivedCard(
  type: VisualizationType,
  slot?: string,
  dimension?: string,
  title = "",
) {
  const shape =
    type === "metric"
      ? "scalar"
      : type === "time-series"
        ? "time-series"
        : "category-series";
  return dashboardConfigSchema.parse({
    defaults: {},
    layout: { baseColumns: 6, items: [{ cardId: "archived", size: "cube" }] },
    cards: [
      {
        id: "archived",
        title,
        visualization: { type },
        slots: slot
          ? {
              [slot]: {
                type: {
                  definitionId: "traffic.views",
                  shape,
                  semanticParams: dimension === undefined ? {} : { dimension },
                },
                bindings: [
                  {
                    id: "east",
                    label: "Saved site alias",
                    source: { type: "site", siteId: "east-site" },
                    context: { filterMode: "inherit" },
                  },
                  {
                    id: "west",
                    source: { type: "site", siteId: "west-site" },
                    context: { filterMode: "inherit" },
                  },
                ],
              },
            }
          : {},
      },
    ],
  });
}

describe("Canvas migrated heading defaults", () => {
  it.each([
    ["metric", "value", undefined, definitions["traffic.views"]],
    ["time-series", "series", undefined, definitions["traffic.views"]],
    ["ranking", "items", "page.path", dimensions["page.path"]],
    ["table", "data", "geo.country", dimensions["geo.country"]],
    ["category-bar", "series", "source.channel", dimensions["source.channel"]],
    ["donut", "distribution", "source.domain", dimensions["source.domain"]],
    [
      "ratio-bar",
      "distribution",
      "client.deviceType",
      dimensions["client.deviceType"],
    ],
    ["radar", "axes", "geo.region", dimensions["geo.region"]],
    ["geo-map", undefined, undefined, dimensions["geo.country"]],
    ["heatmap", undefined, undefined, labels.card.activeHours],
    ["funnel", undefined, undefined, ""],
    ["retention", undefined, undefined, visualizations.retention],
    ["text", undefined, undefined, ""],
  ] as const)(
    "recovers %s heading in the viewer's locale",
    (type, slot, dimension, expected) => {
      expect(
        legacyCanvasDefaultTitle(
          archivedCard(type, slot, dimension).cards[0],
          messages,
        ),
      ).toBe(expected);
    },
  );

  it("preserves explicit titles, and falls back to the localized measure when dimension is undeclared", () => {
    expect(
      legacyCanvasDefaultTitle(
        archivedCard("table", "data", "geo.country", "Pinned name").cards[0],
        messages,
      ),
    ).toBe("Pinned name");
    expect(
      legacyCanvasDefaultTitle(
        archivedCard("ranking", "items").cards[0],
        messages,
      ),
    ).toBe(definitions["traffic.views"]);
    expect(legacyCanvasDefaultTitle(undefined, messages)).toBe("");
    expect(
      legacyCanvasDefaultTitle(
        archivedCard("table", "data", "untranslated.dimension").cards[0],
        messages,
      ),
    ).toBe("untranslated.dimension");
  });

  it("takes funnel and goal titles only from an exact current binding, and lets explicit titles win", () => {
    const cardOf = (
      type: "funnel" | "metric" | "time-series",
      slot: string,
      definitionId: string,
    ) => {
      const original = archivedCard(type, slot).cards[0]!;
      return {
        ...original,
        slots: {
          [slot]: {
            ...original.slots[slot]!,
            type: { ...original.slots[slot]!.type!, definitionId },
          },
        },
      };
    };
    const label = (
      id: string,
      kind: "goal" | "funnel",
      name: string,
      factSource: "fixed" | "event" = "fixed",
    ): TypedDataset => ({
      id,
      kind: "table",
      columns: [],
      rows: [],
      metadata: {
        factSource,
        provenance: "fixed",
        precision: "unknown",
        completeness: "complete",
        fixedResourceLabel: { kind, name },
      },
    });
    const funnel = cardOf("funnel", "steps", "funnel.steps");
    const current = label("east", "funnel", "Signup activation");
    const unbound = label("west", "funnel", "Other funnel");
    expect(legacyCanvasDefaultTitle(funnel, messages, [unbound, current])).toBe(
      "Signup activation",
    );
    expect(
      legacyCanvasDefaultTitle(funnel, messages, [
        unbound,
        label("east", "goal", "Wrong kind"),
      ]),
    ).toBe("");
    expect(
      legacyCanvasDefaultTitle({ ...funnel, title: "Pinned" }, messages, [
        current,
      ]),
    ).toBe("Pinned");
    for (const [type, slot] of [
      ["metric", "value"],
      ["time-series", "series"],
    ] as const) {
      const goal = cardOf(type, slot, "goal.converted");
      expect(
        legacyCanvasDefaultTitle(goal, messages, [
          label("east", "goal", "Checkout"),
        ]),
      ).toBe(definitions["goal.converted"] + " \u00b7 Checkout");
      expect(
        legacyCanvasDefaultTitle(goal, messages, [
          label("east", "goal", "Not a fixed fact", "event"),
        ]),
      ).toBe(definitions["goal.converted"]);
      expect(legacyCanvasDefaultTitle(goal, messages)).toBe(
        definitions["goal.converted"],
      );
    }
  });

  it("renders localized migrated metric-list rows instead of raw value fields, honoring aliases and authorized goal names", () => {
    const fixture = archivedCard("metric-list", "metric-1");
    const first = fixture.cards[0]!;
    const slot = first.slots["metric-1"]!;
    const rows = [
      { id: "traffic", definitionId: "traffic.views", siteId: "north" },
      { id: "goal", definitionId: "goal.converted", siteId: "north" },
      {
        id: "alias",
        definitionId: "goal.converted",
        siteId: "south",
        alias: "Pinned KPI",
      },
    ];
    const config = dashboardConfigSchema.parse({
      ...fixture,
      layout: { ...fixture.layout, items: [{ cardId: first.id, size: "fat" }] },
      cards: [
        {
          ...first,
          slots: Object.fromEntries(
            rows.map((row, ix) => [
              "metric-" + (ix + 1),
              {
                type: { definitionId: row.definitionId, shape: "scalar" },
                bindings: [
                  {
                    ...slot.bindings[1],
                    id: row.id,
                    label: row.alias,
                    source: { type: "site", siteId: row.siteId },
                  },
                ],
              },
            ]),
          ),
        },
      ],
    });
    const original = config.cards[0]!;
    const migrated = migrateDashboardConfigV1(config).cards[0]!;
    const datasets: TypedDataset[] = rows.map(({ id }, index) => ({
      id,
      kind: "table",
      columns: [
        {
          id: "value",
          label: "value",
          role: "measure",
          type: "integer",
          unit: "count",
          nullable: false,
          aggregation: "count",
          additivity: "additive",
          semanticType: "count",
        },
      ],
      rows: [{ key: [], values: { value: datasetValue(index + 1) } }],
      metadata: {
        factSource: "fixed",
        provenance: "fixed",
        precision: "exact",
        completeness: "complete",
        ...(index === 0
          ? {}
          : {
              fixedResourceLabel: {
                kind: "goal",
                name: index === 1 ? "Checkout" : "Hidden behind alias",
              },
            }),
      },
    }));
    const label = (source: DataSource) =>
      source.type === "site" ? source.siteId : "";
    const projected = legacyCanvasSourceLabels(migrated, original, label, {
      messages,
      datasets,
    });
    expect(projected).toEqual({
      traffic: definitions["traffic.views"] + " \u00b7 north",
      goal: definitions["goal.converted"] + " \u00b7 Checkout \u00b7 north",
      alias: "Pinned KPI \u00b7 south",
    });
    expect(
      legacyCanvasSourceLabels(migrated, undefined, label, {
        messages,
        datasets,
      }),
    ).toBeUndefined();
    const model = buildCanvasViewModel(
      migrated.visualization,
      datasets,
      [],
      "fat",
      true,
    );
    const html = renderToStaticMarkup(
      createElement(CanvasBasicPlot, {
        model,
        messages,
        locale: "zh",
        size: "fat",
        density: "standard",
        legacySourceLabels: projected,
      }),
    );
    expect(html).toContain(projected!.traffic);
    expect(html).toContain(projected!.goal);
    expect(html).toContain(projected!.alias);
    expect(html).not.toContain('title="value"');
    expect(html).not.toContain("Hidden behind alias");
  });

  it.each(["time-series", "category-bar"] as const)(
    "uses saved %s names before asking the current authorized catalog",
    (type) => {
      const original = archivedCard(
        type,
        "series",
        type === "category-bar" ? "page.path" : undefined,
      );
      const migrated = migrateDashboardConfigV1(original).cards[0]!;
      const label = vi.fn(() => "Current catalog name");
      expect(
        legacyCanvasSourceLabels(migrated, original.cards[0], label),
      ).toEqual({
        east: "Saved site alias",
        west: "Current catalog name",
      });
      expect(label).toHaveBeenCalledExactlyOnceWith({
        type: "site",
        siteId: "west-site",
      });
      expect(
        legacyCanvasSourceLabels(migrated, original.cards[0], undefined),
      ).toBeUndefined();
      expect(legacyCanvasSourceLabels(migrated, null, label)).toBeUndefined();
      expect(
        legacyCanvasSourceLabels(
          migrated,
          archivedCard("table").cards[0],
          label,
        ),
      ).toBeUndefined();
    },
  );
});
