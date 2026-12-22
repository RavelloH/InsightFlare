import { useMemo } from "react";
import {
  CanvasBarsChart,
  type CanvasBarsColumn,
  type CanvasBarsPart,
  type CanvasBarsRow,
  type CanvasBarsScene,
  type CanvasBarsSegment,
} from "@insightflare/product-ui/canvas-charts";

import {
  createDatasetKey,
  type DatasetRow,
  type DatasetValue,
} from "@/lib/analytics/dataset";
import type { DataPolarity } from "@/lib/custom-dashboards/contract/definitions";

import {
  type ChartLegendItem,
  chartReferenceLabels,
  chartShowsAxes,
} from "./canvas-chart-chrome";
import { canvasMetricPolarity } from "./canvas-metric-presentation";
import {
  canvasCategoryAppearance,
  canvasCategoryPalette,
  canvasComparisonColor,
  canvasComparisonInGradient,
  resolveCanvasColor,
} from "./canvas-palette";
import {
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
  unit,
} from "./canvas-plot-fields";
import {
  PlotEmpty,
  plotLegend,
  plotSelect,
  type PlotTip,
  plotValueAxis,
} from "./canvas-plot-recharts-kit";
import type { CanvasPlotProps } from "./canvas-render";
import {
  type CanvasBoundField,
  canvasFieldOverride,
  canvasFieldValue,
  canvasShareWhole,
  hasCanvasCompletePartition,
  sameCanvasDataset,
} from "./canvas-view-model";
import { canvasValueContent } from "./category-labels";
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
      { label: field.column.label, value: label(props, field, row), color },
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
  const dataset = sameCanvasDataset([cat, series, ...fields]);
  if (
    !dataset ||
    !cat ||
    !fields[0] ||
    fields.some((f) => f.column.unit !== fields[0]?.column.unit)
  )
    return null;
  const first = fields[0];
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
    sources.set(id, {
      field,
      seriesCell: seriesField ? canvasFieldValue(seriesField, row) : null,
      name: !seriesField
        ? field.column.label
        : fields.length > 1
          ? `${name} / ${field.column.label}`
          : name,
    });
  };
  const groups = new Map<string, CategoryGroup>();
  for (const row of dataset.rows) {
    const catCell = canvasFieldValue(cat, row);
    if (catCell.kind !== "value") continue;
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
    const seriesCell = series ? canvasFieldValue(series, row) : null;
    for (const field of fields) {
      const id = partId(field, seriesCell);
      group.listed.add(id);
      const value = number(field, row);
      if (value === null) continue;
      if ((stack && value < 0) || group.current.has(id)) return null;
      register(id, field, series, row);
      group.current.set(id, { value, text: label(props, field, row) });
    }
  }
  // The previous period is read by category and series from its own rows, so
  // a series gone this period still counts in its category's previous bars.
  let compared = false;
  const twinCat = referenceTwin(props, cat),
    twinSeries = referenceTwin(props, series);
  for (const field of fields) {
    const rows = referenceRows(props, field);
    const twin = referenceTwin(props, field);
    if (!rows || !twin || !twinCat || (series && !twinSeries)) continue;
    compared = true;
    for (const row of rows) {
      const group = groups.get(
        createDatasetKey([canvasFieldValue(twinCat, row)]),
      );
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
    series && cat.column.type !== "instant"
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
    const measure = { kind: "value" as const, value: field.ref.fieldId };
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
    orientation:
      options(props).orientation === "horizontal" ? "horizontal" : "vertical",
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
    unitName: stack === "percent" ? "%" : unit(first),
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
  const cat = role(props, mode === "waterfall" ? "order" : "category");
  const value = role(
    props,
    mode === "waterfall"
      ? "delta"
      : mode === "pareto" || mode === "ratio-bar"
        ? "weight"
        : "signedValue",
  );
  const baseField = role(props, "base"),
    totalField = role(props, "total");
  const dat = sameCanvasDataset([cat, value, baseField, totalField]);
  if (
    !cat ||
    !value ||
    !dat ||
    (baseField && baseField.column.unit !== value.column.unit) ||
    (totalField && totalField.column.unit !== value.column.unit)
  )
    return null;
  const rows = dat.rows.flatMap((row) => {
    const count = number(value, row);
    return count != null
      ? [
          {
            row,
            key: canvasFieldValue(cat, row),
            count,
            start: number(baseField, row),
            end: number(totalField, row),
          },
        ]
      : [];
  });
  return { cat, value, dat, rows };
}

function divergingRows(props: CanvasPlotProps): CanvasBarsScene | null {
  const base = measured(props);
  if (!base) return null;
  const { cat, value, rows } = base;
  const shown = cappedRows(cat, rows, dataCap(props, 18));
  const previous = referenceByRow(props, value);
  const referenceOf = (row: DatasetRow): Record<string, ReferenceCell> => {
    const cell = previous?.get(createDatasetKey(row.key));
    return cell ? { v: cell } : {};
  };
  return {
    kind: "rows",
    mode: "diverging-bar",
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
    unitName: unit(value),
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

function columns(props: CanvasPlotProps): CanvasBarsScene | null {
  const mode = props.model.presetId;
  if (mode !== "waterfall" && mode !== "pareto") return null;
  const base = measured(props);
  if (!base) return null;
  const { cat, value, dat, rows } = base;
  if (mode === "pareto") {
    if (!hasCanvasCompletePartition(value)) return null;
    if (rows.length !== dat.rows.length || rows.some(({ count }) => count < 0))
      return null;
    rows.sort(
      (a, b) =>
        b.count - a.count ||
        createDatasetKey([a.key]).localeCompare(createDatasetKey([b.key])),
    );
  } else
    rows.sort((a, b) => {
      const ca = a.key,
        cb = b.key;
      if (
        ca.kind === "value" &&
        cb.kind === "value" &&
        typeof ca.value === "number" &&
        typeof cb.value === "number"
      )
        return ca.value - cb.value;
      return createDatasetKey([ca]).localeCompare(createDatasetKey([cb]));
    });
  const total =
    mode === "pareto" ? rows.reduce((sum, { count }) => sum + count, 0) : 0;
  const share = mode === "pareto" && total > 0;
  const previous = referenceByRow(props, value);
  const previousOf = (row: DatasetRow) =>
    previous ? previous.get(createDatasetKey(row.key)) : undefined;
  let running = 0,
    cumulative = 0;
  const bounded = rows.map((entry) => {
    const from = mode === "waterfall" ? (entry.start ?? running) : 0;
    const to =
      mode === "waterfall" ? (entry.end ?? from + entry.count) : entry.count;
    running = to;
    cumulative += entry.count;
    return { ...entry, from, to, cumulative };
  });
  if (bounded.some(({ from, to }) => !Number.isFinite(from + to))) return null;
  const shown = cappedRows(cat, bounded, dataCap(props, 18));
  // The previous period's columns: a waterfall steps through its own running
  // total, over every row so a capped view starts where it left off.
  const referenced = new Map<DatasetRow, readonly [number, number]>();
  const bases = referenceByRow(props, role(props, "base")),
    totals = referenceByRow(props, role(props, "total"));
  let previousRunning = 0;
  for (const { row } of bounded) {
    const cell = previousOf(row);
    if (!cell) continue;
    const key = createDatasetKey(row.key);
    const from =
      mode === "waterfall" ? (bases?.get(key)?.value ?? previousRunning) : 0;
    const to =
      mode === "waterfall"
        ? (totals?.get(key)?.value ?? from + cell.value)
        : cell.value;
    previousRunning = to;
    if (Number.isFinite(from + to)) referenced.set(row, [from, to]);
  }
  const valueName =
    canvasFieldOverride(value, props.model.visual)?.label ?? value.column.label;
  const previousName = chartReferenceLabels(props.messages).previous;
  // The axis fits the columns drawn.
  return {
    kind: "columns",
    mode,
    axis: plotValueAxis(
      range(
        shown.flatMap(({ row, from, to }) => [
          from,
          to,
          ...(referenced.get(row) ?? []),
        ]),
        true,
      ),
      5,
      false,
    ),
    format: (v) => tickText(props, value, v),
    shareFormat: (v) =>
      new Intl.NumberFormat(props.locale, { style: "percent" }).format(v),
    unitName: unit(value),
    primary: PRIMARY,
    shareColor: SHARE,
    comparison: COMPARISON,
    legend:
      share || referenced.size
        ? [
            // A name the user gave the field in the editor wins.
            {
              key: "value",
              label: valueName,
              color: mode === "waterfall" ? POSITIVE : PRIMARY,
            },
            ...(referenced.size
              ? [
                  {
                    key: "previous",
                    label: previousName ?? valueName,
                    color: COMPARISON,
                  },
                ]
              : []),
            ...(share ? [{ key: "share", label: "Σ %", color: SHARE }] : []),
          ]
        : [],
    shown: [shown.length, rows.length],
    columns: shown.map(({ row, count, from, to, cumulative: sum }) => {
      const color =
        mode === "waterfall" ? (count < 0 ? NEGATIVE : POSITIVE) : PRIMARY;
      return {
        key: createDatasetKey(row.key),
        label: tickLabel(props, cat, row),
        from,
        to,
        range: from <= to ? [from, to] : [to, from],
        color,
        share: share ? sum / total : undefined,
        reference: referenced.get(row),
        tip: tipOf(props, label(props, cat, row), row, value, color, [
          ...(previous
            ? referenceTipRows(
                props,
                "value",
                count,
                previousOf(row),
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
        ]),
        select: selectCategory(cat, row),
      };
    }),
  };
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
  const restLabel = share.unlisted ? copy.fullCategoryOther : copy.other;
  const previous = referenceByRow(props, value);
  const previousTotal = previous
    ? [...previous.values()].reduce((sum, cell) => sum + cell.value, 0)
    : 0;
  const polarity = polarityOf(props, value);
  let previousRunning = 0;
  return {
    kind: "ratio",
    end: "100%",
    segments: [
      ...rows.map(({ row, key, count }, index) => {
        const color = canvasCategoryAppearance(
          cat.column.dimensionIdentity ?? cat.column.id,
          [key],
          { index, count: rows.length },
        ).color;
        const refColor = canvasComparisonColor(index, rows.length);
        const cell = previous?.get(createDatasetKey(row.key));
        let reference: readonly [number, number] | undefined;
        if (cell && previousTotal > 0) {
          const from = previousRunning / previousTotal;
          previousRunning += cell.value;
          reference = [from, previousRunning / previousTotal];
        }
        return {
          key: `s${index}`,
          share: count / total,
          color,
          reference,
          refColor,
          tip: tipOf(props, label(props, cat, row), row, value, color, [
            { label: "%", value: percent(props, count / total), color },
            ...(previous
              ? referenceTipRows(
                  props,
                  "value",
                  count,
                  cell,
                  refColor,
                  polarity,
                )
              : []),
          ]),
          select: selectCategory(cat, row),
        };
      }),
      ...(share.rest > 0
        ? [
            {
              key: "rest",
              share: share.rest / total,
              color: OTHER_COLOR,
              refColor: OTHER_COLOR,
              tip: {
                title: restLabel,
                rows: [
                  {
                    label: "%",
                    value: percent(props, share.rest / total),
                    color: OTHER_COLOR,
                  },
                ],
              } satisfies PlotTip,
            },
          ]
        : []),
    ],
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
    case "pareto":
      return columns(props);
    case "ratio-bar":
      return ratio(props);
    default:
      return null;
  }
}

/** The legend under each scene: ratio names its segments, columns their lines. */
function barsLegend(props: CanvasPlotProps, scene: CanvasBarsScene) {
  if (scene.kind === "ratio") {
    // The bar has no labels of its own, so the legend names each colour,
    // each row's segment as its list row reads.
    const base = measured(props);
    return plotLegend(
      props,
      scene.segments.map(({ key, color, tip }) => {
        const row = /^s\d+$/.test(key)
          ? base?.rows[Number(key.slice(1))]?.row
          : undefined;
        return {
          key,
          label: tip.title,
          color,
          content:
            base && row
              ? canvasValueContent(
                  base.cat,
                  row,
                  props.locale,
                  props.model.visual,
                )
              : undefined,
        };
      }),
    );
  }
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
  const { legend, more } = plotLegend(props, items);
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
