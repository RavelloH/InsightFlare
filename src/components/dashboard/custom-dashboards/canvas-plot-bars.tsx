import { useMemo } from "react";
import {
  CanvasBarsChart,
  type CanvasBarsColumn,
  type CanvasBarsPart,
  type CanvasBarsRow,
  type CanvasBarsScene,
  type CanvasBarsSegment,
  canvasLegend,
} from "@insightflare/product-ui/canvas-charts";

import {
  createDatasetKey,
  type DatasetRow,
  type DatasetValue,
  datasetValue,
} from "@/lib/analytics/dataset";
import type { DataPolarity } from "@/lib/custom-dashboards/contract/definitions";
import {
  boundCanvasField,
  type CanvasBoundField,
  canvasFieldOverride,
  canvasFieldValue,
  canvasPreviousShareWhole,
  canvasShareWhole,
  canvasUnitText,
  formatCanvasFieldCell,
  hasCanvasCompletePartition,
  sameCanvasDataset,
} from "@/lib/custom-dashboards/query/canvas-view-model";

import {
  type ChartLegendItem,
  chartReferenceLabels,
  chartShowsAxes,
} from "./canvas-chart-chrome";
import {
  canvasMetricPolarity,
  CanvasShareChange,
  formatCanvasSignedChange,
} from "./canvas-metric-presentation";
import {
  canvasCategoryAppearance,
  canvasCategoryPalette,
  canvasComparisonColor,
  canvasComparisonInGradient,
  resolveCanvasColor,
} from "./canvas-palette";
import {
  axisUnit,
  cappedRows,
  dataCap,
  label,
  number,
  options,
  range,
  referenceByRow,
  type ReferenceCell,
  referenceRows,
  referenceTipRows,
  referenceTwin,
  role,
  selectCategory,
  tickLabel,
  tickText,
} from "./canvas-plot-fields";
import {
  PlotEmpty,
  plotSelect,
  type PlotTip,
  plotValueAxis,
} from "./canvas-plot-recharts-kit";
import type { CanvasPlotProps } from "./canvas-render";
import { canvasOmittedText, canvasValueContent } from "./category-labels";
import { OTHER_COLOR } from "./palette";

export type {
  CanvasBarsColumn,
  CanvasBarsPart,
  CanvasBarsRow,
  CanvasBarsScene,
  CanvasBarsSegment,
};

const PRIMARY = resolveCanvasColor();
const POSITIVE = resolveCanvasColor({ kind: "semanticRole", role: "positive" });
const NEGATIVE = resolveCanvasColor({ kind: "semanticRole", role: "negative" });
/** Pareto's cumulative share: a second green chart colour beside the bars. */
const SHARE = resolveCanvasColor({ kind: "seriesSlot", slot: 1 });
/** The previous period of a single series: the middle gold. */
const COMPARISON = canvasComparisonColor(0, 1);

function tipOf(
  props: CanvasPlotProps,
  title: string,
  row: DatasetRow,
  field: CanvasBoundField,
  color: string,
  extra: PlotTip["rows"] = [],
): PlotTip {
  return {
    title,
    rows: [
      {
        label: field.column.label,
        value: label(props, field, row),
        color,
      },
      ...extra,
    ],
  };
}

function polarityOf(
  props: CanvasPlotProps,
  field: CanvasBoundField,
): DataPolarity {
  return canvasMetricPolarity(field, props.model.visual);
}

/** Where each part's previous period ends: stacked, shared or on its own. */
function referenceMarks(
  order: readonly string[],
  reference: Readonly<Record<string, ReferenceCell>>,
  stack: "stacked" | "percent" | undefined,
): Record<string, number> {
  if (!stack)
    return Object.fromEntries(
      Object.entries(reference).map(([key, cell]) => [key, cell.value]),
    );
  const total = order.reduce(
    (sum, key) => sum + (reference[key]?.value ?? 0),
    0,
  );
  if (stack === "percent" && !(total > 0)) return {};
  const marks: Record<string, number> = {};
  let running = 0;
  for (const key of order) {
    const cell = reference[key];
    if (!cell) continue;
    running += cell.value;
    marks[key] = stack === "percent" ? running / total : running;
  }
  return marks;
}

function percent(props: CanvasPlotProps, share: number) {
  return new Intl.NumberFormat(props.locale, {
    style: "percent",
    maximumFractionDigits: 1,
  }).format(share);
}

/** The most bars or segments one category draws by name. */
const PART_LIMIT = 8;
/** The stacked segment standing for every series past the limit. */
const REST = "rest";

/** A series, a measure, or both: one bar or segment of each category. */
interface PartSource {
  readonly field: CanvasBoundField;
  readonly seriesCell: DatasetValue | null;
  readonly name: string;
}

interface CategoryGroup {
  readonly row: DatasetRow;
  /** Current values by part id. */
  readonly current: Map<string, ReferenceCell>;
  /** Parts with a current row, whether or not it holds a number. */
  readonly listed: Set<string>;
  readonly previous: Map<string, ReferenceCell>;
}

function partId(field: CanvasBoundField, seriesCell: DatasetValue | null) {
  return JSON.stringify([
    field.ref.datasetId,
    field.ref.fieldId,
    seriesCell ? createDatasetKey([seriesCell]) : null,
  ]);
}

/**
 * Split by series, a ranking's rows are ordered by single segments, so the
 * categories are ranked again by their totals, the same way up. Data not
 * sorted by the measure, and measures that do not add up, keep their order.
 */
