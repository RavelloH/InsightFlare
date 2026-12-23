import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import {
  canvasDefaultTitle,
  canvasSeriesLabels,
} from "@/components/dashboard/custom-dashboards/canvas-card-heading";
import { CanvasBasicPlot } from "@/components/dashboard/custom-dashboards/canvas-plot-basic";
import { buildCanvasViewModel } from "@/components/dashboard/custom-dashboards/canvas-view-model";
import { datasetValue, type TypedDataset } from "@/lib/analytics/dataset";
import {
  dashboardConfigSchema,
  type DataSource,
  type VisualizationType,
} from "@/lib/custom-dashboards/contract/config";
import {
  migrateDashboardConfigV1,
  privateCanvasPreviewCardSchema,
} from "@/lib/custom-dashboards/contract/config-v2";
import { getMessages } from "@/lib/i18n/messages";

const messages = getMessages("zh");
const labels = messages.customDashboards;
const definitions = labels.definitions as Readonly<Record<string, string>>;
const dimensions = labels.dimensions as Readonly<Record<string, string>>;
const visualizations = labels.visualizations as Readonly<
  Record<string, string>
>;

const SHAPES: Partial<Record<VisualizationType, [string, string]>> = {
  metric: ["scalar", "traffic.views"],
  "time-series": ["time-series", "traffic.views"],
  "geo-map": ["geo-series", "traffic.views"],
  heatmap: ["matrix", "traffic.views"],
  funnel: ["ordered-steps", "funnel.steps"],
  retention: ["cohort-matrix", "retention.cohorts"],
};

/** A V1 dashboard of one card, read through the V1 schema. */
function v1Dashboard(
  type: VisualizationType,
  slot?: string,
  dimension?: string,
  title = "",
) {
  const [shape, definitionId] = SHAPES[type] ?? [
    "category-series",
    "traffic.views",
  ];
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
                  definitionId,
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

function converted(...args: Parameters<typeof v1Dashboard>) {
  return migrateDashboardConfigV1(v1Dashboard(...args)).cards[0]!;
}

describe("Canvas default titles", () => {
  it.each([
    ["visitors", "Sum of unique visitors per site"],
    ["sessions", "Sum of distinct sessions per site"],
  ] as const)(
    "identifies scoped %s even with a custom title",
    (metric, label) => {
      const card = privateCanvasPreviewCardSchema.parse({
        id: "identity-count",
        title: "Traffic",
        queries: [
          {
            id: "visits",
            kind: "explore",
            source: { type: "sites", siteIds: ["a", "b"] },
            context: { filterMode: "inherit" },
            definition: {
              source: "visit",
              measures: [{ id: "count", operation: "metric", metric }],
            },
          },
        ],
        transforms: [],
        visualization: {
          mode: "preset",
          presetId: "metric",
          presetVersion: 1,
          bindings: { value: [{ datasetId: "visits", fieldId: "count" }] },
        },
      });
      expect(canvasDefaultTitle(card, getMessages("en"))).toBe(
        label + " · Traffic",
      );
      expect(canvasDefaultTitle(card, messages)).toContain(
        metric === "visitors" ? "各站独立访客数之和" : "各站独立会话数之和",
      );
      const picked = card.queries[0]!;
      const single = privateCanvasPreviewCardSchema.parse({
        ...card,
        queries: [{ ...picked, source: { type: "site", siteId: "a" } }],
      });
      expect(canvasDefaultTitle(single, getMessages("en"))).toBe("Traffic");
    },
  );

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
    ["geo-map", "geo", undefined, dimensions["geo.country"]],
    ["heatmap", "cells", undefined, labels.card.activeHours],
    ["funnel", "steps", undefined, ""],
    ["retention", "cohorts", undefined, visualizations.retention],
    ["text", undefined, undefined, ""],
  ] as const)(
    "names a converted %s card in the viewer's locale",
    (type, slot, dimension, expected) => {
      expect(
        canvasDefaultTitle(converted(type, slot, dimension), messages),
      ).toBe(expected);
    },
  );

  it("keeps explicit titles, and falls back to the measure or the raw dimension", () => {
    expect(
      canvasDefaultTitle(
        converted("table", "data", "geo.country", "Pinned name"),
        messages,
      ),
    ).toBe("Pinned name");
    expect(canvasDefaultTitle(converted("ranking", "items"), messages)).toBe(
      definitions["traffic.views"],
    );
    expect(
      canvasDefaultTitle(
        converted("table", "data", "untranslated.dimension"),
        messages,
      ),
    ).toBe("untranslated.dimension");
  });

  it("takes funnel and goal names only from the fixed read of the bound query", () => {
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
    const funnel = converted("funnel", "steps");
    const current = label("east", "funnel", "Signup activation");
    const unbound = label("west", "funnel", "Other funnel");
    expect(canvasDefaultTitle(funnel, messages, [unbound, current])).toBe(
      "Signup activation",
    );
    expect(
      canvasDefaultTitle(funnel, messages, [
        unbound,
        label("east", "goal", "Wrong kind"),
      ]),
    ).toBe("");
    expect(
      canvasDefaultTitle({ ...funnel, title: "Pinned" }, messages, [current]),
    ).toBe("Pinned");
    for (const [type, slot] of [
      ["metric", "value"],
      ["time-series", "series"],
    ] as const) {
      const card = converted(type, slot);
      const goal = {
        ...card,
        queries: card.queries.map((query) =>
          query.kind === "fixed"
            ? { ...query, definitionId: "goal.converted" }
            : query,
        ),
      };
      expect(
        canvasDefaultTitle(goal, messages, [label("east", "goal", "Checkout")]),
      ).toBe(definitions["goal.converted"] + " · Checkout");
      expect(
        canvasDefaultTitle(goal, messages, [
          label("east", "goal", "Not a fixed fact", "event"),
        ]),
      ).toBe(definitions["goal.converted"]);
      expect(canvasDefaultTitle(goal, messages)).toBe(
        definitions["goal.converted"],
      );
    }
  });
});

