import type { AnswerCard, ConversationPage } from "@/lib/ai/conversations";
import {
  listDashboards,
  readCanvasCard,
} from "@/lib/custom-dashboards/client/api";
import type { DataSource } from "@/lib/custom-dashboards/contract/config";
import {
  type DashboardCardV2,
  dashboardCardV2Schema,
} from "@/lib/custom-dashboards/contract/config-v2";
import { withCardCopy } from "@/lib/custom-dashboards/editor/copy-card";
import {
  DASHBOARD_PRESETS,
  instantiateDashboardPreset,
} from "@/lib/custom-dashboards/presets/dashboards";
import { explore, fixed } from "@/lib/custom-dashboards/presets/recipes";

export type DemoCard = "compare" | "sources" | "pages";

function cardOf(
  id: DemoCard,
  title: string,
  measure: string,
  source: DataSource,
): DashboardCardV2 {
  const time = id === "compare";
  const category = { datasetId: "q", fieldId: "category" };
  const value = { datasetId: "q", fieldId: "value" };
  return dashboardCardV2Schema.parse({
    id,
    title,
    queries: [
      time
        ? fixed("q", source, "traffic.views", "time-series", {
            context: { comparison: "previous" },
          })
        : id === "pages"
          ? fixed("q", source, "traffic.views", "category-series", {
              semanticParams: { dimension: "page.path" },
            })
          : explore("q", source, "visit", {
              dimensions: {
                category: { kind: "visit", field: "referrerHost" },
              },
              measures: { value: { operation: "metric", metric: "sessions" } },
              top: "value",
            }),
    ],
    transforms: [],
    visualization: {
      mode: "preset",
      presetId: time ? "line" : "category-bar",
      presetVersion: 1,
      bindings: time
        ? { time: [{ datasetId: "q", fieldId: "time" }], value: [value] }
        : { category: [category], value: [value] },
      options: time ? {} : { orientation: "horizontal", displayLimit: 8 },
      overrides: [{ ref: value, style: { label: measure } }],
    },
  });
}

/** Reads a card of a preset answer like a draft on a dashboard of the demo. */
export async function readDemoCard(
  id: DemoCard,
  { title, measure }: { title: string; measure: string },
  site: { id: string; name: string },
  page: ConversationPage,
): Promise<AnswerCard> {
  const size = "fat";
  const card = cardOf(id, title, measure, { type: "site", siteId: site.id });
  const blank = instantiateDashboardPreset(
    DASHBOARD_PRESETS[0]!,
    {},
    { cards: {}, titles: {} },
  );
  const config = blank.ok && withCardCopy(blank.config, card, size);
  const [host] = (await listDashboards(null)).items;
  if (!config || !host) throw new Error("There is no dashboard in the demo");
  const [copy] = config.cards;
  const data = await readCanvasCard(
    host.id,
    copy!.id,
    {
      timeRange: {
        kind: "absolute",
        from: new Date(page.from).toISOString(),
        to: new Date(page.to).toISOString(),
        timeZone: page.timeZone,
      },
      interval: "day",
      filterDsl: page.filter ?? "",
      scopePreference: "auto",
      comparison: "off",
    },
    undefined,
    config,
  );
  return {
    id,
    card: copy!,
    size,
    window: {
      from: page.from,
      to: page.to,
      timeZone: page.timeZone,
      interval: "day",
    },
    sites: [site],
    datasets: data.datasets,
    reference: data.referenceDatasets,
  };
}
