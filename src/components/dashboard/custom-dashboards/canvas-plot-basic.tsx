import { useMemo, useState } from "react";
import { DonutChart, MetricAreaChart } from "@insightflare/product-ui/charts";
import { ChartContainer } from "@insightflare/ui/chart";
import { PolarAngleAxis, PolarGrid, Radar, RadarChart } from "recharts";

import {
  arithmeticCanvasNumeric,
  canvasNumericValue,
  parseCanvasNumeric,
} from "@/lib/analytics/canvas-units";
import {
  createDatasetKey,
  type DatasetRow,
  type DatasetValue,
  datasetValue,
  readDatasetValue,
  type TypedDataset,
} from "@/lib/analytics/dataset";
import type { DashboardInterval } from "@/lib/dashboard/query-state";

import { canvasLegacySeriesColor, resolveCanvasColor } from "./canvas-palette";
import {
  CanvasLegacyCategoryBar,
  CanvasLegacyCategoryRadar,
  CanvasLegacyCategoryShare,
  CanvasLegacyCategoryTable,
  legacyCanvasTableRows,
} from "./canvas-plot-legacy-category";
import type { CanvasPlotProps } from "./canvas-render";
import {
  boundCanvasField,
  type CanvasBoundField,
  canvasFieldOverride,
  canvasFieldValue,
  canvasNumber,
  canvasRawNumericLabel,
  canvasScalar,
  formatCanvasCell,
  formatCanvasFieldCell,
  hasCanvasCompletePartition,
  sameCanvasDataset,
} from "./canvas-view-model";

function legend(
  props: CanvasPlotProps,
  field: CanvasBoundField,
  row: DatasetRow,
) {
  const cell = canvasFieldValue(field, row);
  const label = row.values.label;
  return label?.kind === "value" && typeof label.value === "string"
    ? label.value
    : formatCanvasCell(cell, props.locale, field.column);
}

function NoPlot({ props }: { readonly props: CanvasPlotProps }) {
  return (
    <p className="px-4 text-sm text-muted-foreground">
      {props.model.datasets.some(({ rows }) => rows.length)
        ? props.messages.customDashboards.card.unsupported
        : props.messages.common.noData}
    </p>
  );
}

