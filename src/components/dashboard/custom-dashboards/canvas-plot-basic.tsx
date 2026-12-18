import { useEffect, useMemo, useRef, useState } from "react";
import { DonutChart, MetricAreaChart } from "@insightflare/product-ui/charts";
import { ChartContainer } from "@insightflare/ui/chart";
import {
  type TabbedDataTableColumn,
  type TabbedDataTableSortState,
  type TabbedDataTableTab,
  TabbedDataTableView,
} from "@insightflare/ui/tabbed-table";
import {
  Table,
  TableBody,
  TableCell,
  TableFooter,
  TableHead,
  TableHeader,
  TableRow,
} from "@insightflare/ui/table";
import { VerticalScrollMask } from "@insightflare/ui/vertical-scroll-mask";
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
import { percentFormatWithOneDecimal } from "@/lib/dashboard/format";
import type { DashboardInterval } from "@/lib/dashboard/query-state";
import { cn } from "@/lib/utils";

import {
  CHART_COMPARISON_DASH,
  CHART_STROKE_WIDTH,
} from "./canvas-chart-chrome";
import {
  CANVAS_LEGACY_COMPARISON_COLOR,
  CanvasChangeBadge,
  canvasMetricDisplay,
  canvasMetricPolarity,
  CanvasReferenceBars,
  CanvasReferenceChange,
} from "./canvas-metric-presentation";
import {
  canvasComparisonColor,
  canvasLegacySeriesColor,
  resolveCanvasColor,
} from "./canvas-palette";
import {
  referenceByRow,
  type ReferenceCell,
  referenceTwin,
} from "./canvas-plot-fields";
import {
  CanvasLegacyCategoryBar,
  CanvasLegacyCategoryRadar,
  CanvasLegacyCategoryShare,
  CanvasLegacyCategoryTable,
  legacyCanvasRankingRows,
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
import { CARD_TABLE_CLASS } from "./category-table";
import { HoverHint } from "./hover-hint";
import { comparisonColorAt } from "./palette";
import {
  performanceStatusColor,
  PerformanceStatusIcon,
  performanceStatusOf,
} from "./performance-status";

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
    // The header's previous period: a gold mark at last period's value and
    // the change beside the figure; the target keeps its dark mark.
    const priorField = referenceTwin(props, lead);
    const prior =
      priorField && priorField.column.unit === lead.column.unit
        ? canvasNumber(canvasScalar(priorField), priorField.column)?.value
        : undefined;
    const priorRatio =
      prior === undefined
        ? null
        : (prior - domain.min) / (domain.max - domain.min);
    const priorMark =
      priorRatio !== null && priorRatio >= 0 && priorRatio <= 1
        ? priorRatio
        : null;
    const priorLabel =
      priorField && prior !== undefined
        ? `${props.messages.dashboardHeader?.previousPeriod ?? ""} ${formatCanvasFieldCell(
            canvasScalar(priorField),
            locale,
            priorField,
            model.visual,
          )}`.trim()
        : null;
    const priorColor = canvasComparisonColor(0, 1);
    const priorBadge =
      prior !== undefined && prior !== 0 ? (
        <CanvasChangeBadge
          change={(a.value - prior) / Math.abs(prior)}
          polarity={canvasMetricPolarity(lead, model.visual, model.legacy)}
          label={priorLabel ?? undefined}
          small
        />
      ) : null;
    const valueLabel = [
      lead.column.label,
      exactActual ?? actualText,
      lead.column.unit,
      targetText,
      priorLabel,
    ]
      .filter((v) => v != null)
      .join(" · ");
    if (model.presetId === "gauge")
      return (
        <div className="flex min-h-0 flex-1 flex-col gap-2 px-4 pb-3">
          <div className="flex flex-wrap items-end gap-x-1.5 gap-y-1">
            <HoverHint content={exactActual}>
              <strong
                data-canvas-scalar
                className="min-w-0 break-all font-mono text-2xl font-semibold tracking-tight tabular-nums"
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
            </HoverHint>
            {priorBadge}
          </div>
          <span className="-mt-1 text-xs text-muted-foreground">
            {domain.min} – {domain.max}
            {targetText != null ? ` · ${targetText}` : ""}
          </span>
          <HoverHint content={valueLabel}>
            <svg
              viewBox="0 0 120 65"
              role="img"
              aria-label={valueLabel}
              // The figure sits at the top like every tile; the arc fills the
              // rest and rests on the bottom edge.
              preserveAspectRatio="xMidYMax meet"
              className="min-h-0 w-full flex-1"
            >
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
              {(plotOptions.threshold ?? []).flatMap(({ value, color }, i) => {
                const t = (value - domain.min) / (domain.max - domain.min);
                if (!(t >= 0 && t <= 1)) return [];
                const cos = Math.cos(t * Math.PI);
                const sin = Math.sin(t * Math.PI);
                return [
                  <line
                    key={i}
                    data-canvas-threshold
                    x1={60 - 41 * cos}
                    y1={58 - 41 * sin}
                    x2={60 - 55 * cos}
                    y2={58 - 55 * sin}
                    stroke={resolveCanvasColor(color)}
                    strokeWidth={1.5}
                  />,
                ];
              })}
              {targetRatio != null && targetRatio >= 0 && targetRatio <= 1 ? (
                <circle
                  cx={60 - 48 * Math.cos(targetRatio * Math.PI)}
                  cy={58 - 48 * Math.sin(targetRatio * Math.PI)}
                  r={3}
                  // A target is the card's own goal, drawn like the bullet and
                  // progress target lines; gold means period comparison only.
                  fill="var(--foreground)"
                />
              ) : null}
              {priorMark !== null
                ? (() => {
                    // A small gold pointer outside the arc, tip inward.
                    const cos = Math.cos(priorMark * Math.PI);
                    const sin = Math.sin(priorMark * Math.PI);
                    const at = (r: number, side: number) =>
                      `${60 - r * cos + side * 2.75 * sin},${58 - r * sin - side * 2.75 * cos}`;
                    return (
                      <polygon
                        data-canvas-reference
                        points={`${at(52.5, 0)} ${at(58, 1)} ${at(58, -1)}`}
                        fill={priorColor}
                      />
                    );
                  })()
                : null}
            </svg>
          </HoverHint>
        </div>
      );
    return (
      // The figure stays at the top like every tile; the bar rests on the
      // bottom edge.
      <div className="flex min-h-0 flex-1 flex-col gap-2 px-4 pb-3">
        <div className="flex flex-wrap items-end gap-x-1.5 gap-y-1">
          <HoverHint content={exactActual}>
            <strong
              data-canvas-scalar
              className="min-w-0 break-all font-mono text-2xl font-semibold tracking-tight tabular-nums"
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
              {targetText != null ? (
                <span className="text-sm font-normal tracking-normal text-muted-foreground">
                  {" "}
                  / {targetText}
                </span>
              ) : null}
            </strong>
          </HoverHint>
          {priorBadge}
        </div>
        <HoverHint content={valueLabel}>
          <svg
            role="img"
            aria-label={valueLabel}
            viewBox="0 0 100 12"
            preserveAspectRatio="none"
            className={
              model.presetId === "bullet"
                ? "mt-auto h-3 w-full shrink-0"
                : "mt-auto h-2 w-full shrink-0"
            }
          >
            <rect width={100} height={12} fill="var(--muted)" />
            <rect
              y={model.presetId === "bullet" ? 3 : 0}
              width={clamped * 100}
              height={model.presetId === "bullet" ? 6 : 12}
              fill={resolveCanvasColor()}
              className="transition-[width] duration-300 ease-out motion-reduce:transition-none"
            />
            {/* Thresholds sit above the fill so they stay visible once passed. */}
            {(plotOptions.threshold ?? []).flatMap(({ value, color }, i) => {
              const x = (value - domain.min) / (domain.max - domain.min);
              return x < 0 || x > 1
                ? []
                : [
                    <line
                      key={i}
                      data-canvas-threshold
                      x1={x * 100}
                      x2={x * 100}
                      y1={0}
                      y2={12}
                      stroke={resolveCanvasColor(color)}
                      strokeWidth={2}
                      vectorEffect="non-scaling-stroke"
                    />,
                  ];
            })}
            {targetRatio != null && targetRatio >= 0 && targetRatio <= 1 ? (
              <line
                x1={targetRatio * 100}
                x2={targetRatio * 100}
                y1={0}
                y2={12}
                stroke="var(--foreground)"
                strokeWidth={2}
                vectorEffect="non-scaling-stroke"
              />
            ) : null}
            {priorMark !== null ? (
              <line
                data-canvas-reference
                x1={priorMark * 100}
                x2={priorMark * 100}
                y1={0}
                y2={12}
                stroke={priorColor}
                strokeWidth={CHART_STROKE_WIDTH}
                vectorEffect="non-scaling-stroke"
              />
            ) : null}
          </svg>
        </HoverHint>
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
  const comparisonColor = model.legacy
    ? CANVAS_LEGACY_COMPARISON_COLOR
    : resolveCanvasColor({ kind: "semanticRole", role: "comparison" });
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
  const copy = props.messages.customDashboards;
  const rows = fields.map((field, i) => {
    const value = canvasScalar(field);
    const ref =
      model.referenceRoles[roles.values ? "values" : "value"]?.[i] ??
      roles.compare?.[i];
    const base = ref
      ? canvasMetricDisplay(
          canvasScalar(ref),
          locale,
          ref,
          model.visual,
          model.legacy,
        )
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
      (model.legacy && field.column.aggregation
        ? (copy.definitions as Readonly<Record<string, string>> | undefined)?.[
            field.column.aggregation
          ]
        : undefined) ??
      field.column.label;
    const sameUnit = ref?.column.unit === field.column.unit;
    const change =
      curNum !== undefined && prevNum !== undefined && prevNum !== 0 && sameUnit
        ? (curNum - prevNum) / Math.abs(prevNum)
        : null;
    return {
      key: `${field.ref.datasetId}/${field.ref.fieldId}`,
      field,
      label,
      text: canvasMetricDisplay(
        value,
        locale,
        field,
        model.visual,
        model.legacy,
        compact ? "compact" : "normal",
      ),
      exact: canvasRawNumericLabel(value, field),
      base: base && base !== "—" && base !== "∅" ? base : null,
      change,
      polarity: canvasMetricPolarity(field, model.visual, model.legacy),
      current: curNum,
      reference: sameUnit ? prevNum : undefined,
    };
  });
  const scalar = (row: (typeof rows)[number], className: string) => (
    <HoverHint content={row.exact}>
      <strong
        data-canvas-scalar
        className={cn(
          "min-w-0 break-all font-mono font-semibold leading-none tracking-tight tabular-nums",
          className,
        )}
      >
        <span
          data-canvas-scalar-display
          aria-hidden={row.exact ? true : undefined}
        >
          {row.text}
        </span>
        {row.exact ? <span className="sr-only">{row.exact}</span> : null}
      </strong>
    </HoverHint>
  );
  const delta = (row: (typeof rows)[number], small: boolean) =>
    row.change !== null && row.base !== null ? (
      <CanvasChangeBadge
        change={row.change}
        polarity={row.polarity}
        label={copy.comparedToPrevious}
        small={small}
      />
    ) : row.base !== null ? (
      <span className="shrink-0 text-xs text-muted-foreground">{row.base}</span>
    ) : null;
  // Migrated Web Vitals tiles read like V1: rated icon, rated trend colour.
  const rating =
    model.legacy &&
    model.presetId !== "metric-list" &&
    rows.length === 1 &&
    lead?.column.aggregation
      ? performanceStatusOf(lead.column.aggregation, rows[0]?.current ?? null)
      : null;
  const trendColor = rating ? performanceStatusColor(rating) : color;
  const showTrend = trueTrend.length > 1 && plotOptions.trend !== "off";
  const trendPlot = showTrend ? (
    // A tile's trend has no axes, so it is always a filled area (spec rule
    // 1); "sparkline" only differs by fitting the value range, which the
    // non-count domain below already does.
    allExact && isBucket && trendField && lead ? (
      <div className="mt-3 min-h-12 flex-1">
        <MetricAreaChart
          points={trueTrend}
          color={trendColor}
          locale={locale}
          label={lead.column.label}
          timeZone={trendField.dataset.metadata.window?.timeZone ?? "UTC"}
          interval={interval}
          valueDomain={lead.column.unit === "count" ? "zero" : "data"}
          edgeFade={false}
          animationKey={createDatasetKey([
            datasetValue(trendField.dataset.id),
            datasetValue(trend[0]?.timestampMs),
          ])}
          comparisonPoints={comparable ? previous : undefined}
          comparisonColor={comparisonColor}
          comparisonLabel={props.messages.dashboardHeader?.previousPeriod}
          formatValue={(value) =>
            canvasMetricDisplay(
              datasetValue(value),
              locale,
              lead,
              model.visual,
              model.legacy,
            )
          }
        />
      </div>
    ) : (
      <div className="mt-3 flex min-h-10 flex-1 flex-col justify-end">
        <Sparkline points={trend} color={trendColor} />
      </div>
    )
  ) : null;
  const list = model.presetId === "metric-list" || rows.length > 1;
  if (list) {
    // The V1 metric list: one row per value, label then value and change.
    const stacked = props.size !== "fat";
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        <ul className="flex min-h-0 flex-1 flex-col px-4 pb-1">
          {rows.map((row) => (
            <li
              key={row.key}
              className={cn(
                "flex min-h-0 flex-1 border-b border-border/60 last:border-0",
                stacked
                  ? "flex-col justify-center gap-0.5"
                  : "items-center justify-between gap-2",
              )}
            >
              <HoverHint content={row.label} whenTruncated>
                <span className="min-w-0 truncate text-xs text-muted-foreground">
                  {row.label}
                </span>
              </HoverHint>
              <span className="flex shrink-0 items-baseline gap-1.5">
                {scalar(row, stacked && !compact ? "text-lg" : "text-base")}
                {delta(row, true)}
              </span>
            </li>
          ))}
        </ul>
        {trendPlot}
      </div>
    );
  }
  const row = rows[0];
  if (!row) return <NoPlot props={props} />;
  const referenceBars =
    !trendPlot &&
    row.change !== null &&
    row.current !== undefined &&
    row.reference !== undefined &&
    row.base !== null;
  // With neither trend nor bars, one muted line keeps the bottom from
  // standing empty: the window the figure covers and the previous value.
  const covered = lead?.dataset.metadata.window;
  const footnote =
    trendPlot || referenceBars
      ? null
      : [
          covered && covered.toMs > covered.fromMs
            ? new Intl.DateTimeFormat(props.locale, {
                month: "short",
                day: "numeric",
                timeZone: covered.timeZone,
              }).formatRange(covered.fromMs, covered.toMs - 1)
            : null,
          row.base !== null
            ? `${props.messages.dashboardHeader?.previousPeriod ?? ""} ${row.base}`.trim()
            : null,
        ]
          .filter(Boolean)
          .join(" · ") || null;
  // The V1 tile: value and change top-left at the same height on every
  // tile, the trend flush below it.
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="px-4">
        <p className="flex flex-wrap items-end gap-x-1.5 gap-y-1">
          {scalar(
            row,
            compact
              ? "text-lg"
              : props.size === "bigCube"
                ? "text-3xl"
                : "text-2xl",
          )}
          {delta(row, false)}
          {rating ? (
            <PerformanceStatusIcon
              status={rating}
              messages={props.messages}
              className="ml-auto self-center"
            />
          ) : null}
        </p>
        {/* The field name follows the figure, so the figure sits where the
            preset tiles put theirs. */}
        <HoverHint content={model.legacy ? null : row.label} whenTruncated>
          <span
            className={
              model.legacy
                ? "sr-only"
                : "mt-1.5 block min-w-0 truncate text-xs text-muted-foreground"
            }
          >
            {row.label}
          </span>
        </HoverHint>
      </div>
      {trendPlot}
      {referenceBars ? (
        <CanvasReferenceBars
          rows={[
            {
              key: "current",
              label: copy.card?.currentPeriod ?? "",
              value: row.current!,
              text: row.text,
              color,
            },
            {
              key: "reference",
              label: props.messages.dashboardHeader?.previousPeriod ?? "",
              value: row.reference!,
              text: row.base!,
              color: comparisonColor,
            },
          ]}
        />
      ) : null}
      {footnote ? (
        <p className="mt-auto truncate px-4 pb-3 text-xs text-muted-foreground">
          {footnote}
        </p>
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
}: {
  readonly points: readonly MetricPoint[];
  readonly color: string;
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
      className="h-full min-h-9 w-full"
    >
      {segments.map((segment, i) => {
        const start = segment[0]!,
          end = segment.at(-1)!;
        const stroke = segment.map(([x, y]) => x + "," + y).join(" ");
        return (
          <g key={i} data-canvas-mark="history-segment">
            {segment.length > 1 ? (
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
          order: { index: i, count: rows.length },
        }),
  }));
}

/**
 * Pie and donut in the V1 share anatomy: the ring beside (or above, when
 * tall) a legend of swatch, label and share; a bare ring with the hovered
 * slice in its centre on a small tile.
 */
function ShareRing({
  props,
  data,
  comparisonData,
}: {
  readonly props: CanvasPlotProps;
  readonly data: ReturnType<typeof radialData>;
  readonly comparisonData: ReturnType<typeof radialData>;
}) {
  const { model, locale, size } = props;
  const [highlight, setHighlight] = useState<string | null>(null);
  const pie = model.presetId === "pie";
  const previous = new Map(
    comparisonData.map(({ key, value }) => [key, value] as const),
  );
  const weight = model.roles.weight?.[0];
  const polarity = weight
    ? canvasMetricPolarity(weight, model.visual, model.legacy)
    : "neutral";
  const ring = (
    <DonutChart
      data={data}
      comparisonData={comparisonData}
      currentLabel={props.messages.customDashboards.card?.currentPeriod}
      comparisonLabel={props.messages.dashboardHeader?.previousPeriod}
      innerRadius={pie ? 0 : "68%"}
      outerRadius="96%"
      locale={locale}
      valueLabel={model.roles.weight?.[0]?.column.label ?? ""}
      highlightedKey={highlight}
      onHighlightChange={setHighlight}
      className="aspect-square h-full w-full"
    />
  );
  // Every slice is listed; a list longer than its room scrolls under the
  // fading masks instead of folding the rest into "+N".
  const list = (compact: boolean) => (
    <VerticalScrollMask
      className={cn(
        "min-w-0 text-xs",
        compact ? "max-h-[4.5rem] shrink-0" : "max-h-full min-h-0",
      )}
      maskClassName="from-card via-card/80 to-transparent"
      syncKey={data.length}
    >
      <ul>
        {data.map((slice) => (
          <li
            key={slice.key}
            onMouseEnter={() => setHighlight(slice.key)}
            onMouseLeave={() => setHighlight(null)}
            className={cn(
              "flex w-full items-center gap-2 px-1 transition-opacity",
              compact ? "h-6" : "h-7",
              highlight && highlight !== slice.key && "opacity-50",
            )}
          >
            <span
              className="size-2 shrink-0"
              style={{ background: slice.color }}
            />
            <HoverHint content={slice.label} whenTruncated>
              <span className="min-w-0 flex-1 truncate">{slice.label}</span>
            </HoverHint>
            <span className="shrink-0 font-mono tabular-nums text-muted-foreground">
              {percentFormatWithOneDecimal(locale, slice.share)}
            </span>
            {comparisonData.length && !compact ? (
              <CanvasReferenceChange
                current={slice.value}
                reference={previous.get(slice.key)}
                label={props.messages.customDashboards.comparedToPrevious}
                fresh={props.messages.customDashboards.card?.newInPeriod}
                polarity={polarity}
              />
            ) : null}
          </li>
        ))}
      </ul>
    </VerticalScrollMask>
  );
  if (size === "cube" && !props.focus) {
    const centered = pie
      ? undefined
      : (data.find(({ key }) => key === highlight) ?? data[0]);
    // No room beside the ring: the full list sits under it.
    return (
      <div className="flex h-full min-h-0 w-full flex-1 flex-col px-2 pb-3">
        <div
          className="flex min-h-0 flex-1 items-center justify-center px-2"
          style={{ containerType: "size" }}
        >
          <div
            className="relative aspect-square"
            style={{ width: "min(100cqw, 100cqh)" }}
          >
            {ring}
            {centered ? (
              <div className="pointer-events-none absolute inset-[22%] flex flex-col items-center justify-center gap-0.5 text-center">
                <span className="line-clamp-2 max-w-full break-words text-[11px] leading-tight text-muted-foreground">
                  {centered.label}
                </span>
                <span className="font-mono text-sm font-semibold tabular-nums">
                  {percentFormatWithOneDecimal(locale, centered.share)}
                </span>
              </div>
            ) : null}
          </div>
        </div>
        {list(true)}
      </div>
    );
  }
  return (
    <div
      className={cn(
        "flex h-full min-h-0 w-full flex-1 gap-4 px-4 pb-4",
        size === "tall" ? "flex-col" : "items-center",
      )}
      style={{ containerType: "size" }}
    >
      <div
        className="aspect-square shrink-0 self-center"
        style={{
          width: size === "tall" ? "min(100cqw, 55cqh)" : "min(48cqw, 100cqh)",
        }}
      >
        {ring}
      </div>
      <div className="flex min-h-0 min-w-0 flex-1 flex-col justify-center self-stretch">
        {list(false)}
      </div>
    </div>
  );
}

function RadialPlot(props: CanvasPlotProps) {
  const { model } = props;
  if (model.presetId === "gauge") return <MetricPlot {...props} />;
  if (model.legacy && model.presetId === "radar")
    return <CanvasLegacyCategoryRadar {...props} />;
  if (model.legacy && model.presetId === "donut")
    return <CanvasLegacyCategoryShare {...props} />;
  if (model.presetId === "pie" || model.presetId === "donut") {
    const data = radialData(props);
    if (!data.length) return <NoPlot props={props} />;
    // The previous-period ring pairs each slice's green step with its gold step.
    const order = new Map(data.map(({ key }, i) => [key, i] as const));
    return (
      <ShareRing
        props={props}
        data={data}
        comparisonData={radialData(props, true).map((item) => ({
          ...item,
          color: comparisonColorAt(
            order.get(item.key) ?? data.length,
            data.length,
          ),
        }))}
      />
    );
  }
  if (model.presetId === "radar") {
    const dimension = model.roles.dimension?.[0],
      value = model.roles.value?.[0],
      series = model.roles.series?.[0];
    const dataset = sameCanvasDataset([dimension, value, series]);
    if (!dataset || !dimension || !value) return <NoPlot props={props} />;
    const lineKeys = new Map<
      string,
      { key: string; color: string; label: string }
    >();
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
          label: series && serie ? legend(props, series, row) : "",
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
    // The header's previous period: each line's last-period outline, matched
    // by category and series, drawn under it as a gold dashed polygon.
    const refDimension = referenceTwin(props, dimension),
      refValue = referenceTwin(props, value),
      refSeries = series ? referenceTwin(props, series) : undefined;
    const refDataset = sameCanvasDataset([refDimension, refValue, refSeries]);
    const compared = new Set<string>();
    if (refDataset && refDimension && refValue && (!series || refSeries))
      for (const row of refDataset.rows) {
        const val = canvasNumber(
          canvasFieldValue(refValue, row),
          refValue.column,
        );
        if (!val) continue;
        const target = byDimension.get(
          createDatasetKey([canvasFieldValue(refDimension, row)]),
        );
        const serie = refSeries ? canvasFieldValue(refSeries, row) : null;
        const line = lineKeys.get(serie ? createDatasetKey([serie]) : "value");
        if (!target || !line) continue;
        target[`${line.key}Reference`] = val.value;
        compared.add(line.key);
      }
    const lines = [...lineKeys.values()];
    // The V1 radar anatomy: hairline grid, 10px muted ticks, a 1.5px line
    // over a light fill; several series add a legend underneath.
    return (
      <div className="flex min-h-0 w-full flex-1 flex-col">
        <ChartContainer
          config={{}}
          className="aspect-auto min-h-0 w-full flex-1 px-2 pb-3"
        >
          <RadarChart data={[...byDimension.values()]} outerRadius="68%">
            <PolarGrid stroke="var(--color-border)" />
            <PolarAngleAxis
              dataKey="label"
              tick={{ fontSize: 10, fill: "var(--color-muted-foreground)" }}
            />
            {lines.flatMap(({ key }, i) =>
              compared.has(key)
                ? [
                    <Radar
                      key={`${key}Reference`}
                      data-canvas-reference
                      dataKey={`${key}Reference`}
                      fill="none"
                      stroke={canvasComparisonColor(i, lines.length)}
                      strokeWidth={CHART_STROKE_WIDTH}
                      strokeDasharray={CHART_COMPARISON_DASH}
                      isAnimationActive={false}
                    />,
                  ]
                : [],
            )}
            {lines.map(({ key, color }) => (
              <Radar
                key={key}
                dataKey={key}
                fill={color}
                stroke={color}
                strokeWidth={1.5}
                fillOpacity={lines.length > 1 ? 0.12 : 0.2}
                isAnimationActive={false}
              />
            ))}
          </RadarChart>
        </ChartContainer>
        {lines.length > 1 ? (
          <div className="flex shrink-0 flex-wrap gap-x-3 gap-y-1 px-4 pb-3 text-xs text-muted-foreground">
            {lines.map(({ key, color, label }) => (
              <span
                key={key}
                className="inline-flex min-w-0 items-center gap-1.5"
              >
                <span
                  className="size-2 shrink-0"
                  style={{ background: color }}
                />
                <span className="truncate">{label}</span>
              </span>
            ))}
          </div>
        ) : null}
      </div>
    );
  }
  return <NoPlot props={props} />;
}

/** Rows a data table adds each time its end scrolls into view. */
const TABLE_BATCH = 50;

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

/** A ranking's previous length: a thin gold line along the row's foot. */
const TABLE_REFERENCE = canvasComparisonColor(0, 1);

/** Canvas tables size each value column to its content, so a narrow card
 * keeps room for the labels; the shared card tables fix their widths. */
const FIT_COLUMN = "w-px whitespace-nowrap";

interface CanvasTableRow {
  readonly key: string;
  readonly row: DatasetRow;
}

/** A cell's text, with its exact number on hover when the shown text is
 * rounded or cut short. */
function CanvasTableText({
  field,
  row,
  model,
  locale,
}: {
  readonly field: CanvasBoundField;
  readonly row: DatasetRow;
  readonly model: CanvasPlotProps["model"];
  readonly locale: CanvasPlotProps["locale"];
}) {
  const cell = canvasFieldValue(field, row);
  const text = formatCanvasFieldCell(cell, locale, field, model.visual);
  const exact = canvasRawNumericLabel(cell, field);
  return (
    <HoverHint
      content={exact ?? text}
      whenTruncated={exact == null || exact === text}
    >
      <span data-value-state={cell.kind} className="block truncate">
        {text}
      </span>
    </HoverHint>
  );
}

/**
 * The ranking and data table presets, and every card's data view, in the
 * same card table as the analysis rankings: sticky sortable header, share
 * bar with the previous period's gold line, change columns under the
 * header comparison, click-to-filter and rows added as the end scrolls
 * into view.
 */
export function CanvasDataTable({
  model,
  locale,
  messages,
  focus = false,
  size,
  onSelect,
}: Pick<
  CanvasPlotProps,
  "model" | "locale" | "messages" | "focus" | "onSelect"
> & {
  readonly size?: CanvasPlotProps["size"];
}) {
  const [shown, setShown] = useState(TABLE_BATCH);
  const [group, setGroup] = useState("");
  const [sort, setSort] = useState<TabbedDataTableSortState<string> | null>(
    null,
  );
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
  const rank = model.presetId === "ranking";
  const rows = useMemo(
    () => (dataset && fields ? rawGrid(dataset, fields, rank) : []),
    [dataset, fields, rank],
  );
  // Under the header comparison each measure gains a change column; a
  // one-column card keeps only the first so the values stay readable.
  const narrow = size === "cube" || size === "tall";
  const previous = useMemo(() => {
    const out = new Map<string, ReadonlyMap<string, ReferenceCell>>();
    if (!fields || active?.reference) return out;
    for (const field of fields) {
      if (field.column.role !== "measure" || (narrow && out.size)) continue;
      const cells = referenceByRow({ model, locale, messages }, field);
      if (cells) out.set(field.ref.fieldId, cells);
    }
    return out;
  }, [fields, active?.reference, narrow, model, locale, messages]);
  const displayLimit =
    model.visual.mode === "preset"
      ? model.visual.options.displayLimit
      : undefined;
  const limited = displayLimit && !focus ? rows.slice(0, displayLimit) : rows;
  if (!active || !dataset || !fields?.length || !rows.length)
    return (
      <p className="px-4 text-sm text-muted-foreground">
        {messages.common.noData}
      </p>
    );
  const tabs = groups.map((g, i) => ({
    value: g.id,
    label: `${sideLabels[g.reference ? 1 : 0]} ${i + 1}`,
  })) as unknown as readonly [
    TabbedDataTableTab<string>,
    ...TabbedDataTableTab<string>[],
  ];
  // A ranking shades each row by its first measure, like the V1 tables.
  const barField = rank
    ? fields.find((f) => f.column.role === "measure")
    : undefined;
  const measureOf = (f: CanvasBoundField, row: DatasetRow) =>
    canvasNumber(canvasFieldValue(f, row), f.column)?.value;
  const priorOf = (f: CanvasBoundField, key: string) =>
    previous.get(f.ref.fieldId)?.get(key);
  const changeOf = (f: CanvasBoundField, row: CanvasTableRow) => {
    const current = measureOf(f, row.row);
    const prior = priorOf(f, row.key)?.value;
    return current != null && prior ? (current - prior) / Math.abs(prior) : NaN;
  };
  // Each compared measure is followed by its change column.
  const [labelField, ...valueFields] = fields;
  const labelChange = previous.has(labelField.ref.fieldId);
  const columns: TabbedDataTableColumn<CanvasTableRow>[] = [
    ...(labelChange ? [{ field: labelField, change: true }] : []),
    ...valueFields.flatMap((field) => [
      { field, change: false },
      ...(previous.has(field.ref.fieldId) ? [{ field, change: true }] : []),
    ]),
  ].map(({ field: f, change }): TabbedDataTableColumn<CanvasTableRow> => {
    if (change)
      return {
        key: `${f.ref.fieldId}:change`,
        widthClassName: FIT_COLUMN,
        label: messages.common.change,
        getValue: (row) => changeOf(f, row),
        format: (_value, row) => {
          const prior = priorOf(f, row.key);
          return (
            <CanvasReferenceChange
              current={measureOf(f, row.row)}
              reference={prior?.value}
              label={
                prior
                  ? `${messages.dashboardHeader.previousPeriod} ${prior.text}`
                  : undefined
              }
              fresh={messages.customDashboards.card.newInPeriod}
              polarity={canvasMetricPolarity(f, model.visual, model.legacy)}
            />
          );
        },
      };
    const measure = f.column.role === "measure";
    return {
      key: f.ref.fieldId,
      label: f.column.label,
      getValue: (row) => (measure ? (measureOf(f, row.row) ?? NaN) : NaN),
      sortable: measure,
      widthClassName: FIT_COLUMN,
      align: measure ? "end" : "start",
      className: measure ? "font-mono tabular-nums" : undefined,
      format: (_value, row) => (
        <CanvasTableText
          field={f}
          row={row.row}
          model={model}
          locale={locale}
        />
      ),
    };
  });
  // A ranking keeps its rank order under its first measure; other tables
  // keep the source order until a header is pressed.
  const applied: TabbedDataTableSortState<string> | null =
    sort ??
    (rank && barField
      ? { key: barField.ref.fieldId, direction: "desc" }
      : null);
  const appliedColumn = applied
    ? columns.find((column) => column.key === applied.key)
    : undefined;
  const tableRows = limited.map((row) => ({
    key: createDatasetKey(row.key),
    row,
  }));
  const sorted = appliedColumn
    ? [...tableRows].sort((a, b) => {
        const left = appliedColumn.getValue(a, "");
        const right = appliedColumn.getValue(b, "");
        // Missing values stay last in either direction.
        if (Number.isNaN(left) || Number.isNaN(right))
          return Number(Number.isNaN(left)) - Number(Number.isNaN(right));
        return (left - right) * (applied?.direction === "asc" ? 1 : -1);
      })
    : tableRows;
  const filterable =
    onSelect &&
    (rank || model.presetId === "table") &&
    !active.reference &&
    labelField.column.role === "dimension" &&
    labelField.column.type !== "instant"
      ? onSelect
      : undefined;
  return (
    <div className="flex min-h-0 flex-1 flex-col pb-3">
      <TabbedDataTableView
        tabs={tabs}
        value={active.id}
        onValueChange={(next) => {
          setGroup(next);
          setShown(TABLE_BATCH);
          setSort(null);
        }}
        headerHidden={groups.length < 2}
        columns={columns}
        rows={sorted.slice(0, shown)}
        state="ready"
        labelColumnLabel={labelField.column.label}
        loadingLabel={messages.common.loading}
        emptyLabel={messages.common.noData}
        sortByTab={applied ? { [active.id]: applied } : undefined}
        defaultSort={
          applied ?? { key: labelField.ref.fieldId, direction: "desc" }
        }
        sortIdle={!applied}
        onSortChange={(_tab, next) => {
          setSort(next);
          setShown(TABLE_BATCH);
        }}
        hasMore={sorted.length > shown}
        onLoadMore={() => setShown((n) => n + TABLE_BATCH)}
        progress={barField ? barField.ref.fieldId : false}
        progressBasis="max"
        progressReference={
          barField ? (row) => priorOf(barField, row.key)?.value : undefined
        }
        progressReferenceColor={TABLE_REFERENCE}
        className={cn(
          "min-h-0 flex-1",
          CARD_TABLE_CLASS,
          "[&_table]:table-auto [&_thead_button>span]:hidden",
        )}
        viewportClassName="min-h-0 flex-1 max-h-none"
        getRowKey={(row) => row.key}
        getRowInteractive={() => filterable !== undefined}
        onRowClick={
          filterable
            ? (row) =>
                filterable({
                  kind: "category",
                  field: labelField.ref,
                  values: [canvasFieldValue(labelField, row.row)],
                })
            : undefined
        }
        renderLabel={(row) => (
          <CanvasTableText
            field={labelField}
            row={row.row}
            model={model}
            locale={locale}
          />
        )}
      />
    </div>
  );
}

/** Calls `onReach` when the returned ref's element is in view while
 * `enabled`, so a long table can add its next batch of rows. A new `step`
 * observes again, so a sentinel still in view after a batch asks again. */
function useRevealSentinel(
  enabled: boolean,
  step: number,
  onReach: () => void,
) {
  const [node, setNode] = useState<HTMLElement | null>(null);
  const latest = useRef(onReach);
  useEffect(() => {
    latest.current = onReach;
  });
  useEffect(() => {
    if (!enabled || !node || typeof IntersectionObserver === "undefined")
      return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) latest.current();
      },
      { rootMargin: "0px 0px 120px 0px" },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [enabled, node, step]);
  return setNode;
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

/** Pivot headers share the data table's 32px header height. */
const PIVOT_HEAD = "h-8";

/** Pivots the card's rows into row × column cells, or undefined when the
 * roles are missing, a cell repeats or the grid would be too large. */
function pivotGrid(props: CanvasPlotProps) {
  const rowFields = props.model.roles.rows ?? [],
    colFields = props.model.roles.columns ?? [];
  const valueFields = props.model.roles.values ?? [];
  const dataset = sameCanvasDataset([
    ...rowFields,
    ...colFields,
    ...valueFields,
  ]);
  if (!dataset || !rowFields.length || !colFields.length || !valueFields.length)
    return undefined;
  const pivRows = new Map<
    string,
    {
      label: string;
      cells: Map<string, DatasetValue[]>;
      /** The source row of each cell, to find its reference twin. */
      keys: Map<string, string>;
    }
  >();
  const pivCols = new Map<string, string>();
  for (const row of dataset.rows) {
    const rk = createDatasetKey(rowFields.map((f) => canvasFieldValue(f, row)));
    const ck = createDatasetKey(colFields.map((f) => canvasFieldValue(f, row)));
    const entry = pivRows.get(rk) ?? {
      label: rowFields.map((f) => legend(props, f, row)).join(" · "),
      cells: new Map(),
      keys: new Map(),
    };
    if (entry.cells.has(ck)) return undefined;
    entry.cells.set(
      ck,
      valueFields.map((f) => canvasFieldValue(f, row)),
    );
    entry.keys.set(ck, createDatasetKey(row.key));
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
      return undefined;
  }
  return { rowFields, valueFields, pivRows, pivCols };
}

function PivotPlot(props: CanvasPlotProps) {
  const [shown, setShown] = useState(TABLE_BATCH);
  const pivot = pivotGrid(props);
  const more = (pivot?.pivRows.size ?? 0) > shown;
  const sentinel = useRevealSentinel(more, shown, () =>
    setShown((n) => n + TABLE_BATCH),
  );
  if (!pivot) return <NoPlot props={props} />;
  const { rowFields, valueFields, pivRows, pivCols } = pivot;
  const showCols = [...pivCols.entries()];
  const proof = valueFields.map(hasCanvasCompletePartition);
  const totals = proof.includes(true);
  // Rows arrive in batches as the table scrolls; columns scroll sideways.
  const showRows = [...pivRows.entries()].slice(0, shown);
  // Under the header comparison a cell's tooltip carries its previous value.
  const previous = valueFields.map((f) => referenceByRow(props, f));
  const previousHint = (
    f: CanvasBoundField,
    index: number,
    cell: DatasetValue,
    rowKey: string | undefined,
  ) => {
    const prior = rowKey ? previous[index]?.get(rowKey) : undefined;
    if (!previous[index]) return null;
    return (
      <span className="flex items-center gap-2">
        <span>
          {props.messages.dashboardHeader.previousPeriod}{" "}
          <span className="font-mono">{prior?.text ?? "–"}</span>
        </span>
        <CanvasReferenceChange
          current={canvasNumber(cell, f.column)?.value}
          reference={prior?.value}
          fresh={props.messages.customDashboards.card.newInPeriod}
          polarity={canvasMetricPolarity(
            f,
            props.model.visual,
            props.model.legacy,
          )}
        />
      </span>
    );
  };
  return (
    <div className="flex min-h-0 flex-1 flex-col pb-3">
      <VerticalScrollMask
        className="min-h-0 flex-1"
        maskClassName="from-card via-card/80 to-transparent"
        syncKey={showRows.length}
      >
        <Table
          className="tabular-nums [&_tr>*:first-child]:pl-4 [&_tr>*:last-child]:pr-4"
          aria-rowcount={pivRows.size + (totals ? 2 : 1)}
          aria-colcount={
            1 + (pivCols.size + (totals ? 1 : 0)) * valueFields.length
          }
        >
          <TableHeader>
            <TableRow className="hover:bg-transparent">
              <TableHead scope="col" className={PIVOT_HEAD}>
                {rowFields.map(({ column }) => column.label).join(" · ")}
              </TableHead>
              {showCols.flatMap(([key, label]) =>
                valueFields.map((f) => (
                  <TableHead
                    key={`${key}${f.ref.fieldId}`}
                    scope="col"
                    className={cn(
                      PIVOT_HEAD,
                      "text-right text-muted-foreground",
                    )}
                  >
                    {label} · {f.column.label}
                  </TableHead>
                )),
              )}
              {totals
                ? valueFields.map((f) => (
                    <TableHead
                      key={"subtotal-" + f.ref.fieldId}
                      scope="col"
                      className={cn(
                        PIVOT_HEAD,
                        "text-right text-muted-foreground",
                      )}
                    >
                      {"\u03a3 " + f.column.label}
                    </TableHead>
                  ))
                : null}
            </TableRow>
          </TableHeader>
          <TableBody>
            {showRows.map(([key, row]) => (
              <TableRow key={key}>
                <TableHead
                  scope="row"
                  className="h-auto py-2 font-normal leading-5"
                >
                  {row.label}
                </TableHead>
                {showCols.flatMap(([ck]) =>
                  valueFields.map((f, i) => {
                    const cell = row.cells.get(ck)?.[i] ?? {
                      kind: "missing" as const,
                    };
                    return (
                      <HoverHint
                        key={`${ck}${f.ref.fieldId}`}
                        content={previousHint(f, i, cell, row.keys.get(ck))}
                      >
                        <TableCell
                          adjustCheckboxPadding={false}
                          data-value-state={cell.kind}
                          className="text-right leading-5"
                        >
                          {formatCanvasFieldCell(
                            cell,
                            props.locale,
                            f,
                            props.model.visual,
                          )}
                        </TableCell>
                      </HoverHint>
                    );
                  }),
                )}
                {totals
                  ? valueFields.map((f, i) => (
                      <TableCell
                        key={"subtotal-" + f.ref.fieldId}
                        adjustCheckboxPadding={false}
                        className="border-l border-border text-right leading-5"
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
                      </TableCell>
                    ))
                  : null}
              </TableRow>
            ))}
            {more ? (
              <TableRow aria-hidden className="border-0 hover:bg-transparent">
                <TableCell
                  ref={sentinel}
                  adjustCheckboxPadding={false}
                  colSpan={
                    1 +
                    (showCols.length + (totals ? 1 : 0)) * valueFields.length
                  }
                  className="h-px p-0"
                />
              </TableRow>
            ) : null}
          </TableBody>
          {totals ? (
            <TableFooter className="bg-transparent">
              <TableRow className="hover:bg-transparent">
                <TableHead scope="row" className="h-auto py-2">
                  {"\u03a3"}
                </TableHead>
                {showCols.flatMap(([key]) =>
                  valueFields.map((f, i) => {
                    const entries = [...pivRows.values()].flatMap((row) => {
                      const values = row.cells.get(key);
                      return values ? [values] : [];
                    });
                    return (
                      <TableCell
                        key={key + "-total-" + f.ref.fieldId}
                        adjustCheckboxPadding={false}
                        className="text-right leading-5"
                      >
                        {formatCanvasFieldCell(
                          provenSubtotal(f, entries, i, proof[i] === true),
                          props.locale,
                          f,
                          props.model.visual,
                        )}
                      </TableCell>
                    );
                  }),
                )}
                {valueFields.map((f, i) => (
                  <TableCell
                    key={"grand-" + f.ref.fieldId}
                    adjustCheckboxPadding={false}
                    className="border-l border-border text-right leading-5"
                  >
                    {formatCanvasFieldCell(
                      proof[i] === true
                        ? canvasScalar(f)
                        : datasetValue(undefined),
                      props.locale,
                      f,
                      props.model.visual,
                    )}
                  </TableCell>
                ))}
              </TableRow>
            </TableFooter>
          ) : null}
        </Table>
      </VerticalScrollMask>
    </div>
  );
}

export function CanvasBasicPlot(props: CanvasPlotProps) {
  const { model } = props;
  if (model.legacy && model.presetId === "category-bar")
    return <CanvasLegacyCategoryBar {...props} />;
  if (model.legacy && model.presetId === "ratio-bar")
    return <CanvasLegacyCategoryShare {...props} />;
  const legacyTable =
    legacyCanvasTableRows(model) ?? legacyCanvasRankingRows(model);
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
