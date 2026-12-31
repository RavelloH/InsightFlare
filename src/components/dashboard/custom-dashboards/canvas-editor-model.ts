import type { ColumnRef } from "@/lib/analytics/dataset";
import {
  type DashboardCardV2,
  type DashboardQueryV2,
  dashboardQueryV2Schema,
} from "@/lib/custom-dashboards/contract/config-v2";
import {
  CANVAS_FIELD_STYLES,
  type CanvasOptionKey,
  getCanvasPreset,
  type PresetId,
  presetSupportsOption,
} from "@/lib/custom-dashboards/contract/visualization-v2";
import type { PresetVisual } from "@/lib/custom-dashboards/editor/auto-bind";
import { newEditorId } from "@/lib/custom-dashboards/editor/draft";
import type {
  VISIT_EXPLORE_DIMENSIONS,
  VISIT_EXPLORE_METRICS,
} from "@/lib/edge/analytics/contract/operations/explore";

export {
  autoBindVisual,
  type BindableField,
  isEligible,
  missingRoles,
  type PresetVisual,
} from "@/lib/custom-dashboards/editor/auto-bind";
export type VisitMetric = (typeof VISIT_EXPLORE_METRICS)[number];
export type VisitDimension = (typeof VISIT_EXPLORE_DIMENSIONS)[number];
export const newVisual = (id: PresetId): PresetVisual => ({
  mode: "preset",
  presetId: id,
  presetVersion: 1,
  bindings: {},
  options: {},
  overrides: [],
});
export const queryContext = {
  filterMode: "inherit",
  filterDsl: "",
  scopePreference: "auto",
} as const;
export const NUMERIC_TYPES: ReadonlySet<string> = new Set([
  "number",
  "integer",
  "decimal",
]);

export function blankCanvasCard(): DashboardCardV2 {
  return {
    id: newEditorId("c"),
    title: "",
    description: "",
    queries: [],
    transforms: [],
    visualization: newVisual("metric"),
  };
}

const FIRST_METRIC = {
  visit: "views",
  session: "sessions",
  visitor: "visitors",
} as const;
export function makeCanvasQuery(
  siteId: string,
  kind: DashboardQueryV2["kind"],
  id: string,
  fact: "visit" | "event" | "session" | "visitor" = "visit",
): DashboardQueryV2 {
  const base = {
    id,
    source: { type: "site", siteId },
    context: queryContext,
  };
  return dashboardQueryV2Schema.parse(
    kind === "fixed"
      ? { ...base, kind, shape: "scalar", definitionId: "traffic.views" }
      : kind === "realtime"
        ? {
            ...base,
            kind,
            shape: "scalar",
            definitionId: "realtime.active-visitors",
          }
        : {
            ...base,
            kind,
            definition:
              fact !== "event"
                ? {
                    source: fact,
                    grain: fact,
                    dimensions: [],
                    measures: [
                      {
                        id: FIRST_METRIC[fact],
                        operation: "metric",
                        metric: FIRST_METRIC[fact],
                      },
                    ],
                  }
                : {
                    source: "event",
                    grain: "event",
                    dimensions: [],
                    measures: [
                      { id: "value", operation: "count", entity: "event" },
                    ],
                  },
          },
  );
}

