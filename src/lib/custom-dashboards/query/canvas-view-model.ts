import {
  canvasNumericValue,
  convertCanvasNumeric,
  parseCanvasNumeric,
  resolveCanvasUnit,
} from "@/lib/analytics/canvas-units";
import {
  type ColumnRef,
  createDatasetKey,
  type DatasetColumn,
  type DatasetInterval,
  type DatasetRow,
  type DatasetValue,
  MISSING_DATASET_VALUE,
  readDatasetValue,
  type TypedDataset,
} from "@/lib/analytics/dataset";
import type { CardSize } from "@/lib/custom-dashboards/contract/sizes";
import {
  type CanvasNativeSpecProjection,
  canvasRenderVisual,
  compileCanvasVisualization,
  getCanvasPreset,
  type PresetId,
  projectNativeCanvasSpec,
  type RenderFamily,
  type VisualIssue,
  type VisualizationV2,
} from "@/lib/custom-dashboards/contract/visualization-v2";
import {
  durationFormat,
  intlLocale,
  shortDateTime,
} from "@/lib/dashboard/format";
import type { Locale } from "@/lib/i18n/config";

export interface CanvasBoundField {
  readonly ref: ColumnRef;
  readonly column: DatasetColumn;
  readonly dataset: TypedDataset;
}

/** Hours a transform filled or grouped show their offset, in the zone of the
 * read rather than the browser's. */
export function formatDerivedHourInstant(
  field: CanvasBoundField | undefined,
  locale: Locale,
  instant: number,
) {
  const timeZone = field?.dataset.metadata.window?.timeZone;
  const derivedTime =
    field?.column.semanticType === "time-bucket-start" &&
    (field.dataset.metadata.zeroFill?.kind === "stored-visit-absence" ||
      field.dataset.metadata.timeResample?.kind ===
        "stored-visit-hour-to-local-day");
  return timeZone && derivedTime
    ? shortDateTime(locale, instant, timeZone, { timeZoneName: "shortOffset" })
    : undefined;
}

export interface CanvasViewModel {
  readonly visual: VisualizationV2;
  readonly family: RenderFamily;
  readonly presetId: PresetId | null;
  readonly roles: Readonly<Record<string, readonly CanvasBoundField[]>>;
  /**
   * The reference-period fields, position for position with `roles`: a
   * binding without reference data leaves its place empty.
   */
  readonly referenceRoles: Readonly<
    Record<string, readonly (CanvasBoundField | undefined)[]>
  >;
  readonly datasets: readonly TypedDataset[];
  readonly reference: readonly TypedDataset[];
  readonly issues: readonly VisualIssue[];
  readonly partial: boolean;
  readonly approximate: boolean;
  readonly precisionUnknown: boolean;
  readonly mock: boolean;
  readonly contentText?: string;
}

export function boundCanvasField(
  datasets: readonly TypedDataset[],
  ref: ColumnRef,
): CanvasBoundField | undefined {
  const dataset = datasets.find(({ id }) => id === ref.datasetId);
  const column = dataset?.columns.find(({ id }) => id === ref.fieldId);
  return dataset && column ? { ref, column, dataset } : undefined;
}

type CanvasRoleBindings = Readonly<Record<string, readonly ColumnRef[]>>;
function resolveRoles(
  bindings: CanvasRoleBindings,
  datasets: readonly TypedDataset[],
): Readonly<Record<string, readonly CanvasBoundField[]>> {
  return Object.fromEntries(
    Object.entries(bindings).map(([role, refs]) => [
      role,
      refs.flatMap((ref) => {
        const field = boundCanvasField(datasets, ref);
        return field ? [field] : [];
      }),
    ]),
  );
}

/** The server's category rows per period. */
const CATEGORY_HEAD_ROWS = 20;

/**
 * A fixed report reads more categories for the previous period, to find where
 * the current ones ranked then. Only those and the previous top rows are
 * kept, so its totals and "Other" cover what the current period's do.
 */
function trimReference(
  datasets: readonly TypedDataset[],
  reference: readonly TypedDataset[],
): readonly TypedDataset[] {
  return reference.map((dataset) => {
    const current = datasets.find(({ id }) => id === dataset.id);
    if (!current?.metadata.categoryShare) return dataset;
    if (dataset.rows.length <= CATEGORY_HEAD_ROWS) return dataset;
    const keys = new Set(current.rows.map(({ key }) => createDatasetKey(key)));
    return {
      ...dataset,
      rows: dataset.rows.filter(
        ({ key }, index) =>
          index < CATEGORY_HEAD_ROWS || keys.has(createDatasetKey(key)),
      ),
    };
  });
}

