import { type ReactNode, useId } from "react";

import {
  createDatasetKey,
  type DatasetRow,
  type DatasetValue,
} from "@/lib/analytics/dataset";
import type { CardSize } from "@/lib/custom-dashboards/contract/sizes";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";

import { canvasChartLabel } from "./canvas-editor-copy";
import {
  canvasCategoryAppearance,
  canvasContinuousColor,
  resolveCanvasColor,
} from "./canvas-palette";
import {
  type CanvasBoundField,
  canvasFieldValue,
  canvasInterval,
  canvasNumber,
  type CanvasViewModel,
  formatCanvasCell,
  sameCanvasDataset,
} from "./canvas-view-model";

interface CanvasSpatialProps {
  readonly model: CanvasViewModel;
  readonly size: CardSize;
  readonly locale: Locale;
  readonly messages: AppMessages;
  readonly focus?: boolean;
}

const WIDTH = 480;
const HEIGHT = 252;
const PAD = 28;
const INSIDE_WIDTH = WIDTH - PAD * 2;
const INSIDE_HEIGHT = HEIGHT - PAD * 2;
const DAY = 86_400_000;

type LabeledCell = {
  readonly key: string;
  readonly label: string;
  readonly exact: string;
};
type ValueRow = LabeledCell & {
  readonly row: DatasetRow;
  readonly value: number | null;
};

function rowValue(field: CanvasBoundField, row: DatasetRow): number | null {
  return (
    canvasNumber(canvasFieldValue(field, row), field.column)?.value ?? null
  );
}

function label(
  field: CanvasBoundField,
  row: DatasetRow,
  locale: Locale,
): string {
  return formatCanvasCell(canvasFieldValue(field, row), locale, field.column);
}

function fieldKey(field: CanvasBoundField, row: DatasetRow): string {
  return createDatasetKey([canvasFieldValue(field, row)]);
}

function coordinate(values: readonly number[], value: number): number {
  if (values.length === 0) return 0;
  const min = Math.min(...values);
  const max = Math.max(...values);
  return max > min ? (value - min) / (max - min) : 0.5;
}

function layerColor(scope: string, key: readonly DatasetValue[]): string {
  return canvasCategoryAppearance(scope, key).color;
}

