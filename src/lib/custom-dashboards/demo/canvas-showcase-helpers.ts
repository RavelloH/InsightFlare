import {
  type DashboardCardV2,
  dashboardCardV2Schema,
  type DashboardQueryV2,
  dashboardQueryV2Schema,
} from "@/lib/custom-dashboards/contract/config-v2";
import type { PresetId } from "@/lib/custom-dashboards/contract/visualization-v2";

export const CANVAS_FIXTURE_SITE_ID = "demo-site-002";
export const CANVAS_FIXTURE_EVENT_KEY = "custom:analytics-model-run";

type EventDefinition = Extract<
  Extract<DashboardQueryV2, { kind: "explore" }>["definition"],
  { source: "event" }
>;
type Fixed = Extract<DashboardQueryV2, { kind: "fixed" }>;
type Preset = Extract<DashboardCardV2["visualization"], { mode: "preset" }>;

export function canvasProperty(
  id: string,
  path: string,
  valueType: "string" | "number" | "boolean",
): EventDefinition["dimensions"][number] {
  return { id, field: { kind: "property", path, valueType } };
}

export function canvasTime(id = "time"): EventDefinition["dimensions"][number] {
  return { id, field: { kind: "event", field: "occurredAt" } };
}

export function canvasCount(id = "count"): EventDefinition["measures"][number] {
  return { id, operation: "count", entity: "event" };
}

export function canvasNumeric(
  id: string,
  operation: "sum" | "avg" | "min" | "max",
  path: string,
): EventDefinition["measures"][number] {
  return {
    id,
    operation,
    field: { kind: "property", path, valueType: "number" },
  };
}

export function canvasEventQuery(
  definition: Partial<Omit<EventDefinition, "source">>,
  options: {
    readonly id?: string;
    readonly context?: Partial<DashboardQueryV2["context"]>;
  } = {},
): DashboardQueryV2 {
  return dashboardQueryV2Schema.parse({
    kind: "explore",
    id: options.id ?? "q",
    source: { type: "site", siteId: CANVAS_FIXTURE_SITE_ID },
    context: { filterMode: "inherit", ...options.context },
    definition: {
      source: "event",
      grain: "event",
      eventTargets: [CANVAS_FIXTURE_EVENT_KEY],
      measures: [],
      ...definition,
    },
  });
}

export function canvasFixedQuery(
  definitionId: string,
  shape: Fixed["shape"],
  options: {
    readonly id?: string;
    readonly siteId?: string;
    readonly sourceParams?: Fixed["sourceParams"];
    readonly semanticParams?: Fixed["semanticParams"];
  } = {},
): DashboardQueryV2 {
  return dashboardQueryV2Schema.parse({
    kind: definitionId === "realtime.active-visitors" ? "realtime" : "fixed",
    id: options.id ?? "q",
    source: { type: "site", siteId: options.siteId ?? CANVAS_FIXTURE_SITE_ID },
    context: { filterMode: "inherit" },
    definitionId,
    shape,
    sourceParams: options.sourceParams,
    semanticParams: options.semanticParams,
  });
}

type Field = string | readonly [datasetId: string, fieldId: string];

export function canvasCard(
  id: PresetId,
  title: string,
  queries: readonly DashboardQueryV2[],
  refs: Readonly<Record<string, readonly Field[]>>,
  extra: {
    readonly options?: Preset["options"];
    readonly description?: string;
    readonly transforms?: readonly unknown[];
    readonly overrides?: Preset["overrides"];
  } = {},
): DashboardCardV2 {
  return dashboardCardV2Schema.parse({
    id,
    title,
    description: extra.description ?? "",
    queries,
    transforms: extra.transforms ?? [],
    visualization: {
      mode: "preset",
      presetId: id,
      presetVersion: 1,
      bindings: Object.fromEntries(
        Object.entries(refs).map(([role, fields]) => [
          role,
          fields.map((field) =>
            typeof field === "string"
              ? { datasetId: "q", fieldId: field }
              : { datasetId: field[0], fieldId: field[1] },
          ),
        ]),
      ),
      options: extra.options ?? {},
      overrides: extra.overrides ?? [],
    },
  });
}