/** One slot per field in `roles`, matched to the reference by its binding. */
function resolveReferenceRoles(
  roles: Readonly<Record<string, readonly CanvasBoundField[]>>,
  reference: readonly TypedDataset[],
): CanvasViewModel["referenceRoles"] {
  return Object.fromEntries(
    Object.entries(roles).map(([role, fields]) => [
      role,
      fields.map(({ ref }) => boundCanvasField(reference, ref)),
    ]),
  );
}

/**
 * The reference fields as a role map, to read the previous period by the same
 * rules as the current one. A role with a gap is left out whole, so fields
 * never move to another's place.
 */
export function completeReferenceRoles(
  model: Pick<CanvasViewModel, "referenceRoles">,
): CanvasViewModel["roles"] {
  return Object.fromEntries(
    Object.entries(model.referenceRoles).map(([role, fields]) => [
      role,
      fields.every((field): field is CanvasBoundField => field !== undefined)
        ? fields
        : [],
    ]),
  );
}

/** Native families use the same checked binding projection as save/dry-run. */
export function canvasNativeSpecProjection(
  visual: Extract<VisualizationV2, { mode: "spec" }>,
  datasets: readonly TypedDataset[],
): CanvasNativeSpecProjection | null {
  return projectNativeCanvasSpec(
    visual,
    (ref) => boundCanvasField(datasets, ref)?.column,
  );
}

type NumberCell = {
  readonly value: number;
  readonly approximated: boolean;
};

/** Convert for geometry only; format the original value in labels/tables. */
export function canvasNumber(
  cell: DatasetValue,
  field: DatasetColumn,
): NumberCell | null {
  if (cell.kind !== "value") return null;
  if (typeof cell.value === "number")
    return Number.isFinite(cell.value)
      ? {
          value: cell.value,
          approximated:
            field.type === "integer" && !Number.isSafeInteger(cell.value),
        }
      : null;
  if (
    typeof cell.value !== "string" ||
    !["decimal", "integer", "number"].includes(field.type) ||
    !/^-?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(cell.value)
  )
    return null;
  const value = Number(cell.value);
  if (
    !Number.isFinite(value) ||
    (value === 0 && /[1-9]/.test(cell.value.split(/[eE]/)[0] ?? ""))
  )
    return null;
  const safeIntegerText =
    /^-?\d+$/.test(cell.value) && Number.isSafeInteger(value);
  return { value, approximated: !safeIntegerText };
}

export function canvasFieldValue(
  field: CanvasBoundField | undefined,
  row: DatasetRow | undefined,
): DatasetValue {
  return field && row
    ? readDatasetValue(row, field.ref.fieldId)
    : MISSING_DATASET_VALUE;
}

/**
 * The value a row shows for a field. A fixed report keys each row by a
 * canonical value and names it in its display-label column (a site's id by
 * its name, an event's key by its readable name), as the analysis pages
 * show it; the key stays the value to filter and align by. Anything else
 * shows its own value.
 */
export function canvasShownValue(
  field: CanvasBoundField | undefined,
  row: DatasetRow | undefined,
): DatasetValue {
  const cell = canvasFieldValue(field, row);
  if (!field || !row || field.column.role !== "dimension") return cell;
  const { columns } = field.dataset;
  const named = columns.find(
    ({ semanticType }) => semanticType === "display-label",
  );
  const keys = columns.filter(
    (column) => column.role === "dimension" && column !== named,
  );
  if (!named || keys.length !== 1 || keys[0]!.id !== field.column.id)
    return cell;
  const label = readDatasetValue(row, named.id);
  return label.kind === "value" && typeof label.value === "string"
    ? label
    : cell;
}

export function canvasScalar(
  field: CanvasBoundField | undefined,
): DatasetValue {
  if (!field) return MISSING_DATASET_VALUE;
  const { dataset } = field;
  if (dataset.totals && Object.hasOwn(dataset.totals, field.ref.fieldId))
    return dataset.totals[field.ref.fieldId] ?? MISSING_DATASET_VALUE;
  return dataset.rows.length === 1
    ? canvasFieldValue(field, dataset.rows[0])
    : MISSING_DATASET_VALUE;
}