function MetricPlot(props: CanvasPlotProps) {
  const { model, locale } = props;
  const roles = model.roles;
  const fields = roles.values ?? roles.value ?? roles.actual ?? [];
  const compact = props.density === "compact";
  const plotOptions =
    model.visual.mode === "preset" ? model.visual.options : {};
  if (
    model.presetId === "bullet" ||
    model.presetId === "progress" ||
    model.presetId === "gauge"
  ) {
    const lead = fields[0];
    if (!lead) return <NoPlot props={props} />;
    const a = canvasNumber(canvasScalar(lead), lead.column);
    const target = roles.target?.[0];
    if (target && target.column.unit !== lead.column.unit)
      return <NoPlot props={props} />;
    const targetValue = target
      ? canvasNumber(canvasScalar(target), target.column)?.value
      : plotOptions.target;
    const domain =
      plotOptions.range ??
      (targetValue != null && targetValue > 0
        ? { min: 0, max: targetValue }
        : null);
    if (!a || !domain) return <NoPlot props={props} />;
    const ratio = (a.value - domain.min) / (domain.max - domain.min);
    const clamped = Math.min(1, Math.max(0, ratio));
    const targetRatio =
      targetValue == null
        ? null
        : (targetValue - domain.min) / (domain.max - domain.min);
    const exactActual = canvasRawNumericLabel(canvasScalar(lead), lead);
    const actualText = formatCanvasFieldCell(
      canvasScalar(lead),
      locale,
      lead,
      model.visual,
      compact ? "compact" : "normal",
    );
    const targetText = target
      ? formatCanvasFieldCell(
          canvasScalar(target),
          locale,
          target,
          model.visual,
        )
      : targetValue;
    const valueLabel = [
      lead.column.label,
      exactActual ?? actualText,
      lead.column.unit,
      targetText,
    ]
      .filter((v) => v != null)
      .join(" · ");
    if (model.presetId === "gauge")
      return (
        <div className="flex min-h-0 flex-1 flex-col justify-center px-4 pb-3 text-center">
          <svg
            viewBox="0 0 120 65"
            role="img"
            aria-label={valueLabel}
            className="min-h-0 w-full flex-1"
          >
            <title>{valueLabel}</title>
            <path
              d="M 12 58 A 48 48 0 0 1 108 58"
              pathLength={100}
              fill="none"
              stroke="var(--border)"
              strokeWidth={8}
            />
            <path
              d="M 12 58 A 48 48 0 0 1 108 58"
              pathLength={100}
              fill="none"
              stroke={resolveCanvasColor()}
              strokeWidth={8}
              strokeDasharray={`${clamped * 100} 100`}
            />
            {targetRatio != null && targetRatio >= 0 && targetRatio <= 1 ? (
              <circle
                cx={60 - 48 * Math.cos(targetRatio * Math.PI)}
                cy={58 - 48 * Math.sin(targetRatio * Math.PI)}
                r={3}
                fill={resolveCanvasColor({
                  kind: "semanticRole",
                  role: "comparison",
                })}
              />
            ) : null}
          </svg>
          <strong
            data-canvas-scalar
            className="min-w-0 break-all font-mono text-xl tabular-nums"
            title={exactActual}
            aria-label={exactActual}
          >
            <span
              data-canvas-scalar-display
              aria-hidden={exactActual ? true : undefined}
            >
              {actualText}
            </span>
            {exactActual ? (
              <span className="sr-only">{exactActual}</span>
            ) : null}
          </strong>
          <span className="text-xs text-muted-foreground">
            {domain.min} – {domain.max}
            {targetText != null ? ` · ${targetText}` : ""}
          </span>
        </div>
      );
    return (
      <div className="flex min-h-0 flex-1 flex-col justify-center gap-2 px-4 pb-3">
        <strong
          data-canvas-scalar
          className="min-w-0 break-all font-mono text-xl tabular-nums"
          title={valueLabel}
        >
          <span
            data-canvas-scalar-display
            aria-hidden={exactActual ? true : undefined}
          >
            {actualText}
          </span>
          {exactActual ? <span className="sr-only">{exactActual}</span> : null}
          {targetText != null ? (
            <span className="text-sm text-muted-foreground">
              {" "}
              / {targetText}
            </span>
          ) : null}
        </strong>
        <svg
          role="img"
          aria-label={valueLabel}
          viewBox="0 0 100 12"
          className="w-full"
        >
          <title>{valueLabel}</title>
          <rect width={100} height={12} fill="var(--muted)" />
          {(plotOptions.threshold ?? []).flatMap(({ value, color }, i) => {
            const x = (value - domain.min) / (domain.max - domain.min);
            return x < 0 || x > 1
              ? []
              : [
                  <line
                    key={i}
                    x1={x * 100}
                    x2={x * 100}
                    y1={0}
                    y2={12}
                    stroke={resolveCanvasColor(color)}
                    strokeWidth={1}
                  />,
                ];
          })}
          <rect
            y={model.presetId === "bullet" ? 3 : 0}
            width={clamped * 100}
            height={model.presetId === "bullet" ? 6 : 12}
            fill={resolveCanvasColor()}
          />
          {targetRatio != null && targetRatio >= 0 && targetRatio <= 1 ? (
            <line
              x1={targetRatio * 100}
              x2={targetRatio * 100}
              y1={0}
              y2={12}
              stroke="var(--foreground)"
              strokeWidth={1}
            />
          ) : null}
        </svg>
        {(ratio < 0 || ratio > 1) && (
          <span className="text-xs text-muted-foreground">
            {domain.min} – {domain.max}
          </span>
        )}
      </div>
    );
  }
  const trendField = roles.trend?.[0];
  const trend = metricHistory(trendField);
  const referenceTrend = metricHistory(model.referenceRoles.trend?.[0]);
  const lead = fields[0];
  const interval = trendField?.dataset.metadata.grain as
    DashboardInterval | undefined;
  const isBucket =
    interval !== undefined &&
    ["minute", "hour", "day", "week", "month"].includes(interval);
  const color = model.legacy
    ? resolveCanvasColor({ kind: "approvedThemeToken", token: "chart-1" })
    : resolveCanvasColor();
  const area = plotOptions.trend !== "sparkline";
  const allExact =
    trend.length > 1 &&
    trend.every((point) => point.value !== null && !point.approximate);
  const trueTrend = trend.flatMap(({ timestampMs, value }) =>
    value !== null ? [{ timestampMs, value }] : [],
  );
  const previous = referenceTrend.flatMap(({ timestampMs, value }) =>
    value !== null ? [{ timestampMs, value }] : [],
  );
  const comparable =
    referenceTrend.length === trend.length &&
    previous.length === referenceTrend.length;
  return (
    <div className="flex min-h-0 flex-1 flex-col justify-center gap-2 overflow-auto px-4 pb-3">
      {fields.map((field, i) => {
        const value = canvasScalar(field);
        const ref =
          model.referenceRoles[roles.values ? "values" : "value"]?.[i] ??
          roles.compare?.[i];
        const base = ref
          ? formatCanvasFieldCell(canvasScalar(ref), locale, ref, model.visual)
          : null;
        const curNum = canvasNumber(value, field.column)?.value,
          prevNum = ref
            ? canvasNumber(canvasScalar(ref), ref.column)?.value
            : undefined;
        const override = canvasFieldOverride(field, model.visual);
        const label =
          override?.label ??
          (model.legacy && model.presetId === "metric-list"
            ? props.legacySourceLabels?.[field.ref.datasetId]
            : undefined) ??
          field.column.label;
        const text = formatCanvasFieldCell(
          value,
          locale,
          field,
          model.visual,
          compact ? "compact" : "normal",
        );
        const exact = canvasRawNumericLabel(value, field);
        const change =
          curNum !== undefined &&
          prevNum !== undefined &&
          prevNum !== 0 &&
          ref?.column.unit === field.column.unit
            ? (curNum - prevNum) / Math.abs(prevNum)
            : null;
        const polarity = override?.polarity ?? "neutral";
        const signedColor =
          change !== null && polarity !== "neutral" && change !== 0
            ? resolveCanvasColor({
                kind: "semanticRole",
                role:
                  change > 0 === (polarity === "positive-up")
                    ? "positive"
                    : "negative",
              })
            : undefined;
        return (
          <div
            key={`${field.ref.datasetId}/${field.ref.fieldId}`}
            className={
              model.legacy && fields.length === 1
                ? "flex flex-wrap items-baseline gap-1.5"
                : "flex items-baseline justify-between gap-2"
            }
          >
            <span
              title={label}
              className={
                model.legacy && fields.length === 1
                  ? "sr-only"
                  : "min-w-0 truncate text-xs text-muted-foreground"
              }
            >
              {label}
            </span>
            <strong
              data-canvas-scalar
              title={exact ?? text}
              className={`min-w-0 break-all font-mono tabular-nums ${fields.length > 1 || compact ? "text-lg" : "text-3xl"}`}
            >
              <span
                data-canvas-scalar-display
                aria-hidden={exact ? true : undefined}
              >
                {text}
              </span>
              {exact ? <span className="sr-only">{exact}</span> : null}
            </strong>
            {base && base !== "—" && base !== "∅" ? (
              <span
                className="text-xs text-muted-foreground"
                title={base}
                style={{ color: signedColor }}
              >
                {change === null
                  ? base
                  : new Intl.NumberFormat(locale, {
                      style: "percent",
                      signDisplay: "exceptZero",
                      maximumFractionDigits: 1,
                    }).format(change)}
              </span>
            ) : null}
          </div>
        );
      })}
      {trueTrend.length > 1 && plotOptions.trend !== "off" ? (
        allExact && area && isBucket && trendField && lead ? (
          <div className="min-h-12 flex-1">
            <MetricAreaChart
              points={trueTrend}
              color={color}
              locale={locale}
              label={lead.column.label}
              timeZone={trendField.dataset.metadata.window?.timeZone ?? "UTC"}
              interval={interval}
              valueDomain={lead.column.unit === "count" ? "zero" : "data"}
              animationKey={createDatasetKey([
                datasetValue(trendField.dataset.id),
                datasetValue(trend[0]?.timestampMs),
              ])}
              comparisonPoints={comparable ? previous : undefined}
              comparisonColor={resolveCanvasColor({
                kind: "semanticRole",
                role: "comparison",
              })}
              formatValue={(value) =>
                formatCanvasFieldCell(
                  datasetValue(value),
                  locale,
                  lead,
                  model.visual,
                )
              }
            />
          </div>
        ) : (
          <Sparkline points={trend} color={color} area={area} />
        )
      ) : null}
    </div>
  );
}

