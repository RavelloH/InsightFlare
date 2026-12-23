import type { ColumnRef, DatasetColumn } from "@/lib/analytics/dataset";
import type { DataSource } from "@/lib/custom-dashboards/contract/config";
import {
  type DashboardCardV2,
  type DashboardQueryV2,
  dashboardQueryV2Schema,
  type PrivateCanvasPreviewCard,
  privateCanvasPreviewCardSchema,
  privateCanvasVisitProjectState,
  samePrivateCanvasSource,
} from "@/lib/custom-dashboards/contract/config-v2";
import {
  CANVAS_FIELD_STYLES,
  CANVAS_MIXED_DATASET_PRESETS,
  type CanvasOptionKey,
  type CanvasPreset,
  canvasRoleAccepts,
  getCanvasPreset,
  type PresetId,
  type PresetRole,
  presetSupportsOption,
} from "@/lib/custom-dashboards/contract/visualization-v2";
import { newEditorId } from "@/lib/custom-dashboards/editor/draft";
import { compileScopedVisitAlignmentGraph } from "@/lib/custom-dashboards/query/canvas-card-schema";
import type {
  VISIT_EXPLORE_DIMENSIONS,
  VISIT_EXPLORE_METRICS,
} from "@/lib/edge/analytics/contract/operations/explore";

export type PresetVisual = Extract<
  DashboardCardV2["visualization"],
  { mode: "preset" }
>;
export type VisitMetric = (typeof VISIT_EXPLORE_METRICS)[number];
export type VisitDimension = (typeof VISIT_EXPLORE_DIMENSIONS)[number];
/** A field the editor can bind, from a read dataset or a planned query. */
export type BindableField = {
  readonly datasetId: string;
  readonly column: Pick<
    DatasetColumn,
    "id" | "label" | "type" | "role" | "semanticType"
  > &
    Partial<DatasetColumn>;
};

export const newVisual = (id: PresetId): PresetVisual => ({
  mode: "preset",
  presetId: id,
  presetVersion: 1,
  bindings: {},
  options: {},
  overrides: [],
});
/** Only the server-authorable signed-metric form enters this editor. */
export function scopedVisitDifference(card: PrivateCanvasPreviewCard) {
  const formula = card.transforms.at(-1);
  if (formula?.kind !== "formula" || !compileScopedVisitAlignmentGraph(card).ok)
    return null;
  const align = card.transforms.at(-2);
  const output = formula.params.outputs[0];
  return align?.kind === "align" && output ? { align, formula, output } : null;
}

export function withScopedVisitSecondSource(
  card: PrivateCanvasPreviewCard,
  source: DataSource,
): PrivateCanvasPreviewCard | null {
  const [left, right] = card.queries;
  if (
    !left ||
    left.source.type === "site" ||
    source.type === "site" ||
    samePrivateCanvasSource(left.source, source)
  )
    return null;
  const previous = scopedVisitDifference(card);
  if (previous && right) {
    const next = privateCanvasPreviewCardSchema.safeParse({
      ...card,
      queries: [left, { ...right, source }],
    });
    return next.success && scopedVisitDifference(next.data) ? next.data : null;
  }
  const oneSource = privateCanvasVisitProjectState(card);
  if (!oneSource || card.visualization.mode !== "preset") return null;
  const { project } = oneSource;
  const taken = new Set(
    [...card.queries, ...card.transforms].map((node) => node.id),
  );
  const fresh = (hint: string) => {
    const result = taken.has(hint) ? newEditorId(hint) : hint;
    taken.add(result);
    return result;
  };
  const second = fresh("second-views");
  const aligned = fresh("aligned-views");
  const difference = fresh("difference");
  const leftField = project?.as ?? "views";
  const rightField =
    leftField === "second-views" ? "second-views-total" : "second-views";
  const next = privateCanvasPreviewCardSchema.safeParse({
    ...card,
    queries: [left, { ...left, id: second, source }],
    transforms: [
      ...card.transforms,
      {
        id: aligned,
        kind: "align",
        inputs: [project?.id ?? left.id, second],
        params: {
          mode: "inner",
          broadcast: "right",
          keys: [],
          matchAbsent: "never",
          rightFields: [{ fieldId: "views", as: rightField }],
        },
      },
      {
        id: difference,
        kind: "formula",
        inputs: [aligned],
        params: {
          dialect: "expr-v1",
          outputs: [
            {
              fieldId: "views-difference",
              expression: "a - b",
              variables: [
                { name: "a", ref: { datasetId: aligned, fieldId: leftField } },
                { name: "b", ref: { datasetId: aligned, fieldId: rightField } },
              ],
            },
          ],
        },
      },
    ],
    visualization: {
      ...card.visualization,
      bindings: {
        value: [{ datasetId: difference, fieldId: "views-difference" }],
      },
    },
  });
  return next.success && scopedVisitDifference(next.data) ? next.data : null;
}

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