export function canvasInterval(cell: DatasetValue): DatasetInterval | null {
  return cell.kind === "value" && typeof cell.value === "object"
    ? cell.value
    : null;
}

export function formatCanvasCell(
  cell: DatasetValue,
  locale: string,
  field?: DatasetColumn,
): string {
  if (cell.kind === "missing") return "—";
  if (cell.kind === "null") return "∅";
  if (typeof cell.value === "object") {
    const { lower, upper, upperInclusive } = cell.value;
    return `[${lower}, ${upper}${upperInclusive ? "]" : ")"}`;
  }
  if (typeof cell.value === "boolean") return String(cell.value);
  if (typeof cell.value === "string") return cell.value;
  if (field?.type === "instant" && Number.isFinite(cell.value)) {
    const date = new Date(cell.value);
    if (!Number.isNaN(date.getTime()))
      return new Intl.DateTimeFormat(locale, {
        month: "short",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit",
        timeZone: "UTC",
      }).format(date);
  }
  return new Intl.NumberFormat(locale, { maximumFractionDigits: 12 }).format(
    cell.value,
  );
}

export function sameCanvasDataset(
  fields: readonly (CanvasBoundField | undefined)[],
): TypedDataset | undefined {
  const defined = fields.flatMap((field) => (field ? [field] : []));
  const first = defined[0]?.dataset;
  return first && defined.every(({ dataset }) => dataset === first)
    ? first
    : undefined;
}

function exactNonnegativeInteger(cell: DatasetValue): bigint | null {
  if (cell.kind !== "value") return null;
  if (typeof cell.value === "number")
    return cell.value >= 0 && Number.isSafeInteger(cell.value)
      ? BigInt(cell.value)
      : null;
  return typeof cell.value === "string" &&
    /^(0|[1-9][0-9]{0,127})$/.test(cell.value)
    ? BigInt(cell.value)
    : null;
}

/**
 * What a share chart divides by. A ranked breakdown that knows its whole
 * (every view of the site, every member site) is drawn against it, and the
 * part its rows do not cover is the rest; otherwise the rows are the whole.
 * Null when the rows cannot be drawn as shares at all.
 */
export function canvasShareWhole(
  field: CanvasBoundField,
  returned: number,
): {
  readonly whole: number;
  readonly rest: number;
  readonly unlisted: boolean;
} | null {
  const share = field.dataset.metadata.categoryShare;
  if (!share && !hasCanvasCompletePartition(field)) return null;
  const whole =
    share && share.basis !== "returned-counts" && share.denominator > returned
      ? share.denominator
      : returned;
  return {
    whole,
    rest: whole - returned,
    // Every view of a site includes views no category names.
    unlisted: share?.basis === "all-views",
  };
}

/**
 * The same for the previous period. A native comparison reads the whole
 * reference without stating a total, so its rows are the whole unless it says
 * it was cut.
 */
export function canvasPreviousShareWhole(
  field: CanvasBoundField,
  returned: number,
): ReturnType<typeof canvasShareWhole> {
  const share = canvasShareWhole(field, returned);
  if (share) return share;
  const { truncated, completeness } = field.dataset.metadata;
  return truncated || completeness === "partial"
    ? null
    : { whole: returned, rest: 0, unlisted: false };
}

export function hasCanvasCompletePartition(field: CanvasBoundField): boolean {
  const { dataset, column } = field;
  const {
    additivePartitionFields,
    totalBasis,
    precision,
    completeness,
    truncated,
    cursor,
  } = dataset.metadata;
  if (
    column.additivity !== "additive" ||
    completeness !== "complete" ||
    precision !== "exact" ||
    truncated ||
    cursor ||
    (totalBasis !== "independent-query" &&
      totalBasis !== "scalar" &&
      !(
        totalBasis === "computed" &&
        additivePartitionFields?.includes(column.id)
      ))
  )
    return false;
  if (!dataset.totals || !Object.hasOwn(dataset.totals, column.id))
    return false;
  const totalCell = dataset.totals[column.id] ?? MISSING_DATASET_VALUE;
  const nativeTotal = exactNonnegativeInteger(totalCell);
  if (totalBasis === "computed" && nativeTotal === null) return false;
  const total = canvasNumber(totalCell, column);
  if (nativeTotal === null && (!total || total.approximated || total.value < 0))
    return false;
  let sum = 0;
  let exact = 0n;
  const keys = new Set<string>();
  for (const row of dataset.rows) {
    const key = createDatasetKey(row.key);
    if (keys.has(key)) return false;
    keys.add(key);
    const cell = canvasFieldValue(field, row);
    if (nativeTotal !== null) {
      const integer = exactNonnegativeInteger(cell);
      if (integer === null) return false;
      exact += integer;
    } else {
      const numeric = canvasNumber(cell, column);
      if (!numeric || numeric.approximated || numeric.value < 0) return false;
      sum += numeric.value;
    }
  }
  return nativeTotal !== null
    ? exact === nativeTotal
    : Boolean(
        total &&
        Number.isFinite(sum) &&
        Math.abs(sum - total.value) <=
          Math.max(1, Math.abs(total.value)) * Number.EPSILON * 4,
      );
}