function rankedByTotal<T extends { readonly key: string }>(
  entries: readonly T[],
  category: CanvasBoundField,
  field: CanvasBoundField,
  rows: readonly DatasetRow[],
): readonly T[] {
  if (field.column.additivity !== "additive") return entries;
  const values = rows.flatMap((row) => number(field, row) ?? []);
  const down = values.every((v, i) => i === 0 || v <= values[i - 1]!);
  if (!down && !values.every((v, i) => i === 0 || v >= values[i - 1]!))
    return entries;
  const totals = new Map<string, number>();
  for (const row of rows) {
    const key = createDatasetKey([canvasFieldValue(category, row)]);
    totals.set(key, (totals.get(key) ?? 0) + (number(field, row) ?? 0));
  }
  return [...entries].sort(
    (a, b) =>
      (down ? -1 : 1) * ((totals.get(a.key) ?? 0) - (totals.get(b.key) ?? 0)),
  );
}

/** Category bars, either way up: grouped, stacked or 100% stacked. */
function categoryRows(props: CanvasPlotProps): CanvasBarsScene | null {
  const cat = role(props, "category"),
    series = role(props, "series");
  const fields = props.model.roles.value ?? [];
  const dataset = sameCanvasDataset([cat, series]);
  if (
    !dataset ||
    !cat ||
    !fields[0] ||
    fields.some((f) => f.column.unit !== fields[0]?.column.unit)
  )
    return null;
  const first = fields[0];
  // Measures of other queries (two sites, say) are matched to the categories
  // by the same category and series fields of their own rows.
  const split = fields.some((field) => field.dataset !== dataset);
  const within = (field: CanvasBoundField, of: CanvasBoundField | undefined) =>
    of &&
    (of.dataset === field.dataset
      ? of
      : boundCanvasField([field.dataset], {
          datasetId: field.dataset.id,
          fieldId: of.ref.fieldId,
        }));
  if (
    fields.some(
      (field) => !within(field, cat) || (series && !within(field, series)),
    )
  )
    return null;
  const option = options(props).stack;
  const stack =
    option === "stacked" || option === "percent" ? option : undefined;
  if (
    stack &&
    (!series || fields.length !== 1 || !hasCanvasCompletePartition(first))
  )
    return null;

  const sources = new Map<string, PartSource>();
  const register = (
    id: string,
    field: CanvasBoundField,
    seriesField: CanvasBoundField | undefined,
    row: DatasetRow,
  ) => {
    if (sources.has(id)) return;
    const name = seriesField ? label(props, seriesField, row) : "";
    const measure = split
      ? (canvasFieldOverride(field, props.model.visual)?.label ??
        props.seriesLabels?.[field.ref.datasetId] ??
        field.column.label)
      : field.column.label;
    sources.set(id, {
      field,
      seriesCell: seriesField ? canvasFieldValue(seriesField, row) : null,
      name: !seriesField
        ? measure
        : fields.length > 1
          ? `${name} / ${measure}`
          : name,
    });
  };
  const groups = new Map<string, CategoryGroup>();
  const passes = split ? fields.map((field) => [field]) : [fields];
  for (const [measured, row] of passes.flatMap((list) =>
    list[0]!.dataset.rows.map((row) => [list, row] as const),
  )) {
    const fieldCat = within(measured[0]!, cat)!;
    const fieldSeries = series && within(measured[0]!, series);
    const catCell = canvasFieldValue(fieldCat, row);
    // Records that left an event property out have a bar of their own.
    if (
      catCell.kind !== "value" &&
      !canvasOmittedText(fieldCat, catCell, props.locale, row)
    )
      continue;
    const groupKey = createDatasetKey([catCell]);
    let group = groups.get(groupKey);
    if (!group) {
      group = {
        row,
        current: new Map(),
        listed: new Set(),
        previous: new Map(),
      };
      groups.set(groupKey, group);
    }
    const seriesCell = fieldSeries ? canvasFieldValue(fieldSeries, row) : null;
    for (const field of measured) {
      const id = partId(field, seriesCell);
      group.listed.add(id);
      const value = number(field, row);
      if (value === null) continue;
      if ((stack && value < 0) || group.current.has(id)) return null;
      register(id, field, fieldSeries, row);
      group.current.set(id, { value, text: label(props, field, row) });
    }
  }
  // The previous period is read by category and series from its own rows, so
  // a series gone this period still counts in its category's previous bars.
  let compared = false;
  for (const field of fields) {
    const rows = referenceRows(props, field);
    const twin = referenceTwin(props, field);
    const twinCat = twin && within(twin, cat);
    const twinSeries = twin && series && within(twin, series);
    if (!rows || !twin || !twinCat || (series && !twinSeries)) continue;
    compared = true;
    for (const row of rows) {
      const cell = canvasFieldValue(twinCat, row);
      // The smaller groups of a split are not the records without a value.
      if (
        cell.kind !== "value" &&
        !canvasOmittedText(twinCat, cell, props.locale, row)
      )
        continue;
      const group = groups.get(createDatasetKey([cell]));
      const value = number(twin, row);
      if (!group || value === null) continue;
      const id = partId(
        field,
        twinSeries ? canvasFieldValue(twinSeries, row) : null,
      );
      register(id, field, twinSeries, row);
      group.previous.set(id, { value, text: label(props, twin, row) });
    }
  }

  const entries = [...groups].map(([key, group]) => ({
    key,
    row: group.row,
    group,
  }));
  const shown = cappedRows(
    cat,
    series && !split && cat.column.type !== "instant"
      ? rankedByTotal(entries, cat, first, dataset.rows)
      : entries,
    dataCap(props, 16),
  );
  // Only the categories drawn decide which parts there are.
  const weights = new Map<string, { current: number; previous: number }>();
  const weigh = (id: string, side: "current" | "previous", value: number) => {
    const weight = weights.get(id) ?? { current: 0, previous: 0 };
    weight[side] += value;
    weights.set(id, weight);
  };
  for (const { group } of shown) {
    for (const [id, { value }] of group.current) weigh(id, "current", value);
    for (const [id, { value }] of group.previous) weigh(id, "previous", value);
  }
  const used = [...sources.keys()].filter((id) => weights.has(id));
  const kept = new Set(
    used.length > PART_LIMIT
      ? [...used]
          .sort(
            (a, b) =>
              weights.get(b)!.current - weights.get(a)!.current ||
              weights.get(b)!.previous - weights.get(a)!.previous,
          )
          .slice(0, PART_LIMIT)
      : used,
  );
  const drawn = used.filter((id) => kept.has(id));
  const omitted = used.length - drawn.length;

  const colorKey = ({ field, seriesCell }: PartSource): DatasetValue[] => {
    const measure = {
      kind: "value" as const,
      value: split
        ? `${field.ref.datasetId}.${field.ref.fieldId}`
        : field.ref.fieldId,
    };
    if (!seriesCell) return [measure];
    return fields.length > 1 ? [seriesCell, measure] : [seriesCell];
  };
  const palette = canvasCategoryPalette(
    series?.column.dimensionIdentity ??
      cat.column.dimensionIdentity ??
      cat.column.id,
    drawn.map((id) => colorKey(sources.get(id)!)),
  );
  const other = props.messages.customDashboards.other;
  const partList = drawn.map((id, index) => {
    const source = sources.get(id)!;
    // A field's own colour paints its bars; series keep one colour each.
    const own = series
      ? undefined
      : canvasFieldOverride(source.field, props.model.visual)?.color;
    return {
      id,
      key: `p${index}`,
      field: source.field,
      name: source.name,
      color: own
        ? resolveCanvasColor(own)
        : fields.length === 1 && !series
          ? PRIMARY
          : palette(colorKey(source)).color,
    };
  });
  // A stack keeps every series in its total, so shares stay honest.
  if (stack && omitted)
    partList.push({
      id: REST,
      key: `p${partList.length}`,
      field: first,
      name: `${other} (+${omitted})`,
      color: OTHER_COLOR,
    });
  // The previous period stands beside each bar or stack; once the parts take
  // the gradient, a gold tick on each bar keeps the band readable.
  const compare: "pair" | "tick" | undefined = compared
    ? canvasComparisonInGradient(partList.length)
      ? "tick"
      : "pair"
    : undefined;
  const refColors = new Map(
    partList.map((part, index) => [
      part.key,
      canvasComparisonColor(index, partList.length),
    ]),
  );
  const sumLeft = (cells: ReadonlyMap<string, ReferenceCell>) => {
    const left = [...cells].filter(([id]) => !kept.has(id));
    if (!left.length) return undefined;
    const value = left.reduce((sum, [, cell]) => sum + cell.value, 0);
    return { value, text: tickText(props, first, value) };
  };

  const filled = shown.map(({ key, row, group }) => {
    const values: Record<string, number> = {};
    const reference: Record<string, ReferenceCell> = {};
    const tipRows: PlotTip["rows"][number][] = [];
    for (const part of partList) {
      const rest = part.id === REST;
      const cell = rest ? sumLeft(group.current) : group.current.get(part.id);
      const prior = rest
        ? sumLeft(group.previous)
        : group.previous.get(part.id);
      if (!cell && !prior) continue;
      // A count with no row at all is zero; anything else is unknown.
      const value =
        cell?.value ??
        (part.field.column.additivity === "additive" &&
        !dataset.metadata.truncated &&
        !group.listed.has(part.id)
          ? 0
          : undefined);
      if (value !== undefined) values[part.key] = value;
      if (prior) reference[part.key] = prior;
      tipRows.push({
        label: part.name,
        color: part.color,
        value:
          cell?.text ??
          (value === undefined ? "—" : tickText(props, part.field, value)),
      });
      if (!compare) continue;
      const changes = referenceTipRows(
        props,
        part.key,
        value ?? prior?.value ?? 0,
        prior,
        refColors.get(part.key) ?? COMPARISON,
        polarityOf(props, part.field),
      );
      // Without a current value there is no change to name.
      tipRows.push(...(value === undefined ? changes.slice(0, 1) : changes));
    }
    const unnamed = new Set(
      [...group.current.keys(), ...group.previous.keys()].filter(
        (id) => !kept.has(id),
      ),
    ).size;
    if (!stack && unnamed)
      tipRows.push({
        label: other,
        color: OTHER_COLOR,
        value: `+${unnamed}`,
      });
    return { key, row, values, reference, tipRows };
  });

  let min = 0,
    max = 0;
  for (const { values, reference } of filled) {
    const lists = [
      Object.values(values),
      Object.values(reference).map((cell) => cell.value),
    ];
    for (const list of lists)
      if (stack)
        max = Math.max(
          max,
          list.reduce((sum, v) => sum + v, 0),
        );
      else
        for (const v of list) {
          min = Math.min(min, v);
          max = Math.max(max, v);
        }
  }
  if (!Number.isFinite(min) || !Number.isFinite(max)) return null;
  const order = partList.map((part) => part.key);
  return {
    kind: "rows",
    mode: "category-bar",
    orientation: options(props).orientation ?? "auto",
    valueLabels: options(props).labels === "always",
    parts: partList.map(({ key, name, color }) => ({
      key,
      name,
      color,
      refColor: refColors.get(key) ?? COMPARISON,
    })),
    omitted: stack ? 0 : omitted,
    stack,
    compare,
    axis: plotValueAxis(
      stack === "percent" ? [0, 1] : range([min, max], true),
      4,
      false,
    ),
    format: (value) => tickText(props, first, value, stack === "percent"),
    unitName: stack === "percent" ? "%" : axisUnit(first, props.model.visual),
    shown: [shown.length, entries.length],
    rows: filled.map(({ key, row, values, reference, tipRows }) => {
      const total = Object.values(values).reduce((sum, v) => sum + v, 0);
      const priorTotal = Object.values(reference).reduce(
        (sum, cell) => sum + cell.value,
        0,
      );
      return {
        key,
        label: tickLabel(props, cat, row),
        tip: { title: label(props, cat, row), rows: tipRows },
        values:
          stack === "percent"
            ? Object.fromEntries(
                Object.entries(values).map(([k, v]) => [
                  k,
                  total > 0 ? v / total : 0,
                ]),
              )
            : values,
        colors: {},
        marks: referenceMarks(order, reference, stack),
        // A 100% stack's previous period is a share of its own total.
        previous: Object.fromEntries(
          Object.entries(reference).map(([k, cell]) => [
            k,
            stack === "percent"
              ? priorTotal > 0
                ? cell.value / priorTotal
                : 0
              : cell.value,
          ]),
        ),
        select: selectCategory(cat, row),
      };
    }),
  };
}