function AccessibleTable({
  title,
  rows,
  limit,
}: {
  readonly title: string;
  readonly rows: readonly LabeledCell[];
  readonly limit: number;
}) {
  return (
    <details className="max-h-48 overflow-auto px-2 text-xs">
      <summary className="cursor-pointer">
        {title} ({Math.min(limit, rows.length)}/{rows.length})
      </summary>
      <table className="w-full text-left">
        <caption className="sr-only">{title}</caption>
        <tbody>
          {rows.slice(0, limit).map((row) => (
            <tr key={row.key}>
              <th scope="row" className="font-normal">
                {row.label}
              </th>
              <td className="text-right tabular-nums">{row.exact}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </details>
  );
}

function ChartFrame({
  name,
  cells,
  focus,
  children,
  legend,
}: {
  readonly name: string;
  readonly cells: readonly LabeledCell[];
  readonly focus: boolean;
  readonly children: ReactNode;
  readonly legend?: ReactNode;
}) {
  const titleId = useId();
  return (
    <div className="flex h-full min-h-0 min-w-0 flex-col">
      <svg
        role="img"
        aria-labelledby={titleId}
        viewBox={`0 0 ${WIDTH} ${HEIGHT}`}
        className="h-full min-h-0 w-full"
      >
        <title id={titleId}>{name}</title>
        {children}
      </svg>
      {legend}
      <AccessibleTable title={name} rows={cells} limit={focus ? 1000 : 20} />
    </div>
  );
}

function mappedColor(field: CanvasBoundField | undefined, locale: Locale) {
  if (!field) return undefined;
  const quantitative = ["integer", "number", "decimal"].includes(
    field.column.type,
  );
  const numbers = quantitative
    ? field.dataset.rows.flatMap((row) => {
        const n = rowValue(field, row);
        return n == null ? [] : [n];
      })
    : [];
  const magnitude = Math.max(0, ...numbers.map(Math.abs));
  const signed = numbers.some((n) => n < 0);
  return (row: DatasetRow) => {
    const cell = canvasFieldValue(field, row);
    const numeric = quantitative ? rowValue(field, row) : null;
    const missing = cell.kind !== "value" || (quantitative && numeric == null);
    const appearance = canvasCategoryAppearance(
      field.column.dimensionIdentity ?? field.column.id,
      [cell],
    );
    const color = missing
      ? resolveCanvasColor({ kind: "semanticRole", role: "missing" })
      : numeric == null
        ? appearance.color
        : signed
          ? resolveCanvasColor({
              kind: "semanticRole",
              role:
                numeric < 0 ? "negative" : numeric > 0 ? "positive" : "neutral",
            })
          : canvasContinuousColor(coordinate(numbers, numeric));
    return {
      color,
      opacity:
        signed && numeric != null && numeric !== 0 && magnitude > 0
          ? 0.3 + (0.7 * Math.abs(numeric)) / magnitude
          : 1,
      missing,
      pattern: !quantitative && !missing ? appearance.linePattern : undefined,
      text: `${field.column.label}: ${label(field, row, locale)}`,
    };
  };
}

function strokeDash(pattern: string | undefined) {
  return pattern === "dash"
    ? "5 2"
    : pattern === "dot"
      ? "1 2"
      : pattern === "dash-dot"
        ? "5 2 1 2"
        : undefined;
}

function LayoutRect({
  x,
  y,
  width,
  height,
  color,
  text,
  hatch,
  appearance,
}: {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly color: string;
  readonly text: string;
  readonly hatch?: boolean;
  readonly appearance?: ReturnType<NonNullable<ReturnType<typeof mappedColor>>>;
}) {
  const pattern = useId();
  if (!(width > 0 && height > 0)) return null;
  return (
    <g>
      {hatch && (
        <defs>
          <pattern
            id={pattern}
            width="5"
            height="5"
            patternUnits="userSpaceOnUse"
          >
            <path d="M0 5L5 0" stroke="var(--border)" />
          </pattern>
        </defs>
      )}
      <rect
        x={x}
        y={y}
        width={width}
        height={height}
        fill={hatch ? `url(#${pattern})` : color}
        fillOpacity={appearance?.opacity}
        strokeDasharray={strokeDash(appearance?.pattern)}
        stroke="var(--border)"
        strokeWidth="0.6"
      >
        <title>{text}</title>
      </rect>
    </g>
  );
}

function matrixPlot(
  { model, size, focus, locale }: CanvasSpatialProps,
  name: string,
): ReactNode {
  const x = model.roles[model.presetId === "histogram-2d" ? "binX" : "x"]?.[0];
  const y = model.roles[model.presetId === "histogram-2d" ? "binY" : "y"]?.[0];
  const v =
    model.roles[
      model.presetId === "bubble-matrix"
        ? "size"
        : model.presetId === "histogram-2d"
          ? "frequency"
          : "value"
    ]?.[0];
  const colorField = model.roles.color?.[0];
  if (
    !x ||
    !y ||
    !v ||
    !sameCanvasDataset(colorField ? [x, y, v, colorField] : [x, y, v])
  )
    return null;
  const mapping = mappedColor(colorField, locale);

  const all = v.dataset.rows.map((row) => ({
    row,
    key: createDatasetKey([canvasFieldValue(x, row), canvasFieldValue(y, row)]),
    label: `${label(x, row, locale)} × ${label(y, row, locale)}`,
    exact: label(v, row, locale),
    value: rowValue(v, row),
  }));
  // Never aggregate duplicate cells implicitly. A pivot/group transform must name a valid reducer.
  if (new Set(all.map(({ key }) => key)).size !== all.length) return null;

  const cap = focus ? 1000 : size === "fat" ? 180 : 360;
  const matrixLeft = 64;
  const matrixWidth = WIDTH - matrixLeft - PAD;
  const visible = all.slice(0, cap);
  const xKeys = [...new Set(visible.map(({ row }) => fieldKey(x, row)))];
  const yKeys = [...new Set(visible.map(({ row }) => fieldKey(y, row)))];
  const axisX = new Map(xKeys.map((key, index) => [key, index]));
  const axisY = new Map(yKeys.map((key, index) => [key, index]));
  const xs = visible.flatMap(({ row }) => {
    const bin = canvasInterval(canvasFieldValue(x, row));
    return bin ? [bin.lower, bin.upper] : [];
  });
  const ys = visible.flatMap(({ row }) => {
    const bin = canvasInterval(canvasFieldValue(y, row));
    return bin ? [bin.lower, bin.upper] : [];
  });
  const values = all.flatMap(({ value }) => (value == null ? [] : [value]));
  const maxSize = Math.max(0, ...values);
  const maps = visible
    .map(({ row }) => mapping?.(row))
    .filter((appearance) => appearance !== undefined);
  const uniqueColors = [
    ...new Map(
      maps.map((appearance) => [appearance.text, appearance]),
    ).values(),
  ];
  const number = new Intl.NumberFormat(locale, { maximumFractionDigits: 2 });
  const min = Math.min(...values);
  const max = Math.max(...values);
  const compactTick = new Intl.NumberFormat(locale, {
    notation: "compact",
    maximumFractionDigits: 2,
  });
  function ticks(field: CanvasBoundField, bins: number[], keys: string[]) {
    if (bins.length) {
      const low = Math.min(...bins),
        high = Math.max(...bins);
      const count = focus ? 5 : 2;
      return Array.from({ length: count }, (_, i) => {
        const fraction = i / (count - 1);
        const position = low + fraction * (high - low);
        return [
          fraction,
          number.format(position),
          compactTick.format(position),
        ] as const;
      });
    }
    const stride = Math.max(1, Math.ceil(keys.length / (focus ? 7 : 3)));
    return keys.flatMap((key, i) => {
      const sample = visible.find(({ row }) => fieldKey(field, row) === key);
      if (i % stride !== 0 || !sample) return [];
      const title = label(field, sample.row, locale);
      const limit = focus ? 8 : 6;
      return [
        [
          (i + 0.5) / keys.length,
          title,
          title.length > limit ? title.slice(0, limit - 1) + "\u2026" : title,
        ] as const,
      ];
    });
  }
  const axisLabel = (field: CanvasBoundField) =>
    field.column.unit
      ? `${field.column.label} (${field.column.unit})`
      : field.column.label;
  const matrixLegend = (
    <div
      data-canvas-spatial-legend={model.presetId}
      aria-label={axisLabel(colorField ?? v)}
      className="flex min-w-0 flex-wrap items-center gap-x-2 px-2 text-xs"
    >
      <span>{axisLabel(colorField ?? v)}</span>
      {mapping
        ? uniqueColors.slice(0, focus ? 12 : 4).map((appearance) => (
            <span
              key={appearance.text}
              className="inline-flex items-center gap-1"
            >
              <span
                aria-hidden="true"
                className="inline-block size-2 border"
                style={{
                  background: appearance.color,
                  opacity: appearance.opacity,
                }}
              />
              {appearance.text}
            </span>
          ))
        : Number.isFinite(min) &&
          Number.isFinite(max) && (
            <>
              <span>{number.format(min)}</span>
              {Array.from({ length: 5 }, (_, i) => (
                <span
                  key={i}
                  aria-hidden="true"
                  className="inline-block size-2"
                  style={{ background: canvasContinuousColor(i / 4) }}
                />
              ))}
              <span>{number.format(max)}</span>
            </>
          )}
      {all.length > cap && (
        <span>
          {visible.length}/{all.length}
        </span>
      )}
      {values.length < all.length && (
        <span>
          {all.length - values.length} ×{" "}
          {formatCanvasCell({ kind: "missing" }, locale, v.column)}
        </span>
      )}
    </div>
  );
  return (
    <ChartFrame
      name={name}
      cells={all}
      focus={focus ?? false}
      legend={matrixLegend}
    >
      <g
        data-canvas-spatial-axes={model.presetId}
        fill="currentColor"
        fontSize={focus ? 10 : 12}
      >
        <text x={WIDTH / 2} y={HEIGHT - 1} textAnchor="middle">
          {axisLabel(x)}
        </text>
        <text
          transform={`translate(10 ${HEIGHT / 2}) rotate(-90)`}
          textAnchor="middle"
        >
          {axisLabel(y)}
        </text>
        {ticks(x, xs, xKeys).map(([f, t, tick]) => (
          <text
            key={f}
            x={matrixLeft + f * matrixWidth}
            y={HEIGHT - 13}
            textAnchor="middle"
          >
            <title>{t}</title>
            {tick}
          </text>
        ))}
        {ticks(y, ys, yKeys).map(([f, t, tick]) => (
          <text
            key={f}
            x={matrixLeft - 3}
            y={PAD + (ys.length ? 1 - f : f) * INSIDE_HEIGHT}
            textAnchor="end"
          >
            <title>{t}</title>
            {tick}
          </text>
        ))}
      </g>
      {visible.map(({ row, key, label: title, exact, value }) => {
        const xb = canvasInterval(canvasFieldValue(x, row));
        const yb = canvasInterval(canvasFieldValue(y, row));
        const posX =
          matrixLeft +
          matrixWidth *
            (xb
              ? coordinate(xs, xb.lower)
              : (axisX.get(fieldKey(x, row)) ?? 0) / xKeys.length);
        const posY =
          PAD +
          INSIDE_HEIGHT *
            (yb
              ? 1 - coordinate(ys, yb.upper)
              : (axisY.get(fieldKey(y, row)) ?? 0) / yKeys.length);
        const width =
          matrixWidth *
          (xb
            ? coordinate(xs, xb.upper) - coordinate(xs, xb.lower)
            : 1 / xKeys.length);
        const height =
          INSIDE_HEIGHT *
          (yb
            ? coordinate(ys, yb.upper) - coordinate(ys, yb.lower)
            : 1 / yKeys.length);
        const appearance = mapping?.(row);
        const text = `${title}: ${exact}${appearance ? `; ${appearance.text}` : ""}`;
        if (model.presetId === "bubble-matrix" && value != null && value >= 0) {
          const radius =
            maxSize > 0
              ? (Math.min(width, height) / 2) * Math.sqrt(value / maxSize)
              : 0;
          return (
            <g key={key}>
              <LayoutRect
                x={posX}
                y={posY}
                width={width}
                height={height}
                color="var(--muted)"
                text={text}
              />
              <circle
                cx={posX + width / 2}
                cy={posY + height / 2}
                r={radius}
                fill={appearance?.color ?? "var(--color-chart-3)"}
                fillOpacity={appearance?.opacity}
                stroke={
                  appearance?.pattern || appearance?.missing
                    ? "var(--foreground)"
                    : undefined
                }
                strokeDasharray={
                  appearance?.missing ? "1 2" : strokeDash(appearance?.pattern)
                }
              >
                <title>{text}</title>
              </circle>
            </g>
          );
        }
        return (
          <LayoutRect
            key={key}
            x={posX}
            y={posY}
            width={width}
            height={height}
            color={
              value == null
                ? "var(--muted)"
                : canvasContinuousColor(coordinate(values, value))
            }
            hatch={value == null}
            text={text}
          />
        );
      })}
    </ChartFrame>
  );
}

function calendarIndex(epoch: number, zone: string): number | null {
  let date: Intl.DateTimeFormatPart[];
  try {
    date = new Intl.DateTimeFormat("en", {
      timeZone: zone,
      year: "numeric",
      month: "numeric",
      day: "numeric",
    }).formatToParts(epoch);
  } catch {
    return null;
  }
  const get = (type: Intl.DateTimeFormatPartTypes) =>
    Number(date.find((part) => part.type === type)?.value);
  const result = new Date(0);
  result.setUTCFullYear(get("year"), get("month") - 1, get("day"));
  return Number.isFinite(result.getTime())
    ? Math.floor(result.getTime() / DAY)
    : null;
}

function calendarPlot(
  { model, focus, locale }: CanvasSpatialProps,
  name: string,
): ReactNode {
  const time = model.roles.date?.[0];
  const value = model.roles.value?.[0];
  if (!time || !value || !sameCanvasDataset([time, value])) return null;
  const window = time.dataset.metadata.window;
  if (!window) return null;
  const rows = new Map<number, ValueRow>();
  for (const row of value.dataset.rows) {
    const point = rowValue(time, row);
    if (point == null) continue;
    const civil = calendarIndex(point, window.timeZone);
    if (civil == null || rows.has(civil)) return null;
    rows.set(civil, {
      row,
      key: String(civil),
      label: label(time, row, locale),
      exact: label(value, row, locale),
      value: rowValue(value, row),
    });
  }
  const end = calendarIndex(window.toMs - 1, window.timeZone);
  const start = calendarIndex(window.fromMs, window.timeZone);
  if (end == null || start == null || end < start) return null;
  const first = Math.max(start, end - (focus ? 366 : 84) + 1);
  const days = Array.from(
    { length: end - first + 1 },
    (_, index) => first + index,
  );
  const dayOffset = (new Date(first * DAY).getUTCDay() + 6) % 7;
  const numberOfWeeks = Math.max(1, Math.ceil((days.length + dayOffset) / 7));
  const cellSize = Math.min(INSIDE_HEIGHT / 7, INSIDE_WIDTH / numberOfWeeks);
  const stats = [...rows.values()].flatMap((row) =>
    row.value == null ? [] : [row.value],
  );
  const nameDate = new Intl.DateTimeFormat(locale, {
    month: "short",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  });
  const shownLabel = `${name} · ${nameDate.format(first * DAY)}–${nameDate.format(end * DAY)}`;
  return (
    <ChartFrame
      name={shownLabel}
      cells={[...rows.values()]}
      focus={focus ?? false}
    >
      {days.map((day, index) => {
        const found = rows.get(day);
        const position = index + dayOffset;
        return (
          <LayoutRect
            key={day}
            x={PAD + Math.floor(position / 7) * cellSize}
            y={PAD + (position % 7) * cellSize}
            width={Math.max(1, cellSize - 2)}
            height={Math.max(1, cellSize - 2)}
            color={
              found?.value == null
                ? "var(--muted)"
                : canvasContinuousColor(coordinate(stats, found.value))
            }
            hatch={found?.value == null}
            text={`${nameDate.format(day * DAY)}: ${found?.exact ?? "—"}`}
          />
        );
      })}
    </ChartFrame>
  );
}

interface WeightedLeaf extends LabeledCell {
  readonly keyParts: readonly DatasetValue[];
  readonly labels: readonly string[];
  readonly weight: number;
  readonly source: DatasetRow;
}

function weightedRows(
  fields: readonly CanvasBoundField[],
  weight: CanvasBoundField,
  locale: Locale,
): WeightedLeaf[] | null {
  if (fields.length === 0 || !sameCanvasDataset([...fields, weight]))
    return null;
  const rows: WeightedLeaf[] = [];
  for (const row of weight.dataset.rows) {
    const number = rowValue(weight, row);
    if (number == null || number < 0) return null;
    const keyParts = fields.map((field) => canvasFieldValue(field, row));
    const labels = fields.map((field) => label(field, row, locale));
    rows.push({
      key: createDatasetKey(keyParts),
      keyParts,
      labels,
      label: labels.join(" / "),
      exact: label(weight, row, locale),
      weight: number,
      source: row,
    });
  }
  return new Set(rows.map(({ key }) => key)).size === rows.length ? rows : null;
}

function wafflePlot(props: CanvasSpatialProps, name: string): ReactNode {
  const { model, locale, focus } = props;
  const weight = model.roles.weight?.[0];
  const category = model.roles.category?.[0];
  if (!weight || !category) return null;
  const rows = weightedRows([category], weight, locale);
  if (!rows) return null;
  const total = rows.reduce((sum, row) => sum + row.weight, 0);
  if (!(total > 0) || !Number.isFinite(total)) return null;
  const count =
    model.visual.mode === "preset"
      ? (model.visual.options.waffleCells ?? 100)
      : 100;
  const allocations = rows.map((row) => {
    const n = (row.weight / total) * count;
    return { row, n: Math.floor(n), remainder: n - Math.floor(n) };
  });
  const left = count - allocations.reduce((sum, row) => sum + row.n, 0);
  const ranked = [...allocations].sort(
    (a, b) =>
      b.remainder - a.remainder ||
      (a.row.key < b.row.key ? -1 : a.row.key === b.row.key ? 0 : 1),
  );
  for (const allocation of ranked.slice(0, left)) allocation.n++;
  const fill = allocations.flatMap(({ row, n }) =>
    Array<WeightedLeaf>(n).fill(row),
  );
  const cols = Math.ceil(Math.sqrt(count));
  const length = Math.min(INSIDE_HEIGHT / cols, INSIDE_WIDTH / cols);
  const margin = (WIDTH - cols * length) / 2;
  return (
    <ChartFrame name={name} cells={rows} focus={focus ?? false}>
      {fill.map((item, index) => (
        <LayoutRect
          key={index}
          x={margin + (index % cols) * length}
          y={PAD + Math.floor(index / cols) * length}
          width={length - 1}
          height={length - 1}
          color={layerColor(
            category.column.dimensionIdentity ?? category.column.id,
            item.keyParts,
          )}
          text={`${item.label}: ${item.exact}`}
        />
      ))}
    </ChartFrame>
  );
}

interface TreeNode {
  key: string;
  label: string;
  path: readonly DatasetValue[];
  sum: number;
  exact?: string;
  children: Map<string, TreeNode>;
}

function treeOf(rows: readonly WeightedLeaf[]): TreeNode {
  const root: TreeNode = {
    key: "root",
    label: "",
    path: [],
    sum: 0,
    children: new Map(),
  };
  for (const row of rows) {
    let parent = root;
    parent.sum += row.weight;
    for (const [index, value] of row.keyParts.entries()) {
      const key = createDatasetKey([value]);
      let child = parent.children.get(key);
      if (!child) {
        const path = row.keyParts.slice(0, index + 1);
        child = {
          key: createDatasetKey(path),
          path,
          label: row.labels[index] ?? "",
          sum: 0,
          children: new Map(),
        };
        parent.children.set(key, child);
      }
      child.sum += row.weight;
      if (index === row.keyParts.length - 1) child.exact = row.exact;
      parent = child;
    }
  }
  return root;
}

function arcPath(
  start: number,
  finish: number,
  inner: number,
  outer: number,
): string {
  const stop = Math.min(start + 2 * Math.PI - 1e-6, finish);
  const point = (angle: number, radius: number) =>
    `${WIDTH / 2 + Math.cos(angle) * radius} ${HEIGHT / 2 + Math.sin(angle) * radius}`;
  const wide = stop - start > Math.PI ? 1 : 0;
  return `M ${point(start, outer)} A ${outer} ${outer} 0 ${wide} 1 ${point(stop, outer)} L ${point(stop, inner)} A ${inner} ${inner} 0 ${wide} 0 ${point(start, inner)} Z`;
}

function hierarchyPlot(
  { model, locale, focus }: CanvasSpatialProps,
  name: string,
): ReactNode {
  const fields =
    model.presetId === "mosaic"
      ? [model.roles.categoryX?.[0], model.roles.categoryY?.[0]]
      : (model.roles.hierarchy ?? []);
  const weight = model.roles.weight?.[0];
  if (!weight || fields.some((field) => !field)) return null;
  const dimensions = fields.filter(
    (field): field is CanvasBoundField => !!field,
  );
  const rows = weightedRows(dimensions, weight, locale);
  if (!rows) return null;
  const colorField = model.roles.color?.[0];
  if (colorField && !sameCanvasDataset([...dimensions, weight, colorField]))
    return null;
  const mapping = mappedColor(colorField, locale);
  const colorByKey = new Map(
    rows.map((row) => [row.key, mapping?.(row.source)]),
  );
  const tree = treeOf(rows);
  if (!(tree.sum > 0) || !Number.isFinite(tree.sum)) return null;
  const marks: ReactNode[] = [];
  const kind = model.presetId ?? "treemap";
  const depthLimit = Math.max(1, dimensions.length);
  const scope = dimensions[0]?.column.dimensionIdentity ?? "hierarchy";
  const number = new Intl.NumberFormat(locale);

  function draw(
    parent: TreeNode,
    depth: number,
    x: number,
    y: number,
    width: number,
    height: number,
    angleStart: number,
    angleEnd: number,
  ): void {
    let portion = 0;
    for (const item of parent.children.values()) {
      if (!(item.sum > 0)) continue;
      const share = item.sum / parent.sum;
      const color = layerColor(scope, item.path.slice(0, 1));
      const appearance = colorByKey.get(item.key);
      const text = `${item.label}: ${item.exact ?? number.format(item.sum)}${appearance ? `; ${appearance.text}` : ""}`;
      const a = angleStart + (angleEnd - angleStart) * portion;
      const b = angleStart + (angleEnd - angleStart) * (portion + share);
      if (kind === "sunburst") {
        const ring = (INSIDE_HEIGHT / 2 - 8) / depthLimit;
        marks.push(
          <path
            key={item.key}
            d={arcPath(a, b, 8 + depth * ring, 8 + (depth + 1) * ring)}
            fill={color}
            fillOpacity={1 - depth * 0.14}
            stroke="var(--border)"
          >
            <title>{text}</title>
          </path>,
        );
        draw(item, depth + 1, x, y, width, height, a, b);
      } else if (kind === "icicle") {
        const rowHeight = INSIDE_HEIGHT / depthLimit;
        marks.push(
          <LayoutRect
            key={item.key}
            x={x + width * portion}
            y={PAD + rowHeight * depth}
            width={width * share}
            height={rowHeight}
            color={color}
            text={text}
          />,
        );
        draw(
          item,
          depth + 1,
          x + width * portion,
          y,
          width * share,
          height,
          a,
          b,
        );
      } else {
        const horizontal = depth % 2 === 0;
        const next = horizontal
          ? ([x + width * portion, y, width * share, height] as const)
          : ([x, y + height * portion, width, height * share] as const);
        if (item.children.size === 0) {
          marks.push(
            <LayoutRect
              key={item.key}
              x={next[0]}
              y={next[1]}
              width={next[2]}
              height={next[3]}
              color={
                appearance?.color ??
                layerColor(
                  scope,
                  kind === "mosaic"
                    ? item.path.slice(-1)
                    : item.path.slice(0, 1),
                )
              }
              appearance={appearance}
              hatch={appearance?.missing}
              text={text}
            />,
          );
        }
        draw(item, depth + 1, ...next, a, b);
      }
      portion += share;
    }
  }

  draw(
    tree,
    0,
    PAD,
    PAD,
    INSIDE_WIDTH,
    INSIDE_HEIGHT,
    -Math.PI / 2,
    Math.PI * 1.5,
  );
  return (
    <ChartFrame
      name={name}
      cells={rows}
      focus={focus ?? false}
      legend={
        kind === "sunburst" && (
          <ul
            data-canvas-hierarchy-legend={kind}
            className="flex flex-wrap gap-x-2 px-2 text-xs"
          >
            {[...tree.children.values()]
              .slice(0, focus ? 20 : 5)
              .map((item) => (
                <li key={item.key} className="inline-flex items-center gap-1">
                  <span
                    aria-hidden="true"
                    className="inline-block size-2"
                    style={{
                      background: layerColor(scope, item.path.slice(0, 1)),
                    }}
                  />
                  {item.label}
                </li>
              ))}
          </ul>
        )
      }
    >
      {marks}
    </ChartFrame>
  );
}

export function CanvasSpatialPlot(props: CanvasSpatialProps) {
  const name = props.model.presetId
    ? canvasChartLabel(props.model.presetId, props.locale)
    : props.model.family;
  const plot =
    props.model.presetId === "waffle"
      ? wafflePlot(props, name)
      : props.model.family === "calendar"
        ? calendarPlot(props, name)
        : props.model.family === "hierarchy"
          ? hierarchyPlot(props, name)
          : matrixPlot(props, name);
  return (
    plot ?? (
      <p className="p-3 text-sm text-muted-foreground" role="status">
        —
      </p>
    )
  );
}
