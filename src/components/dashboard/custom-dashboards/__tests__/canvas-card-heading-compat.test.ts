import { describe, expect, it, vi } from "vitest";

import {
  legacyCanvasDefaultTitle,
  legacyCanvasSourceLabels,
} from "@/components/dashboard/custom-dashboards/canvas-card-heading";
import {
  dashboardConfigSchema,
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
    ["funnel", undefined, undefined, visualizations.funnel],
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