/** Category, value and the rows that carry a number, for the other modes. */
function measured(props: CanvasPlotProps) {
  const mode = props.model.presetId;
  const cat = role(props, "category");
  const value = role(
    props,
    mode === "pareto" || mode === "ratio-bar" ? "weight" : "signedValue",
  );
  const dat = sameCanvasDataset([cat, value]);
  if (!cat || !value || !dat) return null;
  const rows = dat.rows.flatMap((row) => {
    const count = number(value, row);
    return count != null
      ? [
          {
            row,
            key: canvasFieldValue(cat, row),
            count,
          },
        ]
      : [];
  });
  return { cat, value, dat, rows };
}

/** Past the cap, a chart of signed values keeps the largest of both signs. */
function signedRows<
  T extends { readonly row: DatasetRow; readonly count: number },
>(category: CanvasBoundField, rows: readonly T[], cap: number): readonly T[] {
  const down = rows.filter(({ count }) => count < 0);
  const up = rows.filter(({ count }) => count >= 0);
  if (
    rows.length <= cap ||
    category.column.type === "instant" ||
    !down.length ||
    !up.length
  )
    return cappedRows(category, rows, cap);
  const downs = Math.min(
    down.length,
    Math.max(Math.floor(cap / 2), cap - up.length),
  );
  const largest = (list: readonly T[], count: number) =>
    [...list]
      .sort((a, b) => Math.abs(b.count) - Math.abs(a.count))
      .slice(0, count);
  const kept = new Set([...largest(up, cap - downs), ...largest(down, downs)]);
  return rows.filter((entry) => kept.has(entry));
}

