import {
  createDatasetKey,
  type DatasetRow,
  type DatasetValue,
} from "@/lib/analytics/dataset";

import {
  canvasCategoryAppearance,
  canvasLegacySeriesColor,
  resolveCanvasColor,
} from "./canvas-palette";
import { CanvasLayerPlot } from "./canvas-plot-layer";
import type { CanvasPlotProps } from "./canvas-render";
import {
  type CanvasBoundField,
  canvasFieldValue,
  canvasInterval,
  canvasNumber,
  formatCanvasFieldCell,
  hasCanvasCompletePartition,
  sameCanvasDataset,
} from "./canvas-view-model";

const PRIMARY = resolveCanvasColor();
const COMPARISON = resolveCanvasColor({
  kind: "semanticRole",
  role: "comparison",
});
const POSITIVE = resolveCanvasColor({ kind: "semanticRole", role: "positive" });
const NEGATIVE = resolveCanvasColor({ kind: "semanticRole", role: "negative" });
const GRID = "var(--border)";
const LABEL = "var(--muted-foreground)";
type Glyph =
  | {
      type: "line";
      x1: number;
      y1: number;
      x2: number;
      y2: number;
      dashed?: boolean;
    }
  | { type: "rect"; x: number; y: number; width: number; height: number }
  | { type: "point"; x: number; y: number; r: number; shape?: string }
  | { type: "path"; path: string; strokeOnly?: boolean };
type Item = Glyph & {
  readonly key: string;
  readonly color: string;
  readonly text: string;
  readonly select?: { field: CanvasBoundField; value: DatasetValue };
};
interface Scene {
  readonly items: readonly Item[];
  readonly x: readonly { point: number; text: string }[];
  readonly y: readonly { point: number; text: string }[];
  readonly xName?: string;
  readonly yName?: string;
  readonly shown?: readonly [number, number];
}

const W = 500,
  H = 230,
  L = 76,
  T = 12,
  R = W - 15,
  B = H - 31;

function number(field: CanvasBoundField | undefined, row: DatasetRow) {
  return field
    ? (canvasNumber(canvasFieldValue(field, row), field.column)?.value ?? null)
    : null;
}
function label(
  props: CanvasPlotProps,
  f: CanvasBoundField | undefined,
  row: DatasetRow,
) {
  return !f
    ? ""
    : formatCanvasFieldCell(
        canvasFieldValue(f, row),
        props.locale,
        f,
        props.model.visual,
      );
}
function role(props: CanvasPlotProps, key: string) {
  return props.model.roles[key]?.[0];
}
function options(props: CanvasPlotProps) {
  return props.model.visual.mode === "preset" ? props.model.visual.options : {};
}
function selectCategory(field: CanvasBoundField | undefined, row: DatasetRow) {
  if (!field?.column.dimensionIdentity) return undefined;
  const value = canvasFieldValue(field, row);
  return value.kind === "value" && typeof value.value !== "object"
    ? { field, value }
    : undefined;
}
function range(values: readonly number[], zero = false): [number, number] {
  let lo = zero ? 0 : Infinity,
    hi = zero ? 0 : -Infinity;
  for (const value of values) {
    if (Number.isFinite(value)) {
      lo = Math.min(lo, value);
      hi = Math.max(hi, value);
    }
  }
  if (lo === Infinity) return [0, 1];
  if (hi === lo) {
    const delta = Math.max(Math.abs(lo) * 0.1, 1);
    if (zero && lo === 0) return [0, 1];
    return [lo - delta, hi + delta];
  }
  return [lo, hi];
}
function scale(
  domain: readonly [number, number],
  display: readonly [number, number],
) {
  const [lo, hi] = domain,
    [a, b] = display;
  return (n: number) => a + ((n - lo) / (hi - lo)) * (b - a);
}
function ticks(
  domain: readonly [number, number],
  map: (x: number) => number,
  locale: string,
) {
  return Array.from({ length: 5 }, (_, i) => {
    const v = domain[0] + ((domain[1] - domain[0]) * i) / 4;
    return {
      point: map(v),
      text: new Intl.NumberFormat(locale, {
        maximumFractionDigits: 3,
        notation: Math.abs(v) > 1e6 ? "compact" : "standard",
      }).format(v),
    };
  });
}
function unit(field: CanvasBoundField | undefined) {
  return field?.column.unit ?? field?.column.label;
}
function widthFor(count: number) {
  return (R - L) / Math.max(1, count);
}
function heightFor(count: number) {
  return (B - T) / Math.max(1, count);
}
function dataCap(props: CanvasPlotProps, base: number) {
  const choice = options(props).displayLimit;
  return props.focus
    ? Math.min(1000, choice ?? 1000)
    : Math.min(base, choice ?? base);
}