export function canvasFieldExtent(
  field: CanvasBoundField,
): readonly [number, number] | undefined {
  let min = Number.POSITIVE_INFINITY;
  let max = Number.NEGATIVE_INFINITY;
  for (const row of field.dataset.rows) {
    const number = canvasNumber(canvasFieldValue(field, row), field.column);
    if (!number) continue;
    min = Math.min(min, number.value);
    max = Math.max(max, number.value);
  }
  return Number.isFinite(min) && Number.isFinite(max) ? [min, max] : undefined;
}

/**
 * The chart without fields of optional roles whose query returned nothing,
 * so a figure still shows when, say, its trend could not be read.
 */
function withoutUnreadOptionalFields(
  visual: VisualizationV2,
  datasets: readonly TypedDataset[],
): VisualizationV2 {
  if (visual.mode !== "preset" || !datasets.length) return visual;
  const roles = getCanvasPreset(visual.presetId)?.roles;
  if (!roles) return visual;
  const read = new Set(datasets.map(({ id }) => id));
  let changed = false;
  const bindings = Object.fromEntries(
    Object.entries(visual.bindings).map(([role, refs]) => {
      if ((roles as Record<string, { min: number }>)[role]?.min !== 0)
        return [role, refs];
      const kept = refs.filter((ref) => read.has(ref.datasetId));
      if (kept.length !== refs.length) changed = true;
      return [role, kept];
    }),
  );
  return changed ? { ...visual, bindings } : visual;
}

/** Names given in the editor replace the columns' own, wherever one shows. */
function withAuthoredLabels(
  datasets: readonly TypedDataset[],
  visual: VisualizationV2,
): readonly TypedDataset[] {
  return datasets.map((dataset) => {
    const labels = new Map(
      visual.overrides.flatMap(({ ref, style }) =>
        ref.datasetId === dataset.id && style.label
          ? [[ref.fieldId, style.label] as const]
          : [],
      ),
    );
    if (!labels.size) return dataset;
    return {
      ...dataset,
      columns: dataset.columns.map((column) => ({
        ...column,
        label: labels.get(column.id) ?? column.label,
      })),
    };
  });
}

/** The roles that name a chart's categories: one row is drawn for each. */
const CATEGORY_ROLES: Partial<Record<PresetId, readonly string[]>> = {
  "category-bar": ["category", "series"],
  dumbbell: ["category"],
  slope: ["category"],
  lollipop: ["category"],
  "diverging-bar": ["category"],
  "range-bar": ["category"],
  waterfall: ["order"],
  pareto: ["category"],
  radar: ["dimension", "series"],
  pie: ["category"],
  donut: ["category"],
  "ratio-bar": ["category"],
  waffle: ["category"],
  treemap: ["hierarchy"],
  sunburst: ["hierarchy"],
  icicle: ["hierarchy"],
  mosaic: ["categoryX", "categoryY"],
  heatmap: ["x", "y"],
  "bubble-matrix": ["x", "y"],
  "geo-map": ["location"],
  "pivot-table": ["rows", "columns"],
};