function divergingRows(props: CanvasPlotProps): CanvasBarsScene | null {
  const base = measured(props);
  if (!base) return null;
  const { cat, value, rows } = base;
  // Show a full month of daily differences in chronological order. Only
  // category rankings should be trimmed to the available row height.
  const overTime = cat.column.type === "instant";
  const shown = signedRows(cat, rows, dataCap(props, overTime ? 31 : 18));
  const previous = referenceByRow(props, value);
  const referenceOf = (row: DatasetRow): Record<string, ReferenceCell> => {
    const cell = previous?.get(createDatasetKey(row.key));
    return cell ? { v: cell } : {};
  };
  return {
    kind: "rows",
    mode: "diverging-bar",
    orientation: overTime ? "vertical" : "horizontal",
    parts: [
      {
        key: "v",
        name: value.column.label,
        color: POSITIVE,
        refColor: COMPARISON,
      },
    ],
    compare: previous ? "pair" : undefined,
    axis: plotValueAxis(
      range(
        [
          ...shown.map(({ count }) => count),
          ...shown.flatMap(({ row }) => {
            const cell = previous?.get(createDatasetKey(row.key));
            return cell ? [cell.value] : [];
          }),
        ],
        true,
      ),
      4,
      false,
    ),
    format: (v) => tickText(props, value, v),
    unitName: axisUnit(value, props.model.visual),
    shown: [shown.length, rows.length],
    rows: shown.map(({ row, count }) => ({
      key: createDatasetKey(row.key),
      label: tickLabel(props, cat, row),
      tip: {
        title: label(props, cat, row),
        rows: [
          {
            label: value.column.label,
            color: count >= 0 ? POSITIVE : NEGATIVE,
            value: label(props, value, row),
          },
          ...(previous
            ? referenceTipRows(
                props,
                "v",
                count,
                referenceOf(row).v,
                COMPARISON,
                polarityOf(props, value),
              )
            : []),
        ],
      },
      values: { v: count },
      colors: { v: count >= 0 ? POSITIVE : NEGATIVE },
      marks: referenceMarks(["v"], referenceOf(row), undefined),
      previous: Object.fromEntries(
        Object.entries(referenceOf(row)).map(([k, cell]) => [k, cell.value]),
      ),
      select: selectCategory(cat, row),
    })),
  };
}