interface MetricPoint {
  readonly timestampMs: number;
  readonly value: number | null;
  readonly approximate: boolean;
}

function metricHistory(
  field: CanvasBoundField | undefined,
): readonly MetricPoint[] {
  if (!field) return [];
  const time = field.dataset.columns.find(
    (col) => col.role === "dimension" && col.type === "instant",
  );
  if (!time) return [];
  const known = new Set<number>();
  const rows: MetricPoint[] = [];
  for (const row of field.dataset.rows) {
    const instant = readDatasetValue(row, time.id);
    if (
      instant.kind !== "value" ||
      typeof instant.value !== "number" ||
      !Number.isFinite(instant.value)
    )
      continue;
    if (known.has(instant.value)) return [];
    known.add(instant.value);
    const y = canvasNumber(canvasFieldValue(field, row), field.column);
    rows.push({
      timestampMs: instant.value,
      value: y?.value ?? null,
      approximate: y?.approximated ?? false,
    });
  }
  return rows.sort((a, b) => a.timestampMs - b.timestampMs);
}

function Sparkline({
  points,
  color,
  area,
}: {
  readonly points: readonly MetricPoint[];
  readonly color: string;
  readonly area: boolean;
}) {
  const first = points[0],
    last = points.at(-1);
  if (!first || !last || last.timestampMs <= first.timestampMs) return null;
  let hi = -Infinity,
    lo = Infinity;
  for (const point of points)
    if (point.value !== null) {
      hi = Math.max(hi, point.value);
      lo = Math.min(lo, point.value);
    }
  if (!Number.isFinite(lo) || !Number.isFinite(hi)) return null;
  const segments: [number, number][][] = [];
  let current: [number, number][] = [];
  for (const point of points) {
    if (point.value === null) {
      if (current.length) segments.push(current);
      current = [];
      continue;
    }
    const x =
      ((point.timestampMs - first.timestampMs) /
        (last.timestampMs - first.timestampMs)) *
      100;
    const y = 24 - ((point.value - lo) / (hi - lo || 1)) * 24;
    current.push([x, y]);
  }
  if (current.length) segments.push(current);
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 100 24"
      preserveAspectRatio="none"
      className="h-9 w-full"
    >
      {segments.map((segment, i) => {
        const start = segment[0]!,
          end = segment.at(-1)!;
        const stroke = segment.map(([x, y]) => x + "," + y).join(" ");
        return (
          <g key={i} data-canvas-mark="history-segment">
            {area && segment.length > 1 ? (
              <polygon
                points={start[0] + ",24 " + stroke + " " + end[0] + ",24"}
                fill={color}
                fillOpacity={0.18}
              />
            ) : null}
            {segment.length > 1 ? (
              <polyline
                points={stroke}
                fill="none"
                stroke={color}
                strokeWidth={1.2}
                vectorEffect="non-scaling-stroke"
              />
            ) : (
              <circle cx={start[0]} cy={start[1]} r={1} fill={color} />
            )}
          </g>
        );
      })}
    </svg>
  );
}