export function changeCanvasPreset(
  visual: DashboardCardV2["visualization"],
  presetId: PresetId,
): PresetVisual {
  const next = newVisual(presetId);
  const preset = getCanvasPreset(presetId);
  if (visual.mode !== "preset" || !preset) return next;
  const old = getCanvasPreset(visual.presetId);
  const bindings = Object.fromEntries(
    Object.entries(visual.bindings)
      .filter(([role]) =>
        Boolean(
          preset.roles[role] &&
          old?.roles[role]?.kind === preset.roles[role]?.kind,
        ),
      )
      .map(([role, refs]) => [
        role,
        refs.slice(0, preset.roles[role]?.max ?? 0),
      ]),
  );
  // Options both charts draw carry over (legend, labels, display limit...);
  // the rest belong to the chart being left.
  const options = Object.fromEntries(
    Object.entries(visual.options).filter(
      ([key, value]) =>
        value !== undefined &&
        presetSupportsOption(preset, key as CanvasOptionKey, value),
    ),
  );
  // A style the new chart does not draw would leave it invalid, with no
  // control to clear it.
  const drawn: readonly string[] = preset.fieldStyles ?? [];
  const undrawn: readonly string[] = CANVAS_FIELD_STYLES.filter(
    (key) => !drawn.includes(key),
  );
  const overrides = visual.overrides.flatMap(({ ref, style }) => {
    const kept = Object.entries(style).filter(
      ([key]) => !undrawn.includes(key),
    );
    return kept.length
      ? [{ ref, style: Object.fromEntries(kept) as typeof style }]
      : [];
  });
  return { ...next, bindings, options, overrides };
}

export type RecipeFact = "visit" | "event";

/** Which kind of data an explore query reads, for picking its example. */
export function queryFact(query: DashboardQueryV2): RecipeFact | undefined {
  if (query.kind !== "explore") return undefined;
  const { source } = query.definition;
  return source === "visit" || source === "event" ? source : undefined;
}

export interface DatasetRemoval {
  readonly card: DashboardCardV2;
  /** Later steps that read the removed data, removed with it. */
  readonly transforms: number;
  /** Field mappings and field styles that named the removed data. */
  readonly bindings: number;
}

/**
 * Removes a query or calculation step and everything that reads it: later
 * steps fed by it (and their own dependants), the chart's field mappings and
 * field styles on any removed data. The card stays valid, and the caller can
 * report what went with it.
 */
export function removeCanvasDataset(
  card: DashboardCardV2,
  datasetId: string,
): DatasetRemoval {
  const removed = new Set([datasetId]);
  const transforms = [];
  for (const transform of card.transforms) {
    const reads = [
      ...transform.inputs,
      ...(transform.kind === "formula"
        ? transform.params.outputs.flatMap((output) =>
            output.variables.map((variable) => variable.ref.datasetId),
          )
        : []),
    ];
    if (removed.has(transform.id) || reads.some((id) => removed.has(id)))
      removed.add(transform.id);
    else transforms.push(transform);
  }
  const gone = (ref: ColumnRef) => removed.has(ref.datasetId);
  let bindings = 0;
  const visual = card.visualization;
  let visualization: DashboardCardV2["visualization"];
  if (visual.mode === "preset") {
    const kept = Object.fromEntries(
      Object.entries(visual.bindings).flatMap(([role, refs]) => {
        const next = refs.filter((ref) => !gone(ref));
        bindings += refs.length - next.length;
        return next.length ? [[role, next]] : [];
      }),
    );
    const overrides = visual.overrides.filter(({ ref }) => !gone(ref));
    bindings += visual.overrides.length - overrides.length;
    visualization = { ...visual, bindings: kept, overrides };
  } else {
    const layers = visual.layers.map((layer) => ({
      ...layer,
      channels: Object.fromEntries(
        Object.entries(layer.channels).filter(([, ref]) => {
          const drop = ref ? gone(ref) : false;
          if (drop) bindings += 1;
          return !drop;
        }),
      ),
    }));
    const overrides = visual.overrides.filter(({ ref }) => !gone(ref));
    bindings += visual.overrides.length - overrides.length;
    visualization = {
      ...visual,
      layers,
      overrides,
      ...(visual.specialized && removed.has(visual.specialized.datasetId)
        ? { specialized: undefined }
        : {}),
      ...(visual.composition.kind === "facet" && gone(visual.composition.by)
        ? { composition: { kind: "single" as const } }
        : {}),
    };
  }
  return {
    card: {
      ...card,
      queries: card.queries.filter((query) => !removed.has(query.id)),
      transforms,
      visualization,
    },
    transforms:
      card.transforms.length -
      transforms.length -
      (card.transforms.some((item) => item.id === datasetId) ? 1 : 0),
    bindings,
  };
}