function sumCells(cells: readonly DatasetValue[]): DatasetValue {
  const values = cells.flatMap((cell) =>
    cell.kind === "value" && typeof cell.value !== "object" ? [cell.value] : [],
  );
  if (!values.length) return cells[0] ?? MISSING_DATASET_VALUE;
  if (
    values.every((value) =>
      typeof value === "number"
        ? Number.isSafeInteger(value)
        : typeof value === "string" && /^-?\d+$/.test(value),
    )
  ) {
    const total = values.reduce<bigint>(
      (sum, value) => sum + BigInt(value as number | string),
      0n,
    );
    const number = Number(total);
    return {
      kind: "value",
      value: Number.isSafeInteger(number) ? number : String(total),
    };
  }
  return {
    kind: "value",
    value: values.reduce<number>((sum, value) => sum + Number(value), 0),
  };
}

/** The column by which a split marks the row that adds up the smaller groups. */
export const REMAINDER_COLUMN = "canvas-other";

/**
 * A query grouped by more dimensions than the chart shows repeats its
 * categories, so sums are added up over the ones left out. Null when the
 * repeated rows cannot be added up.
 */
function groupByCategories(
  dataset: TypedDataset,
  categories: readonly ColumnRef[],
  bound: readonly ColumnRef[],
): TypedDataset | null {
  if (dataset.kind !== "table") return dataset;
  const has = (refs: readonly ColumnRef[], id: string) =>
    refs.some((ref) => ref.datasetId === dataset.id && ref.fieldId === id);
  const names = dataset.columns
    .map(({ id }) => id)
    .filter((id) => has(categories, id));
  if (!names.length) return dataset;
  const groups = new Map<string, DatasetRow[]>();
  for (const row of dataset.rows) {
    const key = createDatasetKey(names.map((id) => readDatasetValue(row, id)));
    const group = groups.get(key);
    if (group) group.push(row);
    else groups.set(key, [row]);
  }
  if (groups.size === dataset.rows.length) return dataset;
  const summed = (column: DatasetColumn) =>
    column.role === "measure" && column.additivity === "additive";
  const { completeness, truncated, cursor } = dataset.metadata;
  if (
    completeness !== "complete" ||
    truncated ||
    cursor ||
    dataset.columns.some(
      (column) =>
        column.role === "measure" && !summed(column) && has(bound, column.id),
    )
  )
    return null;
  const repeated = [...groups.values()];
  const columns = dataset.columns.filter(
    (column) =>
      names.includes(column.id) ||
      summed(column) ||
      column.id === REMAINDER_COLUMN ||
      repeated.every((rows) => {
        const same = createDatasetKey([readDatasetValue(rows[0]!, column.id)]);
        return rows.every(
          (row) =>
            createDatasetKey([readDatasetValue(row, column.id)]) === same,
        );
      }),
  );
  return {
    ...dataset,
    columns,
    rows: repeated.map((rows) => ({
      key: names.map((id) => readDatasetValue(rows[0]!, id)),
      values: Object.fromEntries(
        columns.map((column) => [
          column.id,
          summed(column)
            ? sumCells(rows.map((row) => readDatasetValue(row, column.id)))
            : column.id === REMAINDER_COLUMN
              ? remainderOf(rows)
              : readDatasetValue(rows[0]!, column.id),
        ]),
      ),
    })),
  };
}

/** Rows added up hold the smaller groups as soon as one of them does. */
function remainderOf(rows: readonly DatasetRow[]) {
  const cells = rows.map((row) => readDatasetValue(row, REMAINDER_COLUMN));
  return (
    cells.find((cell) => cell.kind === "value" && cell.value === true) ??
    cells[0]!
  );
}

/** Shares are drawn over a ranked breakdown's own whole, when it has one. */
function sharePreset(visual: VisualizationV2) {
  return (
    visual.mode === "preset" &&
    [
      "pie",
      "donut",
      "ratio-bar",
      "waffle",
      "pareto",
      "treemap",
      "sunburst",
      "icicle",
    ].includes(visual.presetId)
  );
}