/**
 * Whether auto-binding may pick this column for the role: the compiler's
 * rule, and for category-like roles only real dimensions (a measure is a
 * legal but unlikely category, so it is offered, never chosen).
 */
export function isEligible(
  rule: PresetRole,
  column: BindableField["column"],
): boolean {
  if (!canvasRoleAccepts(rule.kind, column)) return false;
  if (rule.kind === "dimension") return column.role === "dimension";
  return true;
}

const sameRef = (a: ColumnRef, b: ColumnRef) =>
  a.datasetId === b.datasetId && a.fieldId === b.fieldId;

/** Semantic types each role is meant for, best first. */
const ROLE_SEMANTICS: Readonly<Record<string, readonly string[]>> = {
  time: ["time-bucket"],
  date: ["time-bucket"],
  location: ["country"],
  x: ["day-of-week"],
  y: ["hour-of-day"],
  cohort: ["cohort-start"],
  step: ["funnel-step"],
  bin: ["distribution-bin"],
  binX: ["distribution-bin"],
  binY: ["distribution-bin"],
};
const snake = (id: string) =>
  id.replace(/[A-Z]/g, (c) => "_" + c.toLowerCase());

/**
 * How well a field suits a role: a field named for the role (as statistics
 * are: `duration_q1` for q1, `duration_bin_x` for binX) first, then one of
 * the role's semantic type, then fields of the preferred dataset (the last
 * transform's output). Display labels never stand in for a category key.
 */
function roleScore(
  role: string,
  field: BindableField,
  preferDataset: string | undefined,
): number {
  const id = field.column.id;
  let score = 0;
  if (id === role) score += 100;
  else if (id.endsWith("_" + snake(role))) score += 90;
  const semantics = ROLE_SEMANTICS[role];
  const semantic = field.column.semanticType ?? "";
  if (semantics?.includes(semantic)) score += 50 - semantics.indexOf(semantic);
  if (semantic === "display-label") score -= 30;
  if (preferDataset && field.datasetId === preferDataset) score += 20;
  return score;
}

/** Roles drawn against one another, so their fields share a unit. */
const UNIT_PARTNERS: readonly (readonly string[])[] = [
  ["lower", "upper"],
  ["before", "after"],
  ["actual", "target"],
  ["value", "target"],
  ["q1", "median", "q3", "lower", "upper"],
];
const TREND_PRESETS = new Set(["line", "step", "area", "time-bar", "combo"]);
/** Charts that list their measures apart, whatever their units. */
const UNIT_FREE_PRESETS = new Set(["metric-list", "table", "pivot-table"]);

/** The dataset a single-query chart takes its fields from. */
function primaryDataset(
  preset: CanvasPreset,
  bindings: Readonly<Record<string, readonly ColumnRef[]>>,
  fields: readonly BindableField[],
  preferDataset: string | undefined,
): string | undefined {
  const required = Object.entries(preset.roles).filter(
    ([, rule]) => rule.min > 0,
  );
  for (const [role] of required) {
    const bound = bindings[role]?.[0];
    if (bound) return bound.datasetId;
  }
  const satisfied = (id: string) =>
    required.filter(
      ([, rule]) =>
        fields.filter(
          (field) => field.datasetId === id && isEligible(rule, field.column),
        ).length >= rule.min,
    ).length + (id === preferDataset ? 0.5 : 0);
  return [...new Set(fields.map((field) => field.datasetId))].sort(
    (a, b) => satisfied(b) - satisfied(a),
  )[0];
}

/**
 * Fills a preset's field roles from the available fields. Refs to fields a
 * fresh read no longer has are dropped first. `required` fills each role up
 * to its minimum only, so a field the user removed from an optional slot
 * stays removed; `all` also fills multi-field roles (values, hierarchy,
 * table columns) up to their maximum, for a chart that was just chosen.
 */