function xy(props: CanvasPlotProps): Scene | null {
  const xf = role(props, "x"),
    yf = role(props, "y"),
    sf = role(props, "size"),
    cf = role(props, "color"),
    lf = role(props, "label");
  const dataset = sameCanvasDataset([xf, yf, sf, cf, lf]);
  if (!dataset || !xf || !yf) return null;
  const all = dataset.rows.flatMap((row) => {
    const x = number(xf, row),
      y = number(yf, row),
      size = number(sf, row);
    return x == null || y == null || (sf && (size == null || size < 0))
      ? []
      : [{ row, x, y, size }];
  });
  const visible = all.slice(0, dataCap(props, 1000));
  const xd = range(all.map(({ x }) => x)),
    yd = range(all.map(({ y }) => y));
  const x = scale(xd, [L, R]),
    y = scale(yd, [B, T]);
  let max = 0;
  for (const each of all) max = Math.max(max, each.size ?? 0);
  return {
    x: ticks(xd, x, props.locale),
    y: ticks(yd, y, props.locale),
    xName: unit(xf),
    yName: unit(yf),
    shown: [visible.length, all.length],
    items: visible.flatMap(({ row, x: xx, y: yy, size }) => {
      const appearance = cf
        ? canvasCategoryAppearance(
            cf.column.dimensionIdentity ?? cf.column.id,
            [canvasFieldValue(cf, row)],
          )
        : null;
      const rr = sf
        ? max && size != null
          ? Math.sqrt(size / max) * 10
          : 0
        : 3;
      // A zero-size bubble is a true zero, not an invented minimum disk.
      if (rr === 0) return [];
      const text = [
        label(props, lf, row),
        label(props, xf, row),
        label(props, yf, row),
        label(props, sf, row),
        label(props, cf, row),
      ]
        .filter(Boolean)
        .join(" · ");
      return [
        {
          type: "point",
          key: createDatasetKey(row.key),
          color: appearance?.color ?? PRIMARY,
          text,
          x: x(xx),
          y: y(yy),
          r: rr,
          shape: appearance?.pointShape,
        },
      ];
    }),
  };
}

function pairs(props: CanvasPlotProps): Scene | null {
  const cat = role(props, "category");
  const before =
    role(props, "before") ?? role(props, "lower") ?? role(props, "value");
  const after = role(props, "after") ?? role(props, "upper");
  const dat = sameCanvasDataset([cat, before, after]);
  if (
    !before ||
    !cat ||
    !dat ||
    (after && before.column.unit !== after.column.unit)
  )
    return null;
  const all = dat.rows.flatMap((row) => {
    const a = number(before, row),
      b = after ? number(after, row) : 0;
    return a == null || b == null ? [] : [{ row, a, b }];
  });
  const shown = all.slice(0, dataCap(props, 16));
  const mode = props.model.presetId;
  if (mode === "range-bar" && all.some(({ a, b }) => a > b)) return null;
  const domain = range(
    all.flatMap(({ a, b }) => [a, b]),
    mode === "lollipop",
  );
  const units = unit(before);
  if (mode === "slope") {
    const y = scale(domain, [B, T]);
    return {
      x: [
        { point: L + 16, text: before.column.label },
        { point: R - 16, text: after?.column.label ?? "" },
      ],
      y: ticks(domain, y, props.locale),
      yName: units,
      shown: [shown.length, all.length],
      items: shown.flatMap<Item>(({ row, a, b }) => {
        const key = createDatasetKey(row.key),
          cell = canvasFieldValue(cat, row);
        const color = canvasCategoryAppearance(
          cat.column.dimensionIdentity ?? cat.column.id,
          [cell],
        ).color;
        const text = `${label(props, cat, row)} · ${label(props, before, row)} → ${label(props, after, row)}`;
        const sel = selectCategory(cat, row);
        return [
          {
            type: "line",
            key: `${key}line`,
            color,
            text,
            x1: L + 16,
            y1: y(a),
            x2: R - 16,
            y2: y(b),
            select: sel,
          },
          {
            type: "point",
            key: `${key}a`,
            color,
            text,
            x: L + 16,
            y: y(a),
            r: 3,
            select: sel,
          },
          {
            type: "point",
            key: `${key}b`,
            color,
            text,
            x: R - 16,
            y: y(b),
            r: 3,
            select: sel,
          },
        ];
      }),
    };
  }
  const x = scale(domain, [L, R]);
  const height = heightFor(shown.length);
  return {
    x: ticks(domain, x, props.locale),
    y: shown.map(({ row }, i) => ({
      point: T + (i + 0.5) * height,
      text: label(props, cat, row),
    })),
    xName: units,
    shown: [shown.length, all.length],
    items: shown.flatMap<Item>(({ row, a, b }, i) => {
      const key = createDatasetKey(row.key),
        cell = canvasFieldValue(cat, row);
      const color = canvasCategoryAppearance(
        cat.column.dimensionIdentity ?? cat.column.id,
        [cell],
      ).color;
      const text = [
        label(props, cat, row),
        label(props, before, row),
        label(props, after, row),
      ]
        .filter(Boolean)
        .join(" · ");
      const sel = selectCategory(cat, row),
        yy = T + (i + 0.5) * height;
      if (mode === "range-bar")
        return [
          {
            type: "rect",
            key,
            color,
            text,
            x: x(a),
            y: yy - height * 0.25,
            width: x(b) - x(a),
            height: height * 0.5,
            select: sel,
          },
        ];
      return [
        {
          type: "line",
          key: `${key}line`,
          color,
          text,
          x1: x(a),
          y1: yy,
          x2: x(b),
          y2: yy,
          select: sel,
        },
        {
          type: "point",
          key: `${key}a`,
          color,
          text,
          x: x(a),
          y: yy,
          r: 3,
          select: sel,
        },
        ...(after
          ? [
              {
                type: "point" as const,
                key: `${key}b`,
                color: COMPARISON,
                text,
                x: x(b),
                y: yy,
                r: 3,
                select: sel,
              },
            ]
          : []),
      ];
    }),
  };
}