export function buildCanvasViewModel(
  stored: VisualizationV2,
  read: readonly TypedDataset[],
  fetched: readonly TypedDataset[],
  size: CardSize,
): CanvasViewModel {
  let datasets = withAuthoredLabels(read, stored);
  let reference = trimReference(datasets, withAuthoredLabels(fetched, stored));
  // Compile against the chart as saved (its own roles, sizes and options);
  // render the form it is of (step as a line, violin as a density...).
  const saved = withoutUnreadOptionalFields(stored, datasets);
  const visual = canvasRenderVisual(saved);
  const issues: VisualIssue[] = [];
  const categoryRoles =
    saved.mode === "preset" ? CATEGORY_ROLES[saved.presetId as PresetId] : null;
  if (saved.mode === "preset" && categoryRoles) {
    const bound = Object.values(saved.bindings).flat();
    // Each query a chart reads names its categories by the same field.
    const categories = categoryRoles
      .flatMap((role) => saved.bindings[role] ?? [])
      .flatMap(({ fieldId }) =>
        bound.map(({ datasetId }) => ({ datasetId, fieldId })),
      );
    const group = (dataset: TypedDataset) =>
      groupByCategories(dataset, categories, bound);
    datasets = datasets.map((dataset) => {
      const grouped = group(dataset);
      if (grouped) return grouped;
      issues.push({
        path: ["bindings", categoryRoles[0]!],
        code: "UNGROUPED_DIMENSION",
        suggestion: "Group the query by the dimensions the chart shows.",
      });
      return dataset;
    });
    reference = reference.flatMap((dataset) => group(dataset) ?? []);
  }
  const resolve = (ref: ColumnRef) => {
    const field = boundCanvasField(datasets, ref);
    return (
      field && {
        ...field.column,
        grain: field.dataset.metadata.grain,
        timeZone: field.dataset.metadata.window?.timeZone,
        extent: canvasFieldExtent(field),
        ...(sharePreset(visual) &&
        field.column.role === "measure" &&
        field.dataset.metadata.categoryShare
          ? { additivity: "additive", completePartition: true }
          : {
              // No rows leaves nothing to partition, so the card reads as empty rather than mis-bound.
              completePartition:
                !field.dataset.rows.length || hasCanvasCompletePartition(field),
            }),
      }
    );
  };
  const check = compileCanvasVisualization(
    saved,
    size,
    resolve,
    (id) => datasets.find((dataset) => dataset.id === id)?.kind,
  );
  if (!check.ok) issues.push(...check.issues);
  const project =
    visual.mode === "spec" &&
    !["cartesian", "funnel", "cohort"].includes(visual.coordinate)
      ? canvasNativeSpecProjection(visual, datasets)
      : null;
  const bindings =
    visual.mode === "preset" ? visual.bindings : (project?.bindings ?? {});
  const roles = resolveRoles(bindings, datasets);
  const ids = new Set<string>();
  // Synthetic native specs such as tables bind actual roles via their projected fields.
  for (const refs of Object.values(bindings))
    for (const ref of refs) ids.add(ref.datasetId);
  if (visual.mode === "spec") {
    for (const layer of visual.layers)
      for (const ref of Object.values(layer.channels))
        if (ref) ids.add(ref.datasetId);
    if (visual.specialized) ids.add(visual.specialized.datasetId);
    if (visual.composition.kind === "facet")
      ids.add(visual.composition.by.datasetId);
  }
  const selected = [...datasets, ...reference].filter((dataset) =>
    ids.has(dataset.id),
  );
  const approxGeometry = Object.values(roles)
    .flat()
    .some(
      (field) =>
        field.dataset.rows.some(
          (row) =>
            canvasNumber(canvasFieldValue(field, row), field.column)
              ?.approximated,
        ) || canvasNumber(canvasScalar(field), field.column)?.approximated,
    );
  return {
    visual,
    family: check.ok
      ? check.runtime.family
      : visual.mode === "spec"
        ? visual.coordinate
        : "content",
    presetId:
      visual.mode === "preset" ? visual.presetId : (project?.presetId ?? null),
    roles,
    referenceRoles: resolveReferenceRoles(roles, reference),
    contentText: project?.text,
    datasets,
    reference,
    issues,
    partial: selected.some((dataset) => {
      const { truncated, completeness, cursor } = dataset.metadata;
      return (
        truncated ||
        Boolean(cursor) ||
        completeness === "partial" ||
        // A period before is never proven complete, only known to be cut.
        (completeness !== "complete" && !reference.includes(dataset))
      );
    }),
    approximate:
      approxGeometry ||
      selected.some(({ metadata }) => metadata.precision === "approximate"),
    precisionUnknown: selected.some(
      ({ metadata }) => metadata.precision === "unknown",
    ),
    mock: selected.some(({ metadata }) => metadata.provenance === "mock"),
  };
}

export function canvasFieldOverride(
  field: CanvasBoundField,
  visual: VisualizationV2,
) {
  return visual.overrides.find(
    ({ ref }) =>
      ref.datasetId === field.ref.datasetId &&
      ref.fieldId === field.ref.fieldId,
  )?.style;
}