/** Shades for measures that move the same way, so their steps stay apart. */
const STEP_SHADES = [100, 62, 40, 26];

function stepShade(color: string, rank: number) {
  const share = STEP_SHADES[Math.min(rank, STEP_SHADES.length - 1)];
  return rank ? `color-mix(in srgb, ${color} ${share}%, var(--card))` : color;
}

/** Text of an amount the chart worked out, read as its measure does. */
function amountText(
  props: CanvasPlotProps,
  field: CanvasBoundField,
  amount: number,
) {
  return formatCanvasFieldCell(
    datasetValue(amount),
    props.locale,
    field,
    props.model.visual,
  );
}

/**
 * A waterfall column per step of the order field. Several change measures
 * share a column as consecutive steps of one running total; under comparison
 * the column carries the previous period's net change.
 */
function waterfall(props: CanvasPlotProps): CanvasBarsScene | null {
  const cat = role(props, "order");
  const deltas = props.model.roles.delta ?? [];
  const value = deltas[0];
  const single = deltas.length === 1;
  const baseField = single ? role(props, "base") : undefined,
    totalField = single ? role(props, "total") : undefined;
  const dat = sameCanvasDataset([cat, ...deltas, baseField, totalField]);
  if (
    !cat ||
    !value ||
    !dat ||
    [...deltas, baseField, totalField].some(
      (field) => field && field.column.unit !== value.column.unit,
    )
  )
    return null;
  // The previous period's running total counts every step, the ones without
  // current data too.
  const overTime = cat.column.type === "instant";
  const measures = deltas.map((field) => ({
    field,
    sign: canvasFieldOverride(field, props.model.visual)?.subtract ? -1 : 1,
    name: field.column.label,
    previous: referenceByRow(props, field, overTime),
  }));
  const rows = dat.rows.flatMap((row) => {
    const amounts = measures.map(({ field, sign }) => {
      const count = number(field, row);
      return count === null ? null : count * sign;
    });
    return amounts.some((amount) => amount !== null)
      ? [
          {
            row,
            key: canvasFieldValue(cat, row),
            amounts,
            start: number(baseField, row),
            end: number(totalField, row),
          },
        ]
      : [];
  });
  if (rows.length) {
    const listed = new Set(rows.map(({ row }) => createDatasetKey(row.key)));
    for (const before of referenceRows(props, value, true) ?? []) {
      const id = createDatasetKey(before.key);
      if (listed.has(id)) continue;
      listed.add(id);
      const cell = canvasFieldValue(cat, before);
      rows.push({
        row: { key: before.key, values: { [cat.column.id]: cell } },
        key: cell,
        amounts: measures.map(() => null),
        start: null,
        end: null,
      });
    }
  }
  // Numbers and times run in order; other steps keep the query's own.
  rows.sort(({ key: a }, { key: b }) =>
    a.kind === "value" &&
    b.kind === "value" &&
    typeof a.value === "number" &&
    typeof b.value === "number"
      ? a.value - b.value
      : 0,
  );
  // Each measure takes a shade by its place among those moving the same way.
  const directions = measures.map((_, index) =>
    rows.reduce((sum, { amounts }) => sum + (amounts[index] ?? 0), 0) < 0
      ? NEGATIVE
      : POSITIVE,
  );
  const ranks = directions.map(
    (color, index) =>
      directions.slice(0, index).filter((other) => other === color).length,
  );
  const colorOf = (amount: number, index: number) =>
    stepShade(amount < 0 ? NEGATIVE : POSITIVE, ranks[index] ?? 0);

  // Both periods run over every row, so a capped view starts where it left off.
  const bases = referenceByRow(props, baseField, overTime),
    totals = referenceByRow(props, totalField, overTime);
  let running = 0,
    previousRunning = 0;
  const bounded = rows.map((entry) => {
    const from = entry.start ?? running;
    let at = from;
    const steps = entry.amounts.flatMap((amount, index) =>
      amount === null ? [] : [{ index, amount, from: at, to: (at += amount) }],
    );
    // A bucket with only a previous period holds its level.
    if (!steps.length) steps.push({ index: 0, amount: 0, from, to: from });
    if (entry.end !== null) steps[0]!.to = entry.end;
    running = entry.end ?? at;
    const key = createDatasetKey(entry.row.key);
    const cells = measures.map(({ previous }) => previous?.get(key));
    let reference: readonly [number, number] | undefined;
    if (cells.some(Boolean)) {
      const begin = bases?.get(key)?.value ?? previousRunning;
      previousRunning =
        totals?.get(key)?.value ??
        cells.reduce(
          (sum, cell, index) =>
            sum + (cell ? cell.value * measures[index]!.sign : 0),
          begin,
        );
      reference = [begin, previousRunning];
    }
    return { ...entry, from, to: running, steps, cells, reference };
  });
  if (
    bounded.some(
      ({ from, to, reference }) =>
        !Number.isFinite(from + to + (reference?.[1] ?? 0)),
    )
  )
    return null;
  const shown = cappedRows(cat, bounded, dataCap(props, 18));
  const compared = shown.some(({ reference }) => reference);
  const previousName = chartReferenceLabels(props.messages).previous;
  const netName = props.messages.customDashboards.canvas.editor.netChange;
  return {
    kind: "columns",
    mode: "waterfall",
    // The axis fits the columns drawn.
    axis: plotValueAxis(
      range(
        shown.flatMap(({ from, to, steps, reference }) => [
          from,
          to,
          ...steps.map((step) => step.to),
          ...(reference ?? []),
        ]),
        true,
      ),
      5,
      false,
    ),
    format: (v) => tickText(props, value, v),
    shareFormat: (v) =>
      new Intl.NumberFormat(props.locale, { style: "percent" }).format(v),
    // Several measures share the axis, so it names no single one.
    unitName: single
      ? axisUnit(value, props.model.visual)
      : canvasUnitText(value.column.unit),
    primary: PRIMARY,
    shareColor: SHARE,
    comparison: COMPARISON,
    legend:
      !single || compared
        ? [
            ...measures.map(({ name }, index) => ({
              key: `delta-${index}`,
              label: name,
              color: single
                ? POSITIVE
                : stepShade(directions[index]!, ranks[index]!),
            })),
            ...(compared
              ? [
                  {
                    key: "previous",
                    label: previousName ?? netName,
                    color: COMPARISON,
                  },
                ]
              : []),
          ]
        : [],
    shown: [shown.length, rows.length],
    columns: shown.map(
      ({ row, amounts, from, to, steps, cells, reference }) => {
        const title = label(props, cat, row);
        const ends = [from, to, ...steps.map((step) => step.to)];
        const first = steps[0]!;
        const color = colorOf(first.amount, first.index);
        const net = steps.reduce((sum, step) => sum + step.amount, 0);
        const previousNet = reference ? reference[1] - reference[0] : 0;
        return {
          key: createDatasetKey(row.key),
          label: tickLabel(props, cat, row),
          from,
          to,
          range: [Math.min(...ends), Math.max(...ends)] as const,
          color,
          steps: single
            ? undefined
            : steps.map((step) => ({
                from: step.from,
                to: step.to,
                color: colorOf(step.amount, step.index),
              })),
          reference,
          tip:
            single && measures[0]!.sign > 0
              ? tipOf(
                  props,
                  title,
                  row,
                  value,
                  color,
                  compared
                    ? referenceTipRows(
                        props,
                        "value",
                        number(value, row) ?? 0,
                        cells[0],
                        COMPARISON,
                        polarityOf(props, value),
                      )
                    : [],
                )
              : {
                  title,
                  rows: [
                    ...measures.flatMap(({ field, name, sign }, index) => {
                      const amount = amounts[index] ?? null;
                      const cell = cells[index];
                      return [
                        ...(amount === null
                          ? []
                          : [
                              {
                                label: name,
                                value: amountText(props, field, amount),
                                color: colorOf(amount, index),
                              },
                            ]),
                        ...(cell
                          ? [
                              {
                                label: `${name} · ${previousName}`,
                                value: amountText(
                                  props,
                                  field,
                                  cell.value * sign,
                                ),
                                color: COMPARISON,
                              },
                            ]
                          : []),
                      ];
                    }),
                    {
                      label: netName,
                      value: amountText(props, value, net),
                      color: "transparent",
                    },
                    ...(reference
                      ? referenceTipRows(
                          props,
                          "net",
                          net,
                          {
                            value: previousNet,
                            text: amountText(props, value, previousNet),
                          },
                          COMPARISON,
                        )
                      : []),
                  ],
                },
          select: selectCategory(cat, row),
        };
      },
    ),
  };
}