function radialData(props: CanvasPlotProps, reference = false) {
  const roles = reference ? props.model.referenceRoles : props.model.roles;
  const cat = roles.category?.[0];
  const weight = roles.weight?.[0];
  if (!cat || !weight || !sameCanvasDataset([cat, weight])) return [];
  const legacy = props.model.legacy;
  if (!legacy && !hasCanvasCompletePartition(weight)) return [];
  const rows = weight.dataset.rows.flatMap((row) => {
    const v = canvasNumber(canvasFieldValue(weight, row), weight.column);
    if (!v || v.value < 0) return [];
    const key = canvasFieldValue(cat, row);
    return [
      {
        key: createDatasetKey([key]),
        value: v.value,
        label: legend(props, cat, row),
        typed: key,
      },
    ];
  });
  if (rows.length !== weight.dataset.rows.length) return [];
  const total = rows.reduce((n, v) => n + v.value, 0);
  if (!(Number.isFinite(total) && total > 0)) return [];
  return rows.map(({ key, value, label, typed }, i) => ({
    key,
    value,
    label,
    share: value / total,
    color: legacy
      ? canvasLegacySeriesColor(i, rows.length, true, false)
      : resolveCanvasColor(undefined, {
          scope: cat.column.dimensionIdentity ?? cat.column.id,
          key: [typed],
        }),
  }));
}