/** A duration rendered as a plain number needs its unit in the caption.
 * A converted display unit is already suffixed by formatCanvasFieldCell. */
export function durationValueHasUnit(
  field: CanvasBoundField,
  visual?: VisualizationV2,
) {
  const unit = field.column.unit;
  if (resolveCanvasUnit(unit)?.dimension !== "duration") return false;
  const style = visual && canvasFieldOverride(field, visual);
  return (
    !style?.format ||
    style.format === "auto" ||
    style.format === "duration" ||
    (style.displayUnit !== unit &&
      resolveCanvasUnit(style.displayUnit ?? null)?.dimension === "duration")
  );
}

/** Pass the decimal string itself: ECMA-402 uses its exact mathematical value. */
function formatCanvasNumericText(
  locale: Locale,
  value: string | number,
  options: Intl.NumberFormatOptions,
): string {
  const format = new Intl.NumberFormat(intlLocale(locale), options).format as (
    value: string | number,
  ) => string;
  return format(value);
}

/** Means of raw measurements (durations, token counts) are never exact, so
 * twelve fraction digits only add noise. Exact sums and counts keep theirs. */
export function isAveragedColumn(column: DatasetColumn): boolean {
  return /^(?:result:)?(?:avg|mean|median)$/.test(column.aggregation ?? "");
}