/** Categories by size with their cumulative share. */
/** What the previous period's shares divide by; 0 when it cannot say. */
function previousShareWhole(
  props: CanvasPlotProps,
  value: CanvasBoundField,
  previous: ReadonlyMap<string, ReferenceCell> | null,
): number {
  const twin = referenceTwin(props, value);
  if (!previous || !twin) return 0;
  const listed = [...previous.values()].reduce(
    (sum, cell) => sum + cell.value,
    0,
  );
  return canvasPreviousShareWhole(twin, listed)?.whole ?? 0;
}

function pareto(props: CanvasPlotProps): CanvasBarsScene | null {
  const base = measured(props);
  if (!base) return null;
  const { cat, value, dat, rows } = base;
  if (rows.length !== dat.rows.length || rows.some(({ count }) => count < 0))
    return null;
  const returned = rows.reduce((sum, { count }) => sum + count, 0);
  // A ranked breakdown accumulates towards its own whole, so the line stops
  // short of 100% by the part no column draws.
  const ranked = canvasShareWhole(value, returned);
  if (!ranked) return null;
  rows.sort(
    (a, b) =>
      b.count - a.count ||
      createDatasetKey([a.key]).localeCompare(createDatasetKey([b.key])),
  );
  const total = ranked.whole;
  const share = total > 0;
  const copy = props.messages.customDashboards;
  const rest =
    share && ranked.rest > 0
      ? ` · ${ranked.unlisted ? copy.fullCategoryOther : copy.other} ${percent(props, ranked.rest / total)}`
      : "";
  const previous = referenceByRow(props, value, true);
  const previousOf = (row: DatasetRow) =>
    previous ? previous.get(createDatasetKey(row.key)) : undefined;
  // The previous line follows the current column order, so each point reads
  // as what the categories named up to there held before.
  const previousWhole = share ? previousShareWhole(props, value, previous) : 0;
  let cumulative = 0;
  let before = 0;
  const bounded = rows.map((entry) => {
    cumulative += entry.count;
    before += previousOf(entry.row)?.value ?? 0;
    return {
      ...entry,
      cumulative,
      referenceShare: previousWhole > 0 ? before / previousWhole : undefined,
    };
  });
  const shown = cappedRows(cat, bounded, dataCap(props, 18));
  const compared = shown.some(({ row }) => previousOf(row));
  const valueName = value.column.label;
  const previousName = chartReferenceLabels(props.messages).previous;
  const previousShareName = previousName ? `Σ % · ${previousName}` : "Σ %";
  return {
    kind: "columns",
    mode: "pareto",
    axis: plotValueAxis(
      range(
        shown.flatMap(({ row, count }) => {
          const cell = previousOf(row);
          return cell ? [0, count, cell.value] : [0, count];
        }),
        true,
      ),
      5,
      false,
    ),
    format: (v) => tickText(props, value, v),
    shareFormat: (v) =>
      new Intl.NumberFormat(props.locale, { style: "percent" }).format(v),
    unitName: axisUnit(value, props.model.visual),
    primary: PRIMARY,
    shareColor: SHARE,
    comparison: COMPARISON,
    legend:
      share || compared
        ? [
            { key: "value", label: valueName, color: PRIMARY },
            ...(compared
              ? [
                  {
                    key: "previous",
                    label: previousName ?? valueName,
                    color: COMPARISON,
                  },
                ]
              : []),
            ...(share
              ? [{ key: "share", label: `Σ %${rest}`, color: SHARE }]
              : []),
            ...(previousWhole > 0
              ? [
                  {
                    key: "previous-share",
                    label: previousShareName,
                    color: COMPARISON,
                    dashed: true,
                  },
                ]
              : []),
          ]
        : [],
    shown: [shown.length, rows.length],
    columns: shown.map(({ row, count, cumulative: sum, referenceShare }) => {
      const cell = previousOf(row);
      return {
        key: createDatasetKey(row.key),
        label: tickLabel(props, cat, row),
        from: 0,
        to: count,
        range: [0, count] as const,
        color: PRIMARY,
        share: share ? sum / total : undefined,
        referenceShare,
        reference: cell ? ([0, cell.value] as const) : undefined,
        tip: tipOf(props, label(props, cat, row), row, value, PRIMARY, [
          ...(previous
            ? referenceTipRows(
                props,
                "value",
                count,
                cell,
                COMPARISON,
                polarityOf(props, value),
              )
            : []),
          ...(share
            ? [
                {
                  label: "Σ %",
                  value: percent(props, sum / total),
                  color: SHARE,
                },
              ]
            : []),
          ...(referenceShare !== undefined
            ? [
                {
                  label: previousShareName,
                  value: percent(props, referenceShare),
                  color: COMPARISON,
                },
              ]
            : []),
        ]),
        select: selectCategory(cat, row),
      };
    }),
  };
}