export function autoBindVisual(
  visual: PresetVisual,
  fields: readonly BindableField[],
  fill: "required" | "all",
  freshDatasets: readonly string[] = [],
  preferDataset?: string,
): PresetVisual {
  const preset = getCanvasPreset(visual.presetId);
  if (!preset) return visual;
  const has = (ref: ColumnRef) =>
    fields.some(
      (field) =>
        field.datasetId === ref.datasetId && field.column.id === ref.fieldId,
    );
  let changed = false;
  const bindings: Record<string, ColumnRef[]> = {};
  for (const [role, refs] of Object.entries(visual.bindings)) {
    const kept = refs.filter(
      (ref) => !freshDatasets.includes(ref.datasetId) || has(ref),
    );
    if (kept.length !== refs.length) changed = true;
    bindings[role] = kept;
  }
  const primary = CANVAS_MIXED_DATASET_PRESETS.has(preset.id)
    ? undefined
    : primaryDataset(preset, bindings, fields, preferDataset);
  if (primary && fill === "all")
    for (const [role, refs] of Object.entries(bindings)) {
      const kept = refs.filter((ref) => ref.datasetId === primary);
      if (kept.length !== refs.length) changed = true;
      bindings[role] = kept;
    }
  const candidates = primary
    ? fields.filter((field) => field.datasetId === primary)
    : fields;
  const unitOf = (ref: ColumnRef) =>
    fields.find(
      (field) =>
        field.datasetId === ref.datasetId && field.column.id === ref.fieldId,
    )?.column.unit ?? null;
  const used = () => Object.values(bindings).flat();
  const take = (role: string, rule: PresetRole, limit: number) => {
    const current = bindings[role] ?? [];
    const partners = UNIT_PARTNERS.filter((group) => group.includes(role))
      .flat()
      .filter((other) => other !== role)
      .flatMap((other) => bindings[other] ?? [])
      .map(unitOf);
    // A list filled past its minimum keeps to the units one scale can carry.
    const units =
      limit > rule.min &&
      rule.kind === "numeric" &&
      !UNIT_FREE_PRESETS.has(preset.id)
        ? TREND_PRESETS.has(preset.id)
          ? 2
          : 1
        : Number.POSITIVE_INFINITY;
    const ranked = candidates
      .map((field, index) => ({
        field,
        index,
        score:
          roleScore(role, field, preferDataset) +
          (partners.includes(field.column.unit ?? null) ? 15 : 0),
      }))
      .sort((a, b) => b.score - a.score || a.index - b.index)
      .map(({ field }) => field);
    for (const field of ranked) {
      if (current.length >= limit) break;
      const ref = { datasetId: field.datasetId, fieldId: field.column.id };
      if (!isEligible(rule, field.column)) continue;
      if (used().some((item) => sameRef(item, ref))) continue;
      const taken = new Set(current.map(unitOf));
      if (!taken.has(field.column.unit ?? null) && taken.size >= units)
        continue;
      current.push(ref);
      changed = true;
    }
    bindings[role] = current;
  };
  const roles = Object.entries(preset.roles);
  for (const [role, rule] of roles) take(role, rule, rule.min);
  if (fill === "all")
    for (const [role, rule] of roles)
      if (rule.max > 1 && rule.kind !== "any" && !rule.manual)
        take(role, rule, rule.max);
  // A distribution of a grouped query is drawn once per group.
  if (fill === "all" && preset.statistical)
    for (const [role, rule] of roles)
      if (role === "group" || role === "series") take(role, rule, 1);
  if (!changed) return visual;
  return {
    ...visual,
    bindings: Object.fromEntries(
      Object.entries(bindings).filter(([, refs]) => refs.length > 0),
    ),
  };
}

/** Required roles the fields cannot fill, for a chart that needs other data. */
export function missingRoles(
  preset: CanvasPreset,
  fields: readonly BindableField[],
): string[] {
  return Object.entries(preset.roles)
    .filter(
      ([, rule]) =>
        rule.min > 0 &&
        fields.filter((field) => isEligible(rule, field.column)).length <
          rule.min,
    )
    .map(([role]) => role);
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
