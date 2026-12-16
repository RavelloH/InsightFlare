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
  compileCanvasVisualization,
  type PresetId,
  type RenderFamily,
  type VisualIssue,
  type VisualizationV2,
} from "@/lib/custom-dashboards/contract/visualization-v2";
import {
  durationFormat,
  intlLocale,
  numberFormat,
  percentFormatWithOneDecimal,
} from "@/lib/dashboard/format";
import type { Locale } from "@/lib/i18n/config";

export interface CanvasBoundField {
  readonly ref: ColumnRef;
  readonly column: DatasetColumn;
  readonly dataset: TypedDataset;
}

export interface CanvasViewModel {
  readonly visual: VisualizationV2;
  readonly family: RenderFamily;
  readonly presetId: PresetId | null;
  readonly roles: Readonly<Record<string, readonly CanvasBoundField[]>>;
  readonly referenceRoles: Readonly<
    Record<string, readonly CanvasBoundField[]>
  >;
  readonly datasets: readonly TypedDataset[];
  readonly reference: readonly TypedDataset[];
  readonly issues: readonly VisualIssue[];
  readonly partial: boolean;
  readonly approximate: boolean;
  readonly precisionUnknown: boolean;
  readonly mock: boolean;
  readonly legacy: boolean;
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
type NativeSpecProjection = {
  readonly presetId: PresetId;
  readonly bindings: CanvasRoleBindings;
  readonly text?: string;
};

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

function spanRef(...fields: readonly (ColumnRef | undefined)[]): ColumnRef[] {
  return fields.flatMap((field) => (field ? [field] : []));
}

/**
 * Non-Cartesian marks are intentionally bounded. Project concrete built-in
 * forms into the very same presets; presetHint cannot change these semantics.
 */
export function canvasNativeSpecProjection(
  visual: Extract<VisualizationV2, { mode: "spec" }>,
  datasets: readonly TypedDataset[],
): NativeSpecProjection | null {
  if (visual.composition.kind !== "single" || visual.scales.length) return null;
  const layers = visual.layers;
  if (visual.coordinate === "table") {
    const columns = visual.overrides.map(({ ref }) =>
      boundCanvasField(datasets, ref),
    );
    if (
      layers.length ||
      !columns.length ||
      columns.some((f) => !f) ||
      !sameCanvasDataset(columns)
    )
      return null;
    return {
      presetId: "table",
      bindings: {
        dimensions: columns.flatMap((field) =>
          field?.column.role === "dimension" ? [field.ref] : [],
        ),
        measures: columns.flatMap((field) =>
          field?.column.role === "measure" ? [field.ref] : [],
        ),
      },
    };
  }
  if (visual.coordinate === "metric") {
    if (
      layers.length < 1 ||
      layers.length > 6 ||
      layers.some(({ mark, reference }) => mark !== "text" || !!reference)
    )
      return null;
    if (
      layers.some(({ channels }) =>
        Object.keys(channels).some((key) => key !== "y" && key !== "label"),
      )
    )
      return null;
    const refs = layers.map(({ channels }) => channels.y ?? channels.label);
    if (refs.some((ref) => !ref)) return null;
    const fields = spanRef(...refs);
    return {
      presetId: fields.length === 1 ? "metric" : "metric-list",
      bindings: fields.length === 1 ? { value: fields } : { values: fields },
    };
  }
  if (layers.length !== 1) return null;
  const layer = layers[0]!;
  const { channels, mark, reference } = layer;
  const present = (keys: readonly string[]) =>
    Object.entries(channels).every(
      ([id, value]) => !value || keys.includes(id),
    );
  const paint = channels.color ?? channels.fill ?? channels.stroke;
  if (visual.coordinate === "content")
    return mark === "text" && reference?.label !== undefined && present([])
      ? { presetId: "text", bindings: {}, text: reference.label }
      : null;
  if (
    reference ||
    [channels.color, channels.fill, channels.stroke].filter(Boolean).length > 1
  )
    return null;
  if (visual.coordinate === "radial") {
    if (
      mark === "arc" &&
      paint &&
      channels.angle &&
      present(["angle", "color", "fill", "stroke"])
    ) {
      const angle = boundCanvasField(datasets, channels.angle);
      if (angle?.column.role !== "measure") return null;
      return {
        presetId: "pie",
        bindings: { category: [paint], weight: [channels.angle] },
      };
    }
    if (
      mark === "line" &&
      channels.angle &&
      channels.radius &&
      present(["angle", "radius", "series"])
    ) {
      return {
        presetId: "radar",
        bindings: {
          dimension: [channels.angle],
          value: [channels.radius],
          series: spanRef(channels.series),
        },
      };
    }
  }
  if (visual.coordinate === "matrix") {
    const x = channels.x ?? channels.column,
      y = channels.y ?? channels.row;
    if (
      !x ||
      !y ||
      !present(["x", "y", "row", "column", "color", "fill", "size"])
    )
      return null;
    if (mark === "point" && channels.size)
      return {
        presetId: "bubble-matrix",
        bindings: {
          x: [x],
          y: [y],
          size: [channels.size],
          color: spanRef(paint),
        },
      };
    if (mark === "rect" && paint) {
      const fields = [
        boundCanvasField(datasets, x),
        boundCanvasField(datasets, y),
      ];
      return fields.every((field) => field?.column.type === "interval")
        ? {
            presetId: "histogram-2d",
            bindings: { binX: [x], binY: [y], frequency: [paint] },
          }
        : { presetId: "heatmap", bindings: { x: [x], y: [y], value: [paint] } };
    }
  }
  if (
    visual.coordinate === "calendar" &&
    mark === "rect" &&
    channels.x &&
    paint &&
    present(["x", "color", "fill"])
  )
    return {
      presetId: "calendar-heatmap",
      bindings: { date: [channels.x], value: [paint] },
    };
  if (
    visual.coordinate === "hierarchy" &&
    (mark === "rect" || (mark === "arc" && !paint)) &&
    channels.hierarchy &&
    channels.size &&
    present(["hierarchy", "size", "color", "fill"])
  )
    return {
      presetId: mark === "arc" ? "sunburst" : "treemap",
      bindings: {
        hierarchy: [channels.hierarchy],
        weight: [channels.size],
        ...(mark === "rect" && paint ? { color: [paint] } : {}),
      },
    };
  if (
    visual.coordinate === "geographic" &&
    mark === "point" &&
    channels.location &&
    channels.size &&
    present(["location", "size"])
  )
    return {
      presetId: "geo-map",
      bindings: { location: [channels.location], value: [channels.size] },
    };
  return null;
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

export function buildCanvasViewModel(
  visual: VisualizationV2,
  datasets: readonly TypedDataset[],
  reference: readonly TypedDataset[],
  size: CardSize,
  legacy = false,
): CanvasViewModel {
  const issues: VisualIssue[] = [];
  const resolve = (ref: ColumnRef) => {
    const field = boundCanvasField(datasets, ref);
    return (
      field && {
        ...field.column,
        grain: field.dataset.metadata.grain,
        extent: canvasFieldExtent(field),
        ...(legacy &&
        visual.mode === "preset" &&
        ["donut", "ratio-bar"].includes(visual.presetId) &&
        field.ref.fieldId === "value" &&
        field.dataset.metadata.factSource === "fixed" &&
        (field.dataset.metadata.legacyCategoryShare ||
          !field.dataset.rows.length)
          ? { additivity: "additive", completePartition: true }
          : { completePartition: hasCanvasCompletePartition(field) }),
      }
    );
  };
  const check = compileCanvasVisualization(visual, size, resolve);
  if (!check.ok) issues.push(...check.issues);
  for (const [i, { ref, style }] of visual.overrides.entries()) {
    if (!style.displayUnit) continue;
    const field = boundCanvasField(datasets, ref);
    const from = field ? resolveCanvasUnit(field.column.unit) : null;
    const to = resolveCanvasUnit(style.displayUnit);
    if (!from || !to || from.dimension !== to.dimension)
      issues.push({
        path: ["overrides", i, "style", "displayUnit"],
        code: "INCOMPATIBLE_UNIT",
        suggestion: "Use a display unit of the same dimension.",
      });
  }
  const project =
    visual.mode === "spec" &&
    !["cartesian", "funnel", "cohort"].includes(visual.coordinate)
      ? canvasNativeSpecProjection(visual, datasets)
      : null;
  if (
    visual.mode === "spec" &&
    !["cartesian", "funnel", "cohort"].includes(visual.coordinate) &&
    !project
  )
    issues.push({
      path: ["layers"],
      code: "MARK_NOT_SUPPORTED",
      suggestion: "Map channels for a supported built-in mark or use a preset.",
    });
  if (project) {
    const normalized = compileCanvasVisualization(
      {
        mode: "preset",
        presetId: project.presetId,
        presetVersion: 1,
        bindings: Object.fromEntries(
          Object.entries(project.bindings).map(([id, refs]) => [id, [...refs]]),
        ),
        options: {},
        overrides: visual.overrides,
      },
      size,
      resolve,
    );
    if (!normalized.ok) issues.push(...normalized.issues);
  }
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
    referenceRoles: resolveRoles(bindings, reference),
    contentText: project?.text,
    datasets,
    reference,
    issues,
    partial: selected.some(
      ({ metadata }) =>
        metadata.truncated ||
        metadata.completeness !== "complete" ||
        Boolean(metadata.cursor),
    ),
    approximate:
      approxGeometry ||
      selected.some(({ metadata }) => metadata.precision === "approximate"),
    precisionUnknown: selected.some(
      ({ metadata }) => metadata.precision === "unknown",
    ),
    legacy,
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

/** Formatter changes display, never field units or the underlying numeric values. */
export function formatCanvasFieldCell(
  cell: DatasetValue,
  locale: Locale,
  field: CanvasBoundField,
  visual: VisualizationV2,
): string {
  const style = canvasFieldOverride(field, visual);
  let display = cell;
  let displayUnit = field.column.unit;
  if (
    cell.kind === "value" &&
    style?.displayUnit &&
    (typeof cell.value === "number" || typeof cell.value === "string")
  ) {
    const from = resolveCanvasUnit(field.column.unit),
      to = resolveCanvasUnit(style.displayUnit);
    if (from && to) {
      const numeric = parseCanvasNumeric(cell.value);
      const result = numeric.ok
        ? convertCanvasNumeric(numeric.value, from, to)
        : numeric;
      if (result.ok) {
        display = { kind: "value", value: canvasNumericValue(result.value) };
        displayUnit = style.displayUnit;
      }
    }
  }
  if (display.kind !== "value" || typeof display.value !== "number")
    return (
      formatCanvasCell(display, locale, field.column) +
      (display.kind === "value" && displayUnit !== field.column.unit
        ? " " + displayUnit
        : "")
    );
  const value = display.value;
  if (
    field.column.type === "instant" &&
    !Number.isNaN(new Date(value).getTime())
  )
    return new Intl.DateTimeFormat(intlLocale(locale), {
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
      timeZone: field.dataset.metadata.window?.timeZone ?? "UTC",
    }).format(value);
  const mode = style?.format;
  if (mode === "duration" || (mode === undefined && displayUnit === "ms"))
    return durationFormat(locale, value);
  if (mode === "percent" || (mode === undefined && displayUnit === "ratio"))
    return percentFormatWithOneDecimal(locale, value);
  if (mode === "integer") return numberFormat(locale, Math.round(value));
  if (mode === "compact")
    return new Intl.NumberFormat(intlLocale(locale), {
      notation: "compact",
      maximumFractionDigits: style?.decimals ?? 2,
    }).format(value);
  if (mode === "decimal" || mode === "full" || style?.decimals !== undefined)
    return new Intl.NumberFormat(intlLocale(locale), {
      maximumFractionDigits: style?.decimals ?? (mode === "decimal" ? 2 : 12),
    }).format(value);
  return (
    formatCanvasCell(display, locale, field.column) +
    (displayUnit !== field.column.unit ? " " + displayUnit : "")
  );
}