describe("Canvas series labels", () => {
  it("names metric-list rows by figure and source, with saved labels winning", () => {
    const fixture = v1Dashboard("metric-list", "metric-1");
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
    const card = migrateDashboardConfigV1(config).cards[0]!;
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
    const names = canvasSeriesLabels(card, label, messages, datasets);
    expect(names).toEqual({
      traffic: definitions["traffic.views"] + " · north",
      goal: definitions["goal.converted"] + " · Checkout · north",
      alias: "Pinned KPI",
    });
    const model = buildCanvasViewModel(card.visualization, datasets, [], "fat");
    const html = renderToStaticMarkup(
      createElement(CanvasBasicPlot, {
        model,
        messages,
        locale: "zh",
        size: "fat",
        density: "standard",
        seriesLabels: names,
      }),
    );
    expect(html).toContain(names!.traffic);
    expect(html).toContain(names!.goal);
    expect(html).toContain(names!.alias);
    expect(html).not.toContain('title="value"');
    expect(html).not.toContain("Hidden behind alias");
  });

  it.each(["time-series", "category-bar"] as const)(
    "names %s series of one figure by source",
    (type) => {
      const card = converted(
        type,
        "series",
        type === "category-bar" ? "page.path" : undefined,
      );
      const label = vi.fn(() => "Current catalog name");
      expect(canvasSeriesLabels(card, label, messages)).toEqual({
        east: "Saved site alias",
        west: "Current catalog name",
      });
      expect(label).toHaveBeenCalledWith({
        type: "site",
        siteId: "west-site",
      });
      // Without source names, unlabelled series fall back to the figure.
      expect(canvasSeriesLabels(card, undefined, messages)).toEqual({
        east: "Saved site alias",
        west: definitions["traffic.views"],
      });
      expect(
        canvasSeriesLabels(converted("table"), label, messages),
      ).toBeUndefined();
    },
  );
});

describe("default titles with nothing to name them by", () => {
  const card = (visualization: unknown, extra: object = {}) =>
    ({
      title: "",
      queries: [],
      transforms: [],
      visualization,
      ...extra,
    }) as never;
  const bound = {
    mode: "preset",
    bindings: { value: [{ datasetId: "step", fieldId: "value" }] },
  };

  it("leaves spec, unbound and unreadable cards untitled", () => {
    expect(canvasDefaultTitle(card({ mode: "spec" }), messages)).toBe("");
    expect(
      canvasDefaultTitle(card({ mode: "preset", bindings: {} }), messages),
    ).toBe("");
    expect(canvasDefaultTitle(card(bound), messages)).toBe("");
    const loop = [{ id: "step", kind: "limit", inputs: ["step"] }];
    expect(
      canvasDefaultTitle(card(bound, { transforms: loop }), messages),
    ).toBe("");
  });

  it("takes a computed figure's own name", () => {
    const transforms = [
      {
        id: "step",
        kind: "formula",
        inputs: [],
        params: { outputs: [{ label: "Ratio" }] },
      },
    ];
    expect(canvasDefaultTitle(card(bound, { transforms }), messages)).toBe(
      "Ratio",
    );
  });
});