/** How much a ratio bar has room to say: the bar, names, or everything. */
function ratioDetail(props: CanvasPlotProps) {
  if (props.focus) return "full";
  if (props.size === "cube") return "bar";
  return props.size === "fat" ? "legend" : "full";
}

function ratio(props: CanvasPlotProps): CanvasBarsScene | null {
  const base = measured(props);
  if (!base) return null;
  const { cat, value, dat, rows } = base;
  if (rows.length !== dat.rows.length || rows.some(({ count }) => count < 0))
    return null;
  const returned = rows.reduce((sum, { count }) => sum + count, 0);
  const share = canvasShareWhole(value, returned);
  if (!share) return null;
  const total = share.whole;
  if (!(total > 0 && Number.isFinite(total))) return null;
  const copy = props.messages.customDashboards;
  const previousName = chartReferenceLabels(props.messages).previous;
  // The previous period divides by its own whole, so both bars read alike.
  const previous = referenceByRow(props, value, true);
  const previousWhole = previousShareWhole(props, value, previous);
  const compared = previousWhole > 0;
  const gradient = canvasComparisonInGradient(rows.length);
  const polarity = polarityOf(props, value);
  const text = (count: number) =>
    formatCanvasFieldCell(
      datasetValue(count),
      props.locale,
      value,
      props.model.visual,
    );
  const moved = (current: number, before: number | undefined) =>
    compared ? (
      <CanvasShareChange
        current={current}
        reference={before}
        label={copy.comparedToPrevious}
        fresh={copy.card?.newInPeriod}
        polarity={polarity}
      />
    ) : undefined;
  let listedBefore = 0;
  const segments: CanvasBarsSegment[] = rows.map(
    ({ row, key, count }, index) => {
      const color = canvasCategoryAppearance(
        cat.column.dimensionIdentity ?? cat.column.id,
        [key],
        { index, count: rows.length },
      ).color;
      // One gold would merge a gradient's segments, so there each previous
      // segment keeps its current colour and is dashed.
      const previousColor = gradient
        ? color
        : canvasComparisonColor(index, rows.length);
      const cell = compared
        ? previous?.get(createDatasetKey(row.key))
        : undefined;
      const before = cell ? cell.value / previousWhole : undefined;
      listedBefore += cell?.value ?? 0;
      const now = count / total;
      return {
        key: `s${index}`,
        label: label(props, cat, row),
        content: canvasValueContent(cat, row, props.locale, props.model.visual),
        color,
        share: now,
        shareText: percent(props, now),
        valueText: label(props, value, row),
        previousShare: compared ? (before ?? 0) : undefined,
        previousColor,
        dashed: gradient,
        change: moved(now, before),
        tip: {
          title: label(props, cat, row),
          rows: [
            {
              label: value.column.label,
              value: `${label(props, value, row)} · ${percent(props, now)}`,
              color,
            },
            ...(cell && before !== undefined
              ? [
                  {
                    label: previousName,
                    value: `${cell.text} · ${percent(props, before)}`,
                    color: previousColor,
                  },
                  {
                    label: chartReferenceLabels(props.messages).change,
                    value: formatCanvasSignedChange(now - before),
                    color: "transparent",
                  },
                ]
              : []),
          ],
        },
        select: selectCategory(cat, row),
      };
    },
  );
  // What neither bar names: unlisted categories now, and in the previous
  // period also the ones that have since gone.
  const restNow = share.rest / total;
  const left = compared ? (previousWhole - listedBefore) / previousWhole : 0;
  const restBefore = left > 0.0005 ? left : 0;
  if (share.rest > 0 || restBefore > 0) {
    const title = share.unlisted ? copy.fullCategoryOther : copy.other;
    segments.push({
      key: "rest",
      label: title,
      color: OTHER_COLOR,
      share: restNow,
      shareText: percent(props, restNow),
      valueText: text(share.rest),
      previousShare: compared ? restBefore : undefined,
      previousColor: OTHER_COLOR,
      dashed: gradient,
      change: moved(restNow, restBefore || undefined),
      tip: {
        title,
        rows: [
          {
            label: value.column.label,
            value: `${text(share.rest)} · ${percent(props, restNow)}`,
            color: OTHER_COLOR,
          },
          ...(compared
            ? [
                {
                  label: previousName,
                  value: percent(props, restBefore),
                  color: OTHER_COLOR,
                },
              ]
            : []),
        ],
      },
    });
  }
  return {
    kind: "ratio",
    segments,
    detail: ratioDetail(props),
    legend: options(props).legend !== "hide",
    unit: value.column.label,
    total: text(total),
    previousTotal: compared ? text(previousWhole) : undefined,
    previousLabel: previousName,
  };
}