function horizontalCategory(props: CanvasPlotProps): Scene | null {
  const cat = role(props, "category"),
    series = role(props, "series");
  const fields = props.model.roles.value ?? [];
  const dataset = sameCanvasDataset([cat, series, ...fields]);
  if (
    !dataset ||
    !cat ||
    !fields.length ||
    fields.some((f) => f.column.unit !== fields[0]?.column.unit)
  )
    return null;
  const option = options(props).stack;
  const stacked = option === "stacked" || option === "percent";
  if (
    stacked &&
    (!series ||
      fields.length !== 1 ||
      !fields[0] ||
      !hasCanvasCompletePartition(fields[0]))
  )
    return null;
  const grouped = new Map<
    string,
    {
      row: DatasetRow;
      parts: Map<number, { value: number; color: string; text: string }>;
    }
  >();
  const keys = new Map<string, number>();
  for (const row of dataset.rows) {
    const catCell = canvasFieldValue(cat, row);
    if (catCell.kind !== "value") continue;
    const groupKey = createDatasetKey([catCell]);
    const group = grouped.get(groupKey) ?? { row, parts: new Map() };
    const seriesCell = series ? canvasFieldValue(series, row) : null;
    for (const field of fields) {
      const value = number(field, row);
      if (value === null) continue;
      if (stacked && value < 0) return null;
      const key = JSON.stringify([
        field.ref.fieldId,
        seriesCell ? createDatasetKey([seriesCell]) : null,
      ]);
      const index = keys.get(key) ?? keys.size;
      if (!keys.has(key)) {
        if (index >= 8) return null;
        keys.set(key, index);
      }
      if (group.parts.has(index)) return null;
      const typedKey = seriesCell
        ? [seriesCell]
        : [{ kind: "value" as const, value: field.ref.fieldId }];
      const color =
        fields.length === 1 && !series
          ? PRIMARY
          : canvasCategoryAppearance(
              series?.column.dimensionIdentity ??
                cat.column.dimensionIdentity ??
                cat.column.id,
              typedKey,
            ).color;
      group.parts.set(index, {
        value,
        color,
        text: [
          label(props, cat, row),
          series ? label(props, series, row) : null,
          field.column.label,
          label(props, field, row),
        ]
          .filter(Boolean)
          .join(" / "),
      });
    }
    grouped.set(groupKey, group);
  }
  const groups = [...grouped.entries()];
  const visible = groups.slice(0, dataCap(props, 16));
  let min = 0,
    max = 0;
  for (const [, group] of groups) {
    if (stacked) {
      max = Math.max(
        max,
        [...group.parts.values()].reduce(
          (total, part) => total + part.value,
          0,
        ),
      );
    } else
      for (const part of group.parts.values()) {
        min = Math.min(min, part.value);
        max = Math.max(max, part.value);
      }
  }
  if (!Number.isFinite(min) || !Number.isFinite(max)) return null;
  const domain: readonly [number, number] =
    option === "percent" ? [0, 1] : range([min, max], true);
  const x = scale(domain, [L, R]),
    band = heightFor(visible.length),
    items: Item[] = [];
  for (const [i, [key, group]] of visible.entries()) {
    let offset = 0;
    const total = [...group.parts.values()].reduce(
      (sum, part) => sum + part.value,
      0,
    );
    for (const [index, part] of [...group.parts.entries()].sort(
      ([a], [b]) => a - b,
    )) {
      const frac =
        option === "percent"
          ? total > 0
            ? part.value / total
            : 0
          : part.value;
      const from = stacked ? offset : 0,
        to = from + frac;
      if (stacked) offset = to;
      const bucket = stacked ? band : band / Math.max(1, keys.size),
        y = T + i * band + (stacked ? 0 : index * bucket);
      items.push({
        type: "rect",
        key: key + "-" + index,
        color: part.color,
        text: part.text,
        x: Math.min(x(from), x(to)),
        y: y + bucket * 0.15,
        width: Math.abs(x(to) - x(from)),
        height: bucket * 0.7,
        select: selectCategory(cat, group.row),
      });
    }
  }
  return {
    x: ticks(domain, x, props.locale),
    y: visible.map(([, group], i) => ({
      point: T + (i + 0.5) * band,
      text: label(props, cat, group.row),
    })),
    xName: option === "percent" ? "%" : unit(fields[0]),
    shown: [visible.length, groups.length],
    items,
  };
}

