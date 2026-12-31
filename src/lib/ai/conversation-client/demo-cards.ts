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

import { demoInterval } from "./demo-steps";

const value = { datasetId: "q", fieldId: "value" };
const figure = (definition: string) => ({
  spec: {
    data: [
      { id: "all", from: definition },
      { id: "days", from: definition, by: "day" },
    ],
    bind: { value: "all.value", trend: "days.value" },
    compare: true,
  },
  chart: "metric",
  size: "cube" as const,
  queries: (source: DataSource) => [
    fixed("q", source, definition, "scalar", {
      context: { comparison: "previous" },
    }),
    fixed("days", source, definition, "time-series"),
  ],
  bindings: {
    value: [value],
    trend: [{ datasetId: "days", fieldId: "value" }],
  },
  options: { trend: "sparkline" },
});
const groups = (definition: string, dimension: string) => ({
  spec: { data: [{ from: definition, by: dimension }] },
  queries: (source: DataSource) => [
    fixed("q", source, definition, "category-series", {
      semanticParams: { dimension },
    }),
  ],
});
const category = { datasetId: "q", fieldId: "category" };
const bars = {
  chart: "category-bar",
  size: "fat" as const,
  bindings: { category: [category], value: [value] },
  options: { orientation: "horizontal", displayLimit: 8 },
};
const shares = {
  chart: "donut",
  size: "cube" as const,
  bindings: { category: [category], weight: [value] },
  options: {},
};

const CARDS = {
  views: figure("traffic.views"),
  visitors: figure("traffic.visitors"),
  sessions: figure("traffic.sessions"),
  bounceRate: figure("traffic.bounce-rate"),
  channels: { ...shares, ...groups("traffic.sessions", "source.channel") },
  devices: { ...shares, ...groups("traffic.sessions", "client.deviceType") },
  pages: { ...bars, ...groups("traffic.views", "page.path") },
  sources: {
    ...bars,
    spec: {
      data: [
        {
          from: "visits",
          by: ["referrerHost"],
          measures: ["sessions"],
          sort: "-sessions",
        },
      ],
    },
    queries: (source: DataSource) => [
      explore("q", source, "visit", {
        dimensions: { category: { kind: "visit", field: "referrerHost" } },
        measures: { value: { operation: "metric", metric: "sessions" } },
        top: "value",
      }),
    ],
  },
  compare: {
    chart: "line",
    size: "fat" as const,
    spec: { data: [{ from: "traffic.views", by: "day" }], compare: true },
    queries: (source: DataSource) => [
      fixed("q", source, "traffic.views", "time-series", {
        context: { comparison: "previous" },
      }),
    ],
    bindings: {
      time: [{ datasetId: "q", fieldId: "time" }],
      value: [value],
    },
    options: {},
  },
};
export type DemoCard = keyof typeof CARDS;

function cardOf(
  id: DemoCard,
  title: string,
  measure: string,
  source: DataSource,
): DashboardCardV2 {
  const { chart, queries, bindings, options } = CARDS[id];
  return dashboardCardV2Schema.parse({
    id,
    title,
    queries: queries(source),
    transforms: [],
    visualization: {
      mode: "preset",
      presetId: chart,
      presetVersion: 1,
      bindings,
      options,
      overrides: [{ ref: value, style: { label: measure } }],
    },
  });
}

export type DemoCardLabels = Partial<
  Record<DemoCard, [title: string, measure: string]>
>;

/** The cards as the agent would ask for them. */
export const demoCardInput = (
  labels: DemoCardLabels,
  interval: "hour" | "day",
): string =>
  JSON.stringify(
    Object.entries(labels).map(([id, [title, label]]) => {
      const { chart, size, spec } = CARDS[id as DemoCard];
      const field = id === "sources" ? "sessions" : "value";
      const data = spec.data.map((entry) =>
        "by" in entry && entry.by === "day"
          ? { ...entry, by: interval }
          : entry,
      );
      return {
        id,
        title,
        chart,
        ...spec,
        data,
        styles: { [field]: { label } },
        size,
      };
    }),
  );

/** Reads a card of a preset answer like a draft on a dashboard of the demo. */
export async function readDemoCard(
  id: DemoCard,
  { title, measure }: { title: string; measure: string },
  site: { id: string; name: string },
  page: ConversationPage,
): Promise<AnswerCard> {
  const { size } = CARDS[id];
  const interval = demoInterval(page);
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
      interval,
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
      interval,
    },
    sites: [site],
    datasets: data.datasets,
    reference: data.referenceDatasets,
  };
}
