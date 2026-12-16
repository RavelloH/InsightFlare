import { BASE_LAYOUT_COLUMNS } from "@/lib/custom-dashboards/contract/sizes";

const exampleCards = [
  {
    id: "views",
    title: "Views",
    definitionId: "traffic.views",
    shape: "scalar",
    visualization: "metric",
    slot: "value",
    size: "cube",
  },
  {
    id: "visitors",
    title: "Visitors",
    definitionId: "traffic.visitors",
    shape: "scalar",
    visualization: "metric",
    slot: "value",
    size: "cube",
  },
  {
    id: "trend",
    title: "Views trend",
    definitionId: "traffic.views",
    shape: "time-series",
    visualization: "time-series",
    slot: "series",
    size: "fat",
  },
] as const;
export const dashboardExample = {
  subject: { type: "personal" },
  type: "dashboard",
  action: "create",
  dryRun: true,
  data: {
    name: "Traffic overview",
    config: {
      defaults: { range: { preset: "7d" } },
      cards: exampleCards.map((card) => ({
        id: card.id,
        title: card.title,
        visualization: { type: card.visualization, options: {} },
        slots: {
          [card.slot]: {
            type: {
              definitionId: card.definitionId,
              shape: card.shape,
              semanticParams: {},
            },
            bindings: [
              {
                id: card.id + "-binding",
                source: { type: "site", siteId: "<site id>" },
                context: { filterMode: "inherit" },
              },
            ],
          },
        },
      })),
      layout: {
        baseColumns: BASE_LAYOUT_COLUMNS,
        items: exampleCards.map((card) => ({
          cardId: card.id,
          size: card.size,
        })),
        overrides: {},
      },
    },
  },
};
