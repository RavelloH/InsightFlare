import { DASHBOARD_CONFIG_VERSION_V2 } from "@/lib/custom-dashboards/contract/config-v2";
import { dataDefinition } from "@/lib/custom-dashboards/contract/definitions";
import { BASE_LAYOUT_COLUMNS } from "@/lib/custom-dashboards/contract/sizes";
import { getCanvasPreset } from "@/lib/custom-dashboards/contract/visualization-v2";

export const dashboardTemplateExample = {
  subject: { type: "personal" },
  type: "dashboard",
  action: "create",
  dryRun: true,
  data: {
    name: "Traffic overview",
    template: {
      id: "traffic-overview",
      sources: { primary: { type: "site", siteId: "<site id>" } },
    },
  },
};

// Deliberately use the established metric preset and source identities. This
// is a save preview and command example, not a browser acceptance claim.
const metric = getCanvasPreset("metric");
const views = dataDefinition("traffic.views");
if (!metric || !views) throw Error("Invalid dashboard Help registry");
const demoSiteSource = { type: "site", siteId: "<site id>" } as const;
const viewsBinding = {
  id: "views",
  kind: "fixed",
  definitionId: views.id,
  shape: "scalar",
  source: demoSiteSource,
  context: { filterMode: "inherit" },
} as const;
const durationBinding = {
  id: "durations",
  kind: "explore",
  source: demoSiteSource,
  context: { filterMode: "inherit" },
  definition: {
    source: "visit",
    measures: [],
    statistics: [
      {
        id: "medianDuration",
        operation: "median",
        field: { kind: "visit", field: "durationMs" },
      },
    ],
  },
} as const;
function exampleMetric(
  id: string,
  title: string,
  query: typeof viewsBinding | typeof durationBinding,
  fieldId: string,
) {
  return {
    id,
    title,
    queries: [query],
    transforms: [],
    visualization: {
      mode: "preset",
      presetId: metric!.id,
      presetVersion: metric!.version,
      bindings: { value: [{ datasetId: query.id, fieldId }] },
      options: {},
    },
  };
}
export const dashboardCanvasV2Example = {
  subject: { type: "personal" },
  type: "dashboard",
  action: "create",
  dryRun: true,
  data: {
    name: "Visit facts",
    config: {
      version: DASHBOARD_CONFIG_VERSION_V2,
      defaults: { range: { preset: "7d" } },
      cards: [
        exampleMetric("views", "Views", viewsBinding, "value"),
        exampleMetric(
          "duration",
          "Median visit duration",
          durationBinding,
          "medianDuration",
        ),
      ],
      layout: {
        baseColumns: BASE_LAYOUT_COLUMNS,
        items: [
          { cardId: "views", size: metric.defaultSize },
          { cardId: "duration", size: metric.defaultSize },
        ],
        overrides: {},
      },
    },
  },
};