/**
 * Marks for horizontal category bars, diverging bars, waterfalls, Pareto
 * charts and ratio bars. Pure, so tests can check them without rendering.
 */
export function canvasBarsScene(
  props: CanvasPlotProps,
): CanvasBarsScene | null {
  switch (props.model.presetId) {
    case "category-bar":
      return categoryRows(props);
    case "diverging-bar":
      return divergingRows(props);
    case "waterfall":
      return waterfall(props);
    case "pareto":
      return pareto(props);
    case "ratio-bar":
      return ratio(props);
    default:
      return null;
  }
}

/** The legend under each scene: ratio names its segments, columns their lines. */
function barsLegend(props: CanvasPlotProps, scene: CanvasBarsScene) {
  // The ratio bar lists its own parts.
  if (scene.kind === "ratio") return { legend: [], more: 0 };
  if (scene.kind === "columns") return { legend: scene.legend, more: 0 };
  if (options(props).legend === "hide") return { legend: [], more: 0 };
  const previous = chartReferenceLabels(props.messages).previous;
  // Each part names its bar and, side by side, its previous period; ticks in
  // a gradient share one gold, named once.
  const items: ChartLegendItem[] =
    scene.parts.length > 1 || scene.compare || options(props).legend === "show"
      ? scene.parts.flatMap(({ key, name, color, refColor }) => [
          { key, label: name, color },
          ...(scene.compare === "pair"
            ? [
                {
                  key: `previous-${key}`,
                  label: previous ? `${name} · ${previous}` : name,
                  color: refColor,
                },
              ]
            : []),
        ])
      : [];
  if (scene.compare === "tick")
    items.push({
      key: "previous-period",
      label: previous,
      color: scene.parts[0]?.refColor ?? COMPARISON,
      line: true,
    });
  const { legend, more } = canvasLegend(items);
  // Bars left out side by side are counted in the legend's "+N".
  return { legend, more: more + (scene.omitted ?? 0) };
}

/** The bar presets that have no time axis, drawn by product-ui's CanvasBarsChart. */
export function CanvasBarsPlot(props: CanvasPlotProps) {
  const scene = useMemo(() => canvasBarsScene(props), [props]);
  if (
    !scene ||
    (scene.kind === "ratio" && !scene.segments.length) ||
    (scene.kind === "columns" && !scene.columns.length) ||
    (scene.kind === "rows" && !scene.rows.length)
  )
    return <PlotEmpty props={props} />;
  const { legend, more } = barsLegend(props, scene);
  return (
    <CanvasBarsChart
      scene={scene}
      showAxes={chartShowsAxes(props.size, props.focus)}
      legend={legend}
      more={more}
      onSelect={plotSelect(props)}
    />
  );
}
