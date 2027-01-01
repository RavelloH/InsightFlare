import type { ColumnRef, DatasetColumn } from "@/lib/analytics/dataset";
import type { DashboardCardV2 } from "@/lib/custom-dashboards/contract/config-v2";
import {
  CANVAS_MIXED_DATASET_PRESETS,
  type CanvasPreset,
  canvasRoleAccepts,
  getCanvasPreset,
  type PresetRole,
} from "@/lib/custom-dashboards/contract/visualization-v2";

export type PresetVisual = Extract<
  DashboardCardV2["visualization"],
  { mode: "preset" }
>;
/** A field the editor can bind, from a read dataset or a planned query. */
export type BindableField = {
  readonly datasetId: string;
  readonly column: Pick<
    DatasetColumn,
    "id" | "label" | "type" | "role" | "semanticType"
  > &
    Partial<DatasetColumn>;
};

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
  rank: ["rank"],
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