function RadialPlot(props: CanvasPlotProps) {
  const { model, locale } = props;
  if (model.presetId === "gauge") return <MetricPlot {...props} />;
  if (model.legacy && model.presetId === "radar")
    return <CanvasLegacyCategoryRadar {...props} />;
  if (model.legacy && model.presetId === "donut")
    return <CanvasLegacyCategoryShare {...props} />;
  if (model.presetId === "pie" || model.presetId === "donut") {
    const data = radialData(props);
    if (!data.length) return <NoPlot props={props} />;
    return (
      <DonutChart
        data={data}
        comparisonData={radialData(props, true)}
        innerRadius={model.presetId === "pie" ? 0 : "55%"}
        locale={locale}
        valueLabel={model.roles.weight?.[0]?.column.label ?? ""}
        className="min-h-0 w-full flex-1"
      />
    );
  }
  if (model.presetId === "radar") {
    const dimension = model.roles.dimension?.[0],
      value = model.roles.value?.[0],
      series = model.roles.series?.[0];
    const dataset = sameCanvasDataset([dimension, value, series]);
    if (!dataset || !dimension || !value) return <NoPlot props={props} />;
    const lineKeys = new Map<string, { key: string; color: string }>();
    const byDimension = new Map<
      string,
      { label: string; [name: string]: number | string }
    >();
    const used = new Set<string>();
    for (const row of dataset.rows) {
      const val = canvasNumber(canvasFieldValue(value, row), value.column);
      if (!val) continue;
      const category = canvasFieldValue(dimension, row);
      const id = createDatasetKey([category]);
      const serie = series ? canvasFieldValue(series, row) : null;
      const sid = serie ? createDatasetKey([serie]) : "value";
      const duplicate = JSON.stringify([id, sid]);
      if (used.has(duplicate)) return <NoPlot props={props} />;
      used.add(duplicate);
      let line = lineKeys.get(sid);
      if (!line) {
        if (lineKeys.size >= 8) return <NoPlot props={props} />;
        line = {
          key: `series${lineKeys.size}`,
          color: resolveCanvasColor(
            undefined,
            serie
              ? {
                  scope: series?.column.dimensionIdentity ?? "radar",
                  key: [serie],
                }
              : undefined,
          ),
        };
        lineKeys.set(sid, line);
      }
      const target = byDimension.get(id) ?? {
        label: legend(props, dimension, row),
      };
      target[line.key] = val.value;
      byDimension.set(id, target);
    }
    if (byDimension.size < 3 || !lineKeys.size) return <NoPlot props={props} />;
    return (
      <ChartContainer config={{}} className="aspect-auto min-h-0 w-full flex-1">
        <RadarChart
          data={[...byDimension.values()]}
          margin={{ top: 8, left: 20, right: 20, bottom: 8 }}
        >
          <PolarGrid stroke="var(--border)" />
          <PolarAngleAxis
            dataKey="label"
            tick={{ fill: "var(--muted-foreground)", fontSize: 10 }}
          />
          {[...lineKeys.values()].map(({ key, color }) => (
            <Radar
              key={key}
              dataKey={key}
              fill={color}
              stroke={color}
              fillOpacity={0.16}
              isAnimationActive={false}
            />
          ))}
        </RadarChart>
      </ChartContainer>
    );
  }
  return <NoPlot props={props} />;
}

const PAGE = 30;

function tableFields(
  model: CanvasPlotProps["model"],
  reference: boolean,
): readonly CanvasBoundField[] {
  const roles = reference ? model.referenceRoles : model.roles;
  const chosen =
    model.presetId === "ranking"
      ? [...(roles.category ?? []), ...(roles.value ?? [])]
      : model.presetId === "table"
        ? [...(roles.dimensions ?? []), ...(roles.measures ?? [])]
        : Object.values(roles).flat();
  if (chosen.length)
    return [
      ...new Map(
        chosen.map((field) => [
          JSON.stringify([field.ref.datasetId, field.ref.fieldId]),
          field,
        ]),
      ).values(),
    ];
  const inputs = reference ? model.reference : model.datasets;
  if (model.visual.mode === "spec") {
    const visual = model.visual;
    const fields = visual.layers
      .flatMap(({ channels }) => Object.values(channels))
      .flatMap((ref) => (ref ? (boundCanvasField(inputs, ref) ?? []) : []));
    if (fields.length)
      return [
        ...new Map(
          fields.map((field) => [
            JSON.stringify([field.ref.datasetId, field.ref.fieldId]),
            field,
          ]),
        ).values(),
      ];
    const specialized = visual.specialized
      ? inputs.find(({ id }) => id === visual.specialized?.datasetId)
      : undefined;
    if (specialized)
      return specialized.columns.map((column) => ({
        ref: { datasetId: specialized.id, fieldId: column.id },
        column,
        dataset: specialized,
      }));
  }
  return inputs.flatMap((dataset) =>
    dataset.columns.map((column) => ({
      ref: { datasetId: dataset.id, fieldId: column.id },
      column,
      dataset,
    })),
  );
}