function category(props: CanvasPlotProps): Scene | null {
  const mode = props.model.presetId;
  const cat = role(props, mode === "waterfall" ? "order" : "category");
  const value = role(
    props,
    mode === "waterfall"
      ? "delta"
      : mode === "pareto" || mode === "ratio-bar"
        ? "weight"
        : mode === "diverging-bar"
          ? "signedValue"
          : "value",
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
  const projected = dat.rows.flatMap((row) => {
    const count = number(value, row),
      key = canvasFieldValue(cat, row);
    const start = number(baseField, row),
      end = number(totalField, row);
    return count != null ? [{ row, key, count, start, end }] : [];
  });
  if (mode === "pareto" || mode === "ratio-bar") {
    if (!props.model.legacy && !hasCanvasCompletePartition(value)) return null;
    if (
      projected.length !== dat.rows.length ||
      projected.some((item) => item.count < 0)
    )
      return null;
  }
  if (mode === "pareto")
    projected.sort(
      (a, b) =>
        b.count - a.count ||
        createDatasetKey([a.key]).localeCompare(createDatasetKey([b.key])),
    );
  if (mode === "waterfall")
    projected.sort((a, b) => {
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
  const items: Item[] = [];
  const total =
    mode === "pareto" || mode === "ratio-bar"
      ? projected.reduce((sum, v) => sum + v.count, 0)
      : 0;
  const visible =
    mode === "ratio-bar" ? projected : projected.slice(0, dataCap(props, 18));
  if (mode === "ratio-bar") {
    if (!(total > 0 && Number.isFinite(total))) return null;
    let at = L;
    for (const [index, item] of visible.entries()) {
      const width = (item.count / total) * (R - L);
      const color = props.model.legacy
        ? canvasLegacySeriesColor(index, visible.length, true, false)
        : canvasCategoryAppearance(
            cat.column.dimensionIdentity ?? cat.column.id,
            [item.key],
          ).color;
      items.push({
        type: "rect",
        key: createDatasetKey(item.row.key),
        color,
        text: `${label(props, cat, item.row)} · ${label(props, value, item.row)}`,
        x: at,
        y: T + (B - T) * 0.25,
        width,
        height: (B - T) * 0.5,
        select: selectCategory(cat, item.row),
      });
      at += width;
    }
    return {
      x: [
        { point: L, text: "0%" },
        {
          point: R,
          text:
            props.model.legacy && dat.metadata.completeness !== "complete"
              ? "100%*"
              : "100%",
        },
      ],
      y: [],
      items,
      shown: [visible.length, projected.length],
    };
  }
  if (
    mode === "diverging-bar" ||
    (mode === "category-bar" && options(props).orientation === "horizontal")
  ) {
    const domain = range(
      projected.map(({ count }) => count),
      true,
    );
    const x = scale(domain, [L, R]),
      h = heightFor(visible.length);
    return {
      x: ticks(domain, x, props.locale),
      y: visible.map(({ row }, i) => ({
        point: T + (i + 0.5) * h,
        text: label(props, cat, row),
      })),
      xName: unit(value),
      shown: [visible.length, projected.length],
      items: visible.map(({ row, count }, i) => ({
        type: "rect",
        key: createDatasetKey(row.key),
        color:
          mode === "diverging-bar"
            ? count >= 0
              ? POSITIVE
              : NEGATIVE
            : PRIMARY,
        text: `${label(props, cat, row)} · ${label(props, value, row)}`,
        x: Math.min(x(0), x(count)),
        y: T + i * h + h * 0.2,
        width: Math.abs(x(count) - x(0)),
        height: h * 0.6,
        select: selectCategory(cat, row),
      })),
    };
  }
  const width = widthFor(visible.length);
  let running = 0;
  let cumulative = 0;
  const withBoundaries = projected.map((entry) => {
    const from = mode === "waterfall" ? (entry.start ?? running) : 0;
    const to =
      mode === "waterfall" ? (entry.end ?? from + entry.count) : entry.count;
    running = to;
    cumulative += entry.count;
    return { ...entry, from, to, cumulative };
  });
  if (
    withBoundaries.some(
      ({ from, to }) => !Number.isFinite(from) || !Number.isFinite(to),
    )
  )
    return null;
  const domain = range(
    withBoundaries.flatMap(({ from, to }) => [from, to]),
    true,
  );
  const y = scale(domain, [B, T]);
  const percentage = scale([0, 1], [B, T]);
  for (const [i, { row, count, from, to, cumulative: sum }] of withBoundaries
    .slice(0, visible.length)
    .entries()) {
    const key = createDatasetKey(row.key);
    const text = [
      label(props, cat, row),
      label(props, value, row),
      mode === "pareto" && total > 0
        ? new Intl.NumberFormat(props.locale, { style: "percent" }).format(
            sum / total,
          )
        : null,
    ]
      .filter(Boolean)
      .join(" · ");
    const xx = L + i * width;
    items.push({
      type: "rect",
      key,
      color: mode === "waterfall" ? (count < 0 ? NEGATIVE : POSITIVE) : PRIMARY,
      text,
      x: xx + width * 0.16,
      y: Math.min(y(from), y(to)),
      width: width * 0.68,
      height: Math.abs(y(to) - y(from)),
      select: selectCategory(cat, row),
    });
    const prior = withBoundaries[i - 1];
    if (mode === "waterfall" && prior)
      items.push({
        type: "line",
        key: `${key}connector`,
        color: LABEL,
        text,
        x1: xx - width * 0.16,
        y1: y(prior.to),
        x2: xx + width * 0.16,
        y2: y(from),
        dashed: true,
      });
    if (mode === "pareto" && total > 0) {
      items.push({
        type: "point",
        key: `${key}share`,
        color: COMPARISON,
        text,
        x: xx + width * 0.5,
        y: percentage(sum / total),
        r: 3,
      });
      if (prior)
        items.push({
          type: "line",
          key: `${key}shareline`,
          color: COMPARISON,
          text,
          x1: xx - width * 0.5,
          y1: percentage(prior.cumulative / total),
          x2: xx + width * 0.5,
          y2: percentage(sum / total),
        });
    }
  }
  return {
    x: visible.map(({ row }, i) => ({
      point: L + (i + 0.5) * width,
      text: label(props, cat, row),
    })),
    y: ticks(domain, y, props.locale),
    yName: unit(value),
    items,
    shown: [visible.length, projected.length],
  };
}

function distribution(props: CanvasPlotProps): Scene | null {
  const mode = props.model.presetId;
  const series = role(props, "series") ?? role(props, "group");
  const example = role(props, "value");
  const bin = role(props, "bin");
  const y = role(
    props,
    mode === "histogram"
      ? "frequency"
      : mode === "cdf"
        ? "cumulativeRatio"
        : "density",
  );
  const dataset = sameCanvasDataset([series, example, bin, y]);
  if (!dataset || !y || (!bin && !example)) return null;
  const intervalSibling =
    example &&
    dataset.columns.find(
      ({ id, type }) =>
        type === "interval" &&
        id === example.ref.fieldId.replace(/_value$/, "_bin"),
    );
  const inferredBin = intervalSibling
    ? {
        ref: { datasetId: dataset.id, fieldId: intervalSibling.id },
        column: intervalSibling,
        dataset,
      }
    : undefined;
  const xInterval = bin ?? inferredBin;
  const groups = new Map<
    string,
    {
      color: string;
      name: string;
      rows: { row: DatasetRow; first: number; last: number; height: number }[];
    }
  >();
  for (const row of dataset.rows) {
    const v = number(y, row),
      point = number(example, row);
    const ed = xInterval
      ? canvasInterval(canvasFieldValue(xInterval, row))
      : null;
    if (
      v == null ||
      v < 0 ||
      (mode === "cdf" && v > 1) ||
      (!ed && point == null)
    )
      continue;
    const first = ed?.lower ?? point!,
      last = ed?.upper ?? point!;
    if (mode === "histogram" && (!(last > first) || !ed)) return null;
    const value = series ? canvasFieldValue(series, row) : null;
    const key = value ? createDatasetKey([value]) : "series";
    const group = groups.get(key) ?? {
      color: value
        ? canvasCategoryAppearance(
            series?.column.dimensionIdentity ?? "distribution",
            [value],
          ).color
        : PRIMARY,
      name: series ? label(props, series, row) : y.column.label,
      rows: [],
    };
    const height = mode === "histogram" ? v / (last - first) : v;
    if (!Number.isFinite(height)) return null;
    group.rows.push({ row, first, last, height });
    groups.set(key, group);
    if (groups.size > 8) return null;
  }
  if (!groups.size) return null;
  const full = [...groups.values()].flatMap((g) => g.rows);
  const xd = range(full.flatMap(({ first, last }) => [first, last])),
    yd =
      mode === "cdf"
        ? ([0, 1] as const)
        : range(
            full.map(({ height }) => height),
            true,
          );
  const x = scale(xd, [L, R]),
    yScale = scale(yd, [B, T]);
  const items: Item[] = [];
  const bandHeight = (B - T) / groups.size;
  const groupTicks = [...groups.values()].map((group, i) => ({
    point: T + bandHeight * (i + 0.5),
    text: group.name,
  }));
  for (const [groupIndex, [groupId, group]] of [
    ...groups.entries(),
  ].entries()) {
    group.rows.sort((a, b) => a.first - b.first || a.last - b.last);
    if (
      group.rows.some(
        (cell, i) =>
          i > 0 && cell.first < (group.rows[i - 1]?.last ?? -Infinity),
      )
    )
      return null;
    if (
      mode === "cdf" &&
      group.rows.some(
        (cell, i) => i > 0 && cell.height < (group.rows[i - 1]?.height ?? 0),
      )
    )
      return null;
    for (const [i, v] of group.rows.entries()) {
      const key = JSON.stringify([groupId, i]);
      const text = [
        label(props, series, v.row),
        label(props, xInterval ?? example, v.row),
        label(props, y, v.row),
      ]
        .filter(Boolean)
        .join(" · ");
      if (mode === "histogram")
        items.push({
          type: "rect",
          key,
          color: group.color,
          text,
          x: x(v.first),
          y: yScale(v.height),
          width: x(v.last) - x(v.first),
          height: B - yScale(v.height),
        });
      else if (mode === "cdf") {
        const previous = group.rows[i - 1];
        if (previous) {
          items.push({
            type: "line",
            key: `${key}pre`,
            color: group.color,
            text,
            x1: x(previous.last),
            x2: x(v.last),
            y1: yScale(previous.height),
            y2: yScale(previous.height),
          });
          items.push({
            type: "line",
            key: `${key}jump`,
            color: group.color,
            text,
            x1: x(v.last),
            x2: x(v.last),
            y1: yScale(previous.height),
            y2: yScale(v.height),
          });
        }
        items.push({
          type: "point",
          key,
          color: group.color,
          text,
          x: x(v.last),
          y: yScale(v.height),
          r: 2,
        });
      } else if (mode === "violin") {
        const axis = groupTicks[groupIndex]?.point ?? (B + T) / 2;
        const half = bandHeight * 0.43 * Math.min(1, v.height / (yd[1] || 1));
        const prev = group.rows[i - 1];
        if (xInterval)
          items.push({
            type: "rect",
            key,
            color: group.color,
            text,
            x: x(v.first),
            y: axis - half,
            width: x(v.last) - x(v.first),
            height: 2 * half,
          });
        else if (prev) {
          const previousHalf = (bandHeight * 0.43 * prev.height) / (yd[1] || 1);
          items.push({
            type: "path",
            key,
            color: group.color,
            text,
            path: `M${x(prev.last)},${axis - previousHalf}L${x(v.last)},${axis - half}L${x(v.last)},${axis + half}L${x(prev.last)},${axis + previousHalf}Z`,
          });
        }
      } else if (xInterval)
        items.push({
          type: "rect",
          key,
          color: group.color,
          text,
          x: x(v.first),
          y: yScale(v.height),
          width: x(v.last) - x(v.first),
          height: B - yScale(v.height),
        });
      else {
        const prev = group.rows[i - 1];
        if (prev)
          items.push({
            type: "line",
            key,
            color: group.color,
            text,
            x1: x(prev.last),
            x2: x(v.last),
            y1: yScale(prev.height),
            y2: yScale(v.height),
          });
      }
    }
  }
  return {
    x: ticks(xd, x, props.locale),
    y: mode === "violin" ? groupTicks : ticks(yd, yScale, props.locale),
    xName: unit(xInterval ?? example),
    yName:
      mode === "histogram"
        ? `${y.column.label} / ${unit(xInterval) ?? "Δ"}`
        : unit(y),
    items,
  };
}

function box(props: CanvasPlotProps): Scene | null {
  const group = role(props, "group"),
    lo = role(props, "lower"),
    hi = role(props, "upper"),
    q1 = role(props, "q1"),
    q3 = role(props, "q3"),
    m = role(props, "median");
  const dataset = sameCanvasDataset([group, lo, hi, q1, q3, m]);
  if (
    !dataset ||
    !lo ||
    !hi ||
    !q1 ||
    !q3 ||
    !m ||
    [hi, q1, q3, m].some((f) => f.column.unit !== lo.column.unit)
  )
    return null;
  const items: Item[] = [];
  const summaries = dataset.rows.flatMap((row) => {
    const lower = number(lo, row),
      first = number(q1, row),
      median = number(m, row),
      third = number(q3, row),
      upper = number(hi, row);
    return lower == null ||
      first == null ||
      median == null ||
      third == null ||
      upper == null
      ? []
      : [{ row, lower, first, median, third, upper }];
  });
  if (
    summaries.some(
      ({ lower, first, median, third, upper }) =>
        lower > first || first > median || median > third || third > upper,
    )
  )
    return null;
  const visible = summaries.slice(0, dataCap(props, 16));
  const xd = range(summaries.flatMap(({ lower, upper }) => [lower, upper]));
  const x = scale(xd, [L, R]),
    h = heightFor(visible.length);
  for (const [
    i,
    { row, lower, first, median, third, upper },
  ] of visible.entries()) {
    const key = createDatasetKey(row.key),
      mid = T + (i + 0.5) * h,
      labelText = [
        label(props, group, row),
        ...([lo, q1, m, q3, hi] as const).map((f) => label(props, f, row)),
      ].join(" · ");
    items.push({
      type: "line",
      key: `${key}whiskers`,
      color: PRIMARY,
      text: labelText,
      x1: x(lower),
      y1: mid,
      x2: x(upper),
      y2: mid,
    });
    for (const [j, v] of [lower, upper].entries())
      items.push({
        type: "line",
        key: `${key}tick${j}`,
        color: PRIMARY,
        text: labelText,
        x1: x(v),
        y1: mid - h * 0.18,
        x2: x(v),
        y2: mid + h * 0.18,
      });
    items.push({
      type: "rect",
      key: `${key}box`,
      color: PRIMARY,
      text: labelText,
      x: x(first),
      y: mid - h * 0.25,
      width: x(third) - x(first),
      height: h * 0.5,
    });
    items.push({
      type: "line",
      key: `${key}median`,
      color: COMPARISON,
      text: labelText,
      x1: x(median),
      y1: mid - h * 0.25,
      x2: x(median),
      y2: mid + h * 0.25,
    });
  }
  return {
    x: ticks(xd, x, props.locale),
    y: visible.map(({ row }, i) => ({
      point: T + (i + 0.5) * h,
      text: label(props, group, row),
    })),
    xName: unit(lo),
    items,
    shown: [visible.length, summaries.length],
  };
}

function GlyphShape({ glyph }: { readonly glyph: Item }) {
  switch (glyph.type) {
    case "line":
      return (
        <line
          x1={glyph.x1}
          x2={glyph.x2}
          y1={glyph.y1}
          y2={glyph.y2}
          stroke={glyph.color}
          strokeWidth={1.5}
          strokeDasharray={glyph.dashed ? "3 3" : undefined}
          vectorEffect="non-scaling-stroke"
        />
      );
    case "rect":
      return (
        <rect
          x={glyph.x}
          y={glyph.y}
          width={glyph.width}
          height={glyph.height}
          fill={glyph.color}
          fillOpacity={0.76}
          stroke={GRID}
          strokeWidth={0.45}
        />
      );
    case "path":
      return (
        <path
          d={glyph.path}
          fill={glyph.strokeOnly ? "none" : glyph.color}
          fillOpacity={0.72}
          stroke={glyph.color}
        />
      );
    case "point": {
      const { x, y, r, color } = glyph;
      // Equal area across shape variants; radius always calibrated from one shared area scale.
      if (glyph.shape === "square") {
        const a = Math.sqrt(Math.PI) * r;
        return (
          <rect x={x - a / 2} y={y - a / 2} width={a} height={a} fill={color} />
        );
      }
      if (glyph.shape === "diamond") {
        const a = Math.sqrt(Math.PI / 2) * r;
        return (
          <path
            d={`M${x},${y - a}L${x + a},${y}L${x},${y + a}L${x - a},${y}Z`}
            fill={color}
          />
        );
      }
      if (glyph.shape === "triangle") {
        const a = Math.sqrt(Math.PI / 2) * r;
        return (
          <path
            d={`M${x},${y - (4 * a) / 3}L${x + a},${y + (2 * a) / 3}L${x - a},${y + (2 * a) / 3}Z`}
            fill={color}
          />
        );
      }
      return <circle cx={x} cy={y} r={r} fill={color} />;
    }
  }
}

function NamedSvgPlot({
  scene,
  props,
}: {
  readonly scene: Scene;
  readonly props: CanvasPlotProps;
}) {
  const heading = props.model.presetId ?? "";
  const ticksX =
    scene.x.length > 7
      ? scene.x.filter((_, i) => i % Math.ceil(scene.x.length / 6) === 0)
      : scene.x;
  const ticksY =
    scene.y.length > 12
      ? scene.y.filter((_, i) => i % Math.ceil(scene.y.length / 10) === 0)
      : scene.y;
  const name = `${heading}${scene.xName ? " · " + scene.xName : ""}${scene.yName ? " · " + scene.yName : ""}`;
  return (
    <div className="flex min-h-0 flex-1 flex-col px-2 pb-2">
      <svg
        viewBox={`0 0 ${W} ${H}`}
        aria-label={name}
        className="min-h-0 w-full flex-1"
      >
        <title>{name}</title>
        {[...ticksY].map(({ point, text }, i) => (
          <g key={i}>
            <line
              x1={L}
              x2={R}
              y1={point}
              y2={point}
              stroke={GRID}
              strokeWidth={0.5}
            />
            <text
              x={L - 5}
              y={point + 3}
              textAnchor="end"
              fill={LABEL}
              fontSize={10}
            >
              <title>{text}</title>
              {text.length > 11 ? text.slice(0, 10) + "…" : text}
            </text>
          </g>
        ))}
        {ticksX.map(({ point, text }, i) => (
          <g key={i}>
            <line
              x1={point}
              x2={point}
              y1={T}
              y2={B}
              stroke={GRID}
              strokeWidth={0.5}
            />
            <text
              x={point}
              y={B + 14}
              textAnchor="middle"
              fill={LABEL}
              fontSize={10}
            >
              <title>{text}</title>
              {text.length > 11 ? text.slice(0, 10) + "…" : text}
            </text>
          </g>
        ))}
        {scene.xName ? (
          <text
            x={(L + R) / 2}
            y={B + 28}
            textAnchor="middle"
            fill={LABEL}
            fontSize={10}
          >
            {scene.xName}
          </text>
        ) : null}
        {scene.yName ? (
          <text x={9} y={T + 3} fill={LABEL} fontSize={10}>
            {scene.yName}
          </text>
        ) : null}
        {scene.items.map((item) => {
          const sel = item.select;
          const click =
            sel && props.onSelect
              ? () =>
                  props.onSelect?.({
                    kind: "category",
                    field: sel.field.ref,
                    values: [sel.value],
                  })
              : undefined;
          return (
            <g
              key={item.key}
              data-canvas-mark={item.type}
              aria-label={item.text}
              role={click ? "button" : "img"}
              tabIndex={click ? 0 : undefined}
              onClick={click}
              onKeyDown={
                click
                  ? (e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        click();
                      }
                    }
                  : undefined
              }
            >
              <title>{item.text}</title>
              <GlyphShape glyph={item} />
            </g>
          );
        })}
      </svg>
      {scene.shown && scene.shown[0] !== scene.shown[1] ? (
        <p className="text-right text-xs text-muted-foreground">
          {scene.shown[0]}/{scene.shown[1]}
        </p>
      ) : null}
    </div>
  );
}

export function CanvasCartesianPlot(props: CanvasPlotProps) {
  const mode = props.model.presetId;
  if (
    mode === null ||
    [
      "line",
      "area",
      "time-bar",
      "step",
      "combo",
      "range-band",
      "bump",
      "streamgraph",
    ].includes(mode)
  )
    return <CanvasLayerPlot {...props} />;
  if (mode === "category-bar" && options(props).orientation !== "horizontal")
    return <CanvasLayerPlot {...props} />;
  let scene: Scene | null;
  switch (mode) {
    case "scatter":
    case "bubble":
      scene = xy(props);
      break;
    case "slope":
    case "dumbbell":
    case "lollipop":
    case "range-bar":
      scene = pairs(props);
      break;
    case "category-bar":
      scene = horizontalCategory(props);
      break;
    case "diverging-bar":
    case "waterfall":
    case "pareto":
    case "ratio-bar":
      scene = category(props);
      break;
    case "histogram":
    case "violin":
    case "cdf":
    case "density":
      scene = distribution(props);
      break;
    case "box-plot":
      scene = box(props);
      break;
    default:
      scene = null;
  }
  return scene && scene.items.length ? (
    <NamedSvgPlot scene={scene} props={props} />
  ) : (
    <p className="px-4 text-sm text-muted-foreground">
      {props.model.datasets.some(({ rows }) => rows.length)
        ? props.messages.customDashboards.card.unsupported
        : props.messages.common.noData}
    </p>
  );
}