/** Formatter changes display, never field units or the underlying numeric values. */
export function formatCanvasFieldCell(
  cell: DatasetValue,
  locale: Locale,
  field: CanvasBoundField,
  visual: VisualizationV2,
  density: "normal" | "compact" = "normal",
): string {
  if (cell.kind !== "value")
    return formatCanvasCell(cell, locale, field.column);
  const { column } = field;
  if (
    column.type === "interval" &&
    (column.unit ||
      canvasFieldOverride(field, visual)?.format === "duration") &&
    typeof cell.value === "object"
  ) {
    const numeric = {
      ...field,
      column: { ...column, type: "decimal" as const },
    };
    const end = (value: number) =>
      formatCanvasFieldCell(
        { kind: "value", value },
        locale,
        numeric,
        visual,
        density,
      );
    const { lower, upper, upperInclusive } = cell.value;
    return `[${end(lower)}, ${end(upper)}${upperInclusive ? "]" : ")"}`;
  }
  if (
    column.type === "instant" &&
    typeof cell.value === "number" &&
    !Number.isNaN(new Date(cell.value).getTime())
  )
    return (
      formatDerivedHourInstant(field, locale, cell.value) ??
      new Intl.DateTimeFormat(intlLocale(locale), {
        month: "short",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit",
        timeZone: field.dataset.metadata.window?.timeZone ?? "UTC",
      }).format(cell.value)
    );
  if (
    (typeof cell.value !== "number" && typeof cell.value !== "string") ||
    (column.type !== "integer" &&
      column.type !== "number" &&
      column.type !== "decimal")
  )
    return formatCanvasCell(cell, locale, column);
  const style = canvasFieldOverride(field, visual);
  let value = cell.value;
  let displayUnit = column.unit;
  const numeric = parseCanvasNumeric(value);
  if (!numeric.ok && typeof value === "string")
    return formatCanvasCell(cell, locale, column);
  const from = resolveCanvasUnit(column.unit);
  const targetUnit =
    style?.displayUnit ??
    (column.unit?.startsWith("currency-minor:") && from
      ? from.dimension
      : undefined);
  const target = resolveCanvasUnit(targetUnit ?? null);
  if (
    numeric.ok &&
    from &&
    target &&
    targetUnit &&
    targetUnit !== column.unit
  ) {
    const converted = convertCanvasNumeric(numeric.value, from, target);
    if (converted.ok) {
      value = canvasNumericValue(converted.value);
      displayUnit = targetUnit;
    }
  }
  const mode = style?.format;
  const decimals = style?.decimals;
  const currency = /^(?:currency:)?([A-Z]{3})$/.exec(displayUnit ?? "")?.[1];
  const isCurrency =
    !!currency &&
    resolveCanvasUnit(displayUnit)?.dimension === "currency:" + currency;
  if (
    mode === "percent" ||
    (mode === undefined &&
      (resolveCanvasUnit(displayUnit)?.id === "ratio" ||
        resolveCanvasUnit(displayUnit)?.id === "percent"))
  ) {
    const resolvedDisplay = resolveCanvasUnit(displayUnit);
    const ratioUnit = resolveCanvasUnit("ratio");
    const parsed = parseCanvasNumeric(value);
    const ratio =
      parsed.ok && resolvedDisplay?.id === "percent" && ratioUnit
        ? convertCanvasNumeric(parsed.value, resolvedDisplay, ratioUnit)
        : null;
    return formatCanvasNumericText(
      locale,
      ratio?.ok ? canvasNumericValue(ratio.value) : value,
      {
        style: "percent",
        maximumFractionDigits: decimals ?? 1,
      },
    );
  }
  if (
    mode === "duration" ||
    ((mode === undefined || mode === "auto") &&
      resolveCanvasUnit(displayUnit)?.dimension === "duration")
  ) {
    const unit = resolveCanvasUnit(displayUnit);
    if (unit?.dimension === "duration" && displayUnit !== "ms") {
      return (
        formatCanvasNumericText(locale, value, {
          maximumFractionDigits: decimals ?? 2,
        }) +
        " " +
        displayUnit
      );
    }
    const milliseconds = Number(value);
    // Seconds by the thousand say little. Decimals were asked for as such.
    if (decimals === undefined && Math.abs(milliseconds) >= 3_600_000)
      return (
        (milliseconds < 0 ? "-" : "") +
        durationFormat(locale, Math.abs(milliseconds))
      );
    const magnitude = /^-?(\d+)/.exec(String(value))?.[1]?.replace(/^0+/, "");
    if (magnitude && magnitude.length >= 4) {
      const source = parseCanvasNumeric(value);
      const seconds = source.ok
        ? convertCanvasNumeric(
            source.value,
            resolveCanvasUnit("ms")!,
            resolveCanvasUnit("s")!,
          )
        : source;
      if (seconds.ok)
        return formatCanvasNumericText(
          locale,
          canvasNumericValue(seconds.value),
          {
            style: "unit",
            unit: "second",
            maximumFractionDigits: decimals ?? 2,
            ...(density === "compact" ? { notation: "compact" } : {}),
          },
        );
    }
    return formatCanvasNumericText(locale, value, {
      style: "unit",
      unit: "millisecond",
      maximumFractionDigits: decimals ?? 2,
    });
  }
  const unitSuffix =
    !isCurrency &&
    displayUnit &&
    (displayUnit !== column.unit || /^currency-minor:/.test(displayUnit))
      ? " " + displayUnit
      : "";
  const options: Intl.NumberFormatOptions = isCurrency
    ? { style: "currency", currency, currencyDisplay: "code" }
    : {};
  if (mode === "integer") options.maximumFractionDigits = 0;
  else if (mode === "decimal") options.maximumFractionDigits = decimals ?? 2;
  else if (decimals !== undefined) options.maximumFractionDigits = decimals;
  else if (!isCurrency || mode === "full")
    options.maximumFractionDigits =
      mode === "full" ? 18 : isAveragedColumn(column) ? 2 : 12;
  if (mode === "compact") {
    options.notation = "compact";
    options.maximumFractionDigits = decimals ?? 2;
  }
  const full = formatCanvasNumericText(locale, value, options) + unitSuffix;
  if (density !== "compact" || mode !== undefined || full.length <= 11)
    return full;
  return (
    formatCanvasNumericText(locale, value, {
      ...options,
      notation: "compact",
      minimumFractionDigits: 0,
      maximumFractionDigits: decimals ?? 2,
    }) + unitSuffix
  );
}

/** Units that only say what kind of number a field holds. */
const UNWRITTEN_UNITS: ReadonlySet<string> = new Set([
  "count",
  "decimal",
  "ratio",
]);

/** A field's unit as text for a reader, if it has one worth writing. */
export function canvasUnitText(unit: string | null): string | undefined {
  return unit && !UNWRITTEN_UNITS.has(unit) ? unit : undefined;
}

export function canvasRawNumericLabel(
  cell: DatasetValue,
  field: CanvasBoundField,
): string | undefined {
  if (
    cell.kind !== "value" ||
    !["number", "integer", "decimal"].includes(field.column.type) ||
    (typeof cell.value !== "number" && typeof cell.value !== "string")
  )
    return undefined;
  const unit = canvasUnitText(field.column.unit);
  return String(cell.value) + (unit ? " " + unit : "");
}