function groupTableFields(
  fields: readonly CanvasBoundField[],
  reference: boolean,
) {
  const out = new Map<string, CanvasBoundField[]>();
  for (const f of fields) {
    const curr = out.get(f.dataset.id) ?? [];
    curr.push(f);
    out.set(f.dataset.id, curr);
  }
  return [...out].map(([id, fields]) => ({
    id: (reference ? "reference:" : "current:") + id,
    reference,
    fields,
  }));
}

function rawGrid(
  dataset: TypedDataset,
  fields: readonly CanvasBoundField[],
  rank = false,
) {
  const measure = fields.find(({ column }) => column.role === "measure");
  const rows =
    rank && measure
      ? [...dataset.rows].sort(
          (a, b) =>
            (canvasNumber(canvasFieldValue(measure, b), measure.column)
              ?.value ?? -Infinity) -
              (canvasNumber(canvasFieldValue(measure, a), measure.column)
                ?.value ?? -Infinity) ||
            createDatasetKey(a.key).localeCompare(createDatasetKey(b.key)),
        )
      : dataset.rows;
  return rows;
}

export function CanvasDataTable({
  model,
  locale,
  messages,
  focus = false,
}: Pick<CanvasPlotProps, "model" | "locale" | "messages" | "focus">) {
  const [page, setPage] = useState(0);
  const [group, setGroup] = useState("");
  const groups = useMemo(
    () => [
      ...groupTableFields(tableFields(model, false), false),
      ...(focus ? groupTableFields(tableFields(model, true), true) : []),
    ],
    [model, focus],
  );
  const active = groups.find((g) => g.id === group) ?? groups[0];
  const fields = active?.fields;
  const dataset = fields ? sameCanvasDataset(fields) : undefined;
  const sideLabels = {
    en: ["Current", "Comparison"],
    zh: ["\u5f53\u524d", "\u5bf9\u6bd4"],
    "zh-tw": ["\u76ee\u524d", "\u6bd4\u8f03"],
    ja: ["\u73fe\u5728", "\u6bd4\u8f03"],
  }[locale];
  const rows = useMemo(
    () =>
      dataset && fields
        ? rawGrid(dataset, fields, model.presetId === "ranking")
        : [],
    [dataset, fields, model.presetId],
  );
  const displayLimit =
    model.visual.mode === "preset"
      ? model.visual.options.displayLimit
      : undefined;
  const limited = displayLimit && !focus ? rows.slice(0, displayLimit) : rows;
  const actualPage = Math.min(
    page,
    Math.max(0, Math.ceil(limited.length / PAGE) - 1),
  );
  if (!dataset || !fields || !rows.length)
    return (
      <p className="px-4 text-sm text-muted-foreground">
        {messages.common.noData}
      </p>
    );
  return (
    <div className="min-h-0 flex-1 overflow-auto px-3 pb-3">
      {groups.length > 1 ? (
        <div className="flex flex-wrap gap-1 py-1">
          {groups.map((g, i) => (
            <button
              type="button"
              key={g.id}
              aria-pressed={g.id === active?.id}
              className="border border-border px-2 py-1 text-xs"
              onClick={() => {
                setGroup(g.id);
                setPage(0);
              }}
            >
              {sideLabels[g.reference ? 1 : 0]} {i + 1}
            </button>
          ))}
        </div>
      ) : null}
      <table
        className="w-full border-collapse text-left text-xs tabular-nums"
        aria-rowcount={rows.length + 1}
      >
        <thead>
          <tr>
            {fields.map((f) => (
              <th
                key={f.ref.fieldId}
                scope="col"
                className="sticky top-0 whitespace-nowrap border-b border-border bg-card px-2 py-1"
              >
                {f.column.label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {limited
            .slice(actualPage * PAGE, (actualPage + 1) * PAGE)
            .map((row) => (
              <tr
                key={createDatasetKey(row.key)}
                className="border-b border-border/60"
              >
                {fields.map((f) => {
                  const cell = canvasFieldValue(f, row);
                  return (
                    <td
                      key={f.ref.fieldId}
                      data-value-state={cell.kind}
                      className="max-w-60 truncate px-2 py-1"
                      title={
                        canvasRawNumericLabel(cell, f) ??
                        formatCanvasFieldCell(cell, locale, f, model.visual)
                      }
                    >
                      {formatCanvasFieldCell(cell, locale, f, model.visual)}
                    </td>
                  );
                })}
              </tr>
            ))}
        </tbody>
      </table>
      <div className="flex items-center justify-end gap-2 py-1 text-xs text-muted-foreground">
        <button
          type="button"
          className="px-2"
          aria-label="←"
          disabled={actualPage === 0}
          onClick={() => setPage(actualPage - 1)}
        >
          ‹
        </button>
        <span>
          {actualPage * PAGE + 1}–
          {Math.min((actualPage + 1) * PAGE, limited.length)} / {rows.length}
        </span>
        <button
          type="button"
          className="px-2"
          aria-label="→"
          disabled={(actualPage + 1) * PAGE >= limited.length}
          onClick={() => setPage(actualPage + 1)}
        >
          ›
        </button>
      </div>
    </div>
  );
}

function provenSubtotal(
  field: CanvasBoundField,
  entries: Iterable<readonly DatasetValue[]>,
  index: number,
  proven: boolean,
): DatasetValue {
  if (!proven) return datasetValue(undefined);
  let result = parseCanvasNumeric("0");
  for (const values of entries) {
    const cell = values[index];
    if (
      cell?.kind !== "value" ||
      (typeof cell.value !== "string" && typeof cell.value !== "number")
    )
      return datasetValue(undefined);
    const value = parseCanvasNumeric(
      field.column.type === "integer" ? String(cell.value) : cell.value,
    );
    if (!value.ok || !result.ok) return datasetValue(undefined);
    result = arithmeticCanvasNumeric("+", result.value, value.value);
  }
  return result.ok
    ? datasetValue(canvasNumericValue(result.value))
    : datasetValue(undefined);
}

function PivotPlot(props: CanvasPlotProps) {
  const rowFields = props.model.roles.rows ?? [],
    colFields = props.model.roles.columns ?? [];
  const valueFields = props.model.roles.values ?? [];
  const dataset = sameCanvasDataset([
    ...rowFields,
    ...colFields,
    ...valueFields,
  ]);
  if (!dataset || !rowFields.length || !colFields.length || !valueFields.length)
    return <NoPlot props={props} />;
  const pivRows = new Map<
    string,
    { label: string; cells: Map<string, DatasetValue[]> }
  >();
  const pivCols = new Map<string, string>();
  for (const row of dataset.rows) {
    const rk = createDatasetKey(rowFields.map((f) => canvasFieldValue(f, row)));
    const ck = createDatasetKey(colFields.map((f) => canvasFieldValue(f, row)));
    const entry = pivRows.get(rk) ?? {
      label: rowFields.map((f) => legend(props, f, row)).join(" · "),
      cells: new Map(),
    };
    if (entry.cells.has(ck)) return <NoPlot props={props} />;
    entry.cells.set(
      ck,
      valueFields.map((f) => canvasFieldValue(f, row)),
    );
    pivRows.set(rk, entry);
    pivCols.set(
      ck,
      colFields
        .map((f) =>
          formatCanvasCell(canvasFieldValue(f, row), props.locale, f.column),
        )
        .join(" · "),
    );
    if (pivRows.size * pivCols.size * valueFields.length > 32000)
      return <NoPlot props={props} />;
  }
  const cols = [...pivCols.entries()];
  const proof = valueFields.map(hasCanvasCompletePartition);
  const totals = proof.includes(true);
  const showCols = cols.slice(0, props.focus ? 50 : 12);
  const showRows = [...pivRows.entries()].slice(0, props.focus ? 100 : 30);
  return (
    <div className="min-h-0 flex-1 overflow-auto px-3 pb-3">
      <table
        className="w-full border-collapse text-xs tabular-nums"
        aria-rowcount={pivRows.size + (totals ? 2 : 1)}
        aria-colcount={
          1 + (pivCols.size + (totals ? 1 : 0)) * valueFields.length
        }
      >
        <thead>
          <tr>
            <th scope="col" className="border-b border-border p-1">
              {rowFields.map(({ column }) => column.label).join(" · ")}
            </th>
            {showCols.flatMap(([key, label]) =>
              valueFields.map((f) => (
                <th
                  key={`${key}${f.ref.fieldId}`}
                  scope="col"
                  className="whitespace-nowrap border-b border-border p-1"
                >
                  {label} · {f.column.label}
                </th>
              )),
            )}
            {totals
              ? valueFields.map((f) => (
                  <th
                    key={"subtotal-" + f.ref.fieldId}
                    scope="col"
                    className="whitespace-nowrap border-b border-border p-1"
                  >
                    {"\u03a3 " + f.column.label}
                  </th>
                ))
              : null}
          </tr>
        </thead>
        <tbody>
          {showRows.map(([key, row]) => (
            <tr key={key} className="border-b border-border/60">
              <th scope="row" className="p-1 text-left font-normal">
                {row.label}
              </th>
              {showCols.flatMap(([ck]) =>
                valueFields.map((f, i) => {
                  const cell = row.cells.get(ck)?.[i] ?? {
                    kind: "missing" as const,
                  };
                  return (
                    <td
                      key={`${ck}${f.ref.fieldId}`}
                      data-value-state={cell.kind}
                      className="px-2 py-1 text-right"
                    >
                      {formatCanvasFieldCell(
                        cell,
                        props.locale,
                        f,
                        props.model.visual,
                      )}
                    </td>
                  );
                }),
              )}
              {totals
                ? valueFields.map((f, i) => (
                    <td
                      key={"subtotal-" + f.ref.fieldId}
                      className="border-l border-border px-2 py-1 text-right"
                    >
                      {formatCanvasFieldCell(
                        provenSubtotal(
                          f,
                          row.cells.values(),
                          i,
                          proof[i] === true,
                        ),
                        props.locale,
                        f,
                        props.model.visual,
                      )}
                    </td>
                  ))
                : null}
            </tr>
          ))}
        </tbody>
        {totals ? (
          <tfoot>
            <tr className="border-t border-border font-medium">
              <th scope="row" className="px-2">
                {"\u03a3"}
              </th>
              {showCols.flatMap(([key]) =>
                valueFields.map((f, i) => {
                  const entries = [...pivRows.values()].flatMap((row) => {
                    const values = row.cells.get(key);
                    return values ? [values] : [];
                  });
                  return (
                    <td
                      key={key + "-total-" + f.ref.fieldId}
                      className="px-2 py-1 text-right"
                    >
                      {formatCanvasFieldCell(
                        provenSubtotal(f, entries, i, proof[i] === true),
                        props.locale,
                        f,
                        props.model.visual,
                      )}
                    </td>
                  );
                }),
              )}
              {valueFields.map((f, i) => (
                <td
                  key={"grand-" + f.ref.fieldId}
                  className="border-l border-border px-2 py-1 text-right"
                >
                  {formatCanvasFieldCell(
                    proof[i] === true
                      ? canvasScalar(f)
                      : datasetValue(undefined),
                    props.locale,
                    f,
                    props.model.visual,
                  )}
                </td>
              ))}
            </tr>
          </tfoot>
        ) : null}
      </table>
      <p className="text-right text-xs text-muted-foreground">
        {showRows.length}/{pivRows.size} × {showCols.length}/{pivCols.size}
      </p>
    </div>
  );
}

export function CanvasBasicPlot(props: CanvasPlotProps) {
  const { model } = props;
  if (model.legacy && model.presetId === "category-bar")
    return <CanvasLegacyCategoryBar {...props} />;
  if (model.legacy && model.presetId === "ratio-bar")
    return <CanvasLegacyCategoryShare {...props} />;
  const legacyTable = legacyCanvasTableRows(model);
  if (legacyTable)
    return <CanvasLegacyCategoryTable {...props} projection={legacyTable} />;
  switch (model.family) {
    case "metric":
      return <MetricPlot {...props} />;
    case "radial":
      return <RadialPlot {...props} />;
    case "table":
      return model.presetId === "pivot-table" ? (
        <PivotPlot {...props} />
      ) : (
        <CanvasDataTable {...props} />
      );
    case "content":
      return (
        <p className="h-full overflow-auto whitespace-pre-wrap break-words px-3 pb-3 text-sm text-foreground/90">
          {model.visual.mode === "preset"
            ? model.visual.options.text
            : model.contentText}
        </p>
      );
    default:
      return <NoPlot props={props} />;
  }
}
