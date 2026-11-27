import {
  type Binding,
  type DashboardCard,
  type DashboardConfig,
  dashboardConfigSchema,
  type DataSource,
  type VisualizationType,
} from "@/lib/custom-dashboards/contract/config";
import type { CardSize } from "@/lib/custom-dashboards/contract/sizes";
import { newEditorId } from "@/lib/custom-dashboards/editor/draft";

/**
 * Built-in templates are versioned pure config, never D1 rows. Instantiating
 * one creates fresh card and binding ids; later template changes never touch
 * dashboards created from an older version.
 */
export interface TemplateCard {
  readonly visualization: VisualizationType;
  readonly size: CardSize;
  readonly options?: Record<string, unknown>;
  readonly title?: string;
  /** slotId -> definition and the source placeholder it binds to. */
  readonly slots: Readonly<
    Record<
      string,
      {
        readonly definitionId: string;
        readonly shape: DashboardCard["slots"][string]["type"] extends infer T
          ? T extends { shape: infer S }
            ? S
            : never
          : never;
        readonly semanticParams?: Record<string, unknown>;
        readonly sources: readonly string[];
      }
    >
  >;
}

export interface DashboardTemplate {
  readonly id: string;
  readonly version: number;
  /** Source placeholders the user maps at creation, e.g. "primary". */
  readonly sourceSlots: readonly string[];
  readonly cards: readonly TemplateCard[];
}

const metric = (
  definitionId: string,
  size: CardSize,
  trend: "area" | "sparkline" = "area",
): TemplateCard => ({
  visualization: "metric",
  size,
  options: { trend },
  slots: {
    value: { definitionId, shape: "scalar", sources: ["primary"] },
  },
});

export const DASHBOARD_TEMPLATES: readonly DashboardTemplate[] = [
  { id: "blank", version: 1, sourceSlots: [], cards: [] },
  {
    id: "traffic-overview",
    version: 1,
    sourceSlots: ["primary"],
    cards: [
      metric("traffic.visitors", "cube"),
      metric("traffic.views", "cube"),
      {
        visualization: "time-series",
        size: "bigCube",
        options: { style: "area" },
        slots: {
          series: {
            definitionId: "traffic.visitors",
            shape: "time-series",
            sources: ["primary"],
          },
        },
      },
      metric("traffic.bounce-rate", "fat"),
      metric("traffic.sessions", "cube", "sparkline"),
      metric("traffic.avg-duration", "cube", "sparkline"),
      {
        visualization: "ranking",
        size: "tall",
        slots: {
          items: {
            definitionId: "traffic.views",
            shape: "category-series",
            semanticParams: { dimension: "page.path" },
            sources: ["primary"],
          },
        },
      },
      {
        visualization: "ranking",
        size: "tall",
        slots: {
          items: {
            definitionId: "traffic.visitors",
            shape: "category-series",
            semanticParams: { dimension: "source.domain" },
            sources: ["primary"],
          },
        },
      },
      {
        visualization: "donut",
        size: "fat",
        slots: {
          distribution: {
            definitionId: "traffic.views",
            shape: "category-series",
            semanticParams: { dimension: "client.deviceType" },
            sources: ["primary"],
          },
        },
      },
    ],
  },
  {
    id: "site-comparison",
    version: 1,
    sourceSlots: ["primary", "secondary"],
    cards: [
      {
        visualization: "time-series",
        size: "bigCube",
        options: { style: "line" },
        slots: {
          series: {
            definitionId: "traffic.visitors",
            shape: "time-series",
            sources: ["primary", "secondary"],
          },
        },
      },
      {
        visualization: "time-series",
        size: "bigCube",
        options: { style: "line" },
        slots: {
          series: {
            definitionId: "traffic.views",
            shape: "time-series",
            sources: ["primary", "secondary"],
          },
        },
      },
    ],
  },
];

export function findTemplate(id: string): DashboardTemplate | undefined {
  return DASHBOARD_TEMPLATES.find((template) => template.id === id);
}

function binding(source: DataSource): Binding {
  return {
    id: newEditorId("b"),
    source,
    sourceParams: {},
    context: { filterMode: "inherit", filterDsl: "", scopePreference: "auto" },
  };
}

/**
 * Builds a config from a template once every placeholder is mapped. Returns
 * null while a required source is missing, so callers cannot create a
 * dashboard with silently guessed sources.
 */
export function instantiateTemplate(
  template: DashboardTemplate,
  sources: Readonly<Record<string, DataSource | undefined>>,
): DashboardConfig | null {
  if (template.sourceSlots.some((slot) => !sources[slot])) return null;
  const cards: DashboardCard[] = [];
  const items: { cardId: string; size: CardSize }[] = [];
  for (const spec of template.cards) {
    const id = newEditorId("c");
    cards.push({
      id,
      title: spec.title ?? "",
      description: "",
      visualization: { type: spec.visualization, options: spec.options ?? {} },
      slots: Object.fromEntries(
        Object.entries(spec.slots).map(([slotId, slot]) => [
          slotId,
          {
            type: {
              definitionId: slot.definitionId,
              shape: slot.shape,
              semanticParams: slot.semanticParams ?? {},
            },
            bindings: slot.sources.map((name) =>
              binding(sources[name] as DataSource),
            ),
          },
        ]),
      ),
    });
    items.push({ cardId: id, size: spec.size });
  }
  return dashboardConfigSchema.parse({
    defaults: { comparison: { mode: "previous" } },
    cards,
    layout: { baseColumns: 4, items },
  });
}
