import { type CSSProperties, useMemo, useState } from "react";
import {
  CanvasChartEmpty,
  CanvasMeterChart,
  CanvasMetricTileChart,
  CanvasPivotTableChart,
  CanvasRadarChart,
  CanvasShareRingChart,
  CanvasTextBlock,
} from "@insightflare/product-ui/canvas-charts";
import { MetricAreaChart } from "@insightflare/product-ui/charts";
import { RealtimeStatusDot } from "@insightflare/product-ui/realtime";
import {
  type TabbedDataTableColumn,
  type TabbedDataTableSortState,
  type TabbedDataTableTab,
  TabbedDataTableView,
} from "@insightflare/ui/tabbed-table";

import { filterRowAction } from "@/components/dashboard/common/row-actions";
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
} from "@/lib/analytics/dataset";
import type { CanvasPresetOptions } from "@/lib/custom-dashboards/contract/visualization-v2";
import {
  boundCanvasField,
  type CanvasBoundField,
  canvasFieldOverride,
  canvasFieldValue,
  canvasNumber,
  canvasRawNumericLabel,
  canvasScalar,
  canvasShownValue,
  canvasUnitText,
  durationValueHasUnit,
  formatCanvasFieldCell,
  hasCanvasCompletePartition,
  sameCanvasDataset,
} from "@/lib/custom-dashboards/query/canvas-view-model";
import { percentFormatWithOneDecimal } from "@/lib/dashboard/format";
import type { DashboardInterval } from "@/lib/dashboard/query-state";
import { getRuntimeMessages } from "@/lib/i18n/runtime-messages";
import { cn } from "@/lib/utils";

import { ChartLegend } from "./canvas-chart-chrome";
import {
  CanvasChangeBadge,
  canvasMetricDisplay,
  canvasMetricPolarity,
  CanvasReferenceBars,
  CanvasReferenceChange,
  CanvasShareChange,
} from "./canvas-metric-presentation";
import {
  canvasComparisonColor,
  canvasComparisonInGradient,
  resolveCanvasColor,
} from "./canvas-palette";
import {
  referenceByRow,
  type ReferenceCell,
  referenceRows,
  referenceTipRows,
  referenceTwin,
  shareSlices,
} from "./canvas-plot-fields";
import { PlotEmpty, plotSelect } from "./canvas-plot-recharts-kit";
import type { CanvasPlotProps } from "./canvas-render";
import {
  canvasOmittedText,
  canvasValueDisplay,
  canvasValueText,
  CategoryLabel,
  presentCategory,
} from "./category-labels";
import { CARD_TABLE_CLASS } from "./category-table";
import { HoverHint } from "./hover-hint";
import { comparisonColorAt, OTHER_COLOR } from "./palette";
import { PerformanceStatusIcon } from "./performance-status";

function legend(
  props: CanvasPlotProps,
  field: CanvasBoundField,
  row: DatasetRow,
) {
  return (
    canvasValueText(field, row, props.locale, props.model.visual) ??
    formatCanvasFieldCell(
      canvasFieldValue(field, row),
      props.locale,
      field,
      props.model.visual,
    )
  );
}

function NoPlot({ props }: { readonly props: CanvasPlotProps }) {
  return <PlotEmpty props={props} />;
}

type ThresholdBand = NonNullable<CanvasPresetOptions["threshold"]>[number];

/**
 * The band a value falls in: the last whose start is below it, or the first
 * when the value is at or below every start.
 */
export function canvasThresholdBand(
  bands: readonly ThresholdBand[] | undefined,
  value: number | undefined,
): ThresholdBand | undefined {
  if (!bands?.length || value === undefined || !Number.isFinite(value))
    return undefined;
  const sorted = [...bands].sort((a, b) => a.value - b.value);
  let band = sorted[0];
  for (const item of sorted) if (item.value < value) band = item;
  return band;
}

const THRESHOLD_RATINGS = {
  "threshold-good": "great",
  "threshold-warn": "needs-improvement",
  "threshold-bad": "poor",
} as const;

function thresholdRating(color: ThresholdBand["color"]) {
  return color.kind === "semanticRole" &&
    Object.hasOwn(THRESHOLD_RATINGS, color.role)
    ? THRESHOLD_RATINGS[color.role as keyof typeof THRESHOLD_RATINGS]
    : null;
}

function MetricPlot(props: CanvasPlotProps) {
  const { model, locale } = props;
  const roles = model.roles;
  const fields = roles.values ?? roles.value ?? roles.actual ?? [];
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
    const priorField = referenceTwin(props, lead);
    const prior =
      priorField && priorField.column.unit === lead.column.unit
        ? canvasNumber(canvasScalar(priorField), priorField.column)?.value
        : undefined;
    // A bullet graph's own scale runs past everything it compares, so its
    // target mark sits inside the bar.
    const end =
      targetValue != null && targetValue > 0 && model.presetId === "bullet"
        ? Math.max(
            targetValue,
            a?.value ?? 0,
            prior ?? 0,
            ...(plotOptions.threshold ?? []).map(({ value }) => value),
          ) * 1.2
        : targetValue;
    const domain =
      plotOptions.range ??
      (end != null && end > 0 ? { min: 0, max: end } : null);
    // A gauge is its scale; a bar without one (a target of zero or less and
    // no range) still shows its figure and target.
    if (!a || (!domain && model.presetId === "gauge"))
      return <NoPlot props={props} />;
    const position = (value: number | undefined) =>
      domain && value !== undefined
        ? (value - domain.min) / (domain.max - domain.min)
        : null;
    const ratio = position(a.value);
    const clamped = ratio === null ? 0 : Math.min(1, Math.max(0, ratio));
    const targetRatio = position(targetValue);
    // The card's own numbers (target, range ends) read as the actual does.
    const onScale = (value: number) =>
      formatCanvasFieldCell(datasetValue(value), locale, lead, model.visual);
    const exactActual = canvasRawNumericLabel(canvasScalar(lead), lead);
    const actualText = formatCanvasFieldCell(
      canvasScalar(lead),
      locale,
      lead,
      model.visual,
    );
    const targetText = target
      ? formatCanvasFieldCell(
          canvasScalar(target),
          locale,
          target,
          model.visual,
        )
      : targetValue === undefined
        ? undefined
        : onScale(targetValue);
    // The header's previous period: a gold mark at last period's value and
    // the change beside the figure; the target keeps its dark mark.
    // A previous value off the scale fills its bar like the actual does; a
    // gauge has no place for its mark, so only the label says it.
    const priorRatio = position(prior);
    const priorMark =
      priorRatio === null ||
      (model.presetId === "gauge" && (priorRatio < 0 || priorRatio > 1))
        ? null
        : Math.min(1, Math.max(0, priorRatio));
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
          polarity={canvasMetricPolarity(lead, model.visual)}
          label={priorLabel ?? undefined}
        />
      ) : null;
    const fieldDescription = [
      canvasFieldOverride(lead, model.visual)?.label ?? lead.column.label,
      durationValueHasUnit(lead, model.visual)
        ? null
        : canvasUnitText(lead.column.unit),
    ]
      .filter((part): part is string => Boolean(part))
      .join(" · ");
    const targetDescription =
      model.presetId === "gauge" && targetText != null
        ? `${props.messages.customDashboards.canvas.editor.target} ${targetText}`
        : undefined;
    // Rounded down: a target not yet reached never reads as 100%.
    const completionText =
      model.presetId === "progress" && targetValue != null && targetValue > 0
        ? new Intl.NumberFormat(locale, { style: "percent" }).format(
            Math.floor((a.value / targetValue) * 100 + 1e-9) / 100,
          )
        : undefined;
    const valueLabel = [
      fieldDescription,
      exactActual ?? actualText,
      targetDescription ?? targetText,
      completionText,
      priorLabel,
    ]
      .filter((v) => v != null)
      .join(" · ");
    return (
      <CanvasMeterChart
        kind={model.presetId}
        actualText={actualText}
        exactActual={exactActual}
        targetText={targetText}
        targetDescription={targetDescription}
        completionText={completionText}
        priorLegendLabel={priorLabel ?? undefined}
        valueLabel={valueLabel}
        fieldDescription={fieldDescription}
        large={props.size === "bigCube"}
        badge={priorBadge}
        actual={a.value}
        min={domain?.min ?? 0}
        max={domain?.max ?? 0}
        minText={domain ? onScale(domain.min) : undefined}
        maxText={domain ? onScale(domain.max) : undefined}
        unscaled={!domain}
        clamped={clamped}
        outOfRange={ratio !== null && (ratio < 0 || ratio > 1)}
        targetRatio={targetRatio}
        priorMark={priorMark}
        priorColor={priorColor}
        color={resolveCanvasColor()}
        thresholds={(plotOptions.threshold ?? []).map(({ value, color }) => ({
          value,
          color: resolveCanvasColor(color),
        }))}
      />
    );
  }
  const lead = fields[0];
  const realtime = lead?.column.aggregation === "realtime.active-visitors";
  const onlineTrend = realtime
    ? lead?.dataset.metadata.realtimeOnlineTrend
    : undefined;
  const trendField = roles.trend?.[0];
  const trend = trendField
    ? metricHistory(trendField)
    : (onlineTrend?.points.map((point) => ({ ...point, approximate: false })) ??
      []);
  const referenceTrend = metricHistory(model.referenceRoles.trend?.[0]);
  const trendDataset =
    trendField?.dataset ?? (onlineTrend ? lead?.dataset : undefined);
  const interval = trendField
    ? (trendDataset?.metadata.grain as DashboardInterval | undefined)
    : onlineTrend
      ? "minute"
      : undefined;
  const isBucket =
    interval !== undefined &&
    ["minute", "hour", "day", "week", "month"].includes(interval);
  const color = resolveCanvasColor();
  // A lone filled area is chart-1 everywhere, as on a single-series area
  // chart; lines and sparklines keep the single-series colour.
  const areaColor = resolveCanvasColor({
    kind: "approvedThemeToken",
    token: "chart-1",
  });
  const realtimeTrendColor = resolveCanvasColor({
    kind: "approvedThemeToken",
    token: "chart-3",
  });
  const comparisonColor = resolveCanvasColor({
    kind: "semanticRole",
    role: "comparison",
  });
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
    // A bound comparison field is what the card was authored against, so it
    // stands in place of the header's previous period and goes by its own
    // name.
    const compare = roles.compare?.[i];
    const ref =
      compare ?? model.referenceRoles[roles.values ? "values" : "value"]?.[i];
    const base = ref
      ? canvasMetricDisplay(canvasScalar(ref), locale, ref, model.visual)
      : null;
    const baseLabel = !compare
      ? (props.messages.dashboardHeader?.previousPeriod ?? "")
      : (canvasFieldOverride(compare, model.visual)?.label ??
        (compare.column.label !== field.column.label
          ? compare.column.label
          : props.messages.customDashboards.canvas.roles.compare));
    const curNum = canvasNumber(value, field.column)?.value,
      prevNum = ref
        ? canvasNumber(canvasScalar(ref), ref.column)?.value
        : undefined;
    const override = canvasFieldOverride(field, model.visual);
    const label =
      override?.label ??
      props.seriesLabels?.[field.ref.datasetId] ??
      field.column.label;
    const sameUnit = ref?.column.unit === field.column.unit;
    const previousCell = ref ? canvasScalar(ref) : undefined;
    const exactMoney = field.column.unit?.startsWith("currency-minor:");
    const change =
      curNum !== undefined && prevNum !== undefined && prevNum !== 0 && sameUnit
        ? exactMoney &&
          value.kind === "value" &&
          typeof value.value === "string" &&
          previousCell?.kind === "value" &&
          typeof previousCell.value === "string" &&
          /^-?\d+$/.test(value.value) &&
          /^-?\d+$/.test(previousCell.value)
          ? Number(BigInt(value.value) - BigInt(previousCell.value)) /
            Math.abs(prevNum)
          : (curNum - prevNum) / Math.abs(prevNum)
        : null;
    return {
      key: `${field.ref.datasetId}/${field.ref.fieldId}`,
      field,
      label,
      text: canvasMetricDisplay(value, locale, field, model.visual),
      exact: canvasRawNumericLabel(value, field),
      base: base && base !== "—" && base !== "∅" ? base : null,
      baseLabel,
      compared: Boolean(compare),
      change,
      polarity: canvasMetricPolarity(field, model.visual),
      current: curNum,
      reference: sameUnit ? prevNum : undefined,
    };
  });
  // A tile with thresholds takes its band's colour, and a band in a
  // good / warning / bad role shows its rating beside the figure.
  const band =
    model.presetId === "metric" && rows.length === 1
      ? canvasThresholdBand(plotOptions.threshold, rows[0]?.current)
      : undefined;
  const rating = band ? thresholdRating(band.color) : null;
  const trendColor = band ? resolveCanvasColor(band.color) : color;
  const showTrend = trueTrend.length > 1 && plotOptions.trend !== "off";
  // A tile's trend has no axes, so it is always a filled area (spec rule
  // 1); "sparkline" only differs by fitting the value range, which counts
  // otherwise anchor at zero and every other unit fits already.
  const areaTrend =
    showTrend && allExact && isBucket && trendDataset && lead ? (
      <MetricAreaChart
        points={trueTrend}
        color={band ? trendColor : realtime ? realtimeTrendColor : areaColor}
        locale={locale}
        label={lead.column.label}
        timeZone={
          (trendField
            ? trendDataset.metadata.window?.timeZone
            : onlineTrend?.timeZone) ?? "UTC"
        }
        interval={interval}
        valueDomain={
          lead.column.unit === "count" && plotOptions.trend !== "sparkline"
            ? "zero"
            : "data"
        }
        edgeFade={false}
        showAxes={props.focus}
        mark={realtime ? "bar" : "area"}
        animationKey={createDatasetKey([
          datasetValue(trendDataset.id),
          datasetValue(trend[0]?.timestampMs),
        ])}
        comparisonPoints={comparable ? previous : undefined}
        comparisonColor={comparisonColor}
        comparisonLabel={props.messages.dashboardHeader?.previousPeriod}
        formatValue={(value) =>
          canvasMetricDisplay(datasetValue(value), locale, lead, model.visual)
        }
      />
    ) : undefined;
  // Enlarged, the two lines are named; a tile leaves that to the tooltip.
  const trendArea =
    areaTrend && props.focus && comparable ? (
      <div className="flex h-full min-h-0 flex-col">
        <div className="min-h-0 flex-1">{areaTrend}</div>
        <ChartLegend
          items={[
            { key: "current", label: lead!.column.label, color: areaColor },
            {
              key: "previous",
              label: props.messages.dashboardHeader?.previousPeriod ?? "",
              color: comparisonColor,
            },
          ]}
        />
      </div>
    ) : (
      areaTrend
    );
  const trendProps = {
    trendArea,
    sparkline:
      showTrend && !areaTrend
        ? { points: trend, color: trendColor }
        : undefined,
  };
  const list = model.presetId === "metric-list" || rows.length > 1;
  const delta = (row: (typeof rows)[number], small: boolean) =>
    row.change !== null && row.base !== null ? (
      <CanvasChangeBadge
        change={row.change}
        polarity={row.polarity}
        label={
          row.compared
            ? `${row.baseLabel} ${row.base}`
            : copy.comparedToPrevious
        }
        small={small}
      />
    ) : row.base !== null ? (
      <span className="shrink-0 text-xs text-muted-foreground">
        {`${row.baseLabel} ${row.base}`.trim()}
      </span>
    ) : null;
  const sceneRows = rows.map((row) => ({
    key: row.key,
    label: row.label,
    text: row.text,
    exact: row.exact,
    delta: delta(row, list),
  }));
  if (list)
    // The V1 metric list: one row per value, label then value and change.
    return (
      <CanvasMetricTileChart
        layout="list"
        rows={sceneRows}
        stacked={props.size !== "fat"}
        {...trendProps}
      />
    );
  const row = rows[0];
  if (!row) return <NoPlot props={props} />;
  const referenceBars =
    !showTrend &&
    row.change !== null &&
    row.current !== undefined &&
    row.reference !== undefined &&
    row.base !== null;
  // With neither trend nor bars, one muted line keeps the bottom from
  // standing empty: the window the figure covers and the previous value.
  const covered = lead?.dataset.metadata.window;
  const footnote =
    showTrend || referenceBars
      ? null
      : [
          covered && covered.toMs > covered.fromMs
            ? coveredDays(covered, props.locale)
            : null,
          row.base !== null ? `${row.baseLabel} ${row.base}`.trim() : null,
        ]
          .filter(Boolean)
          .join(" · ") || null;
  return (
    <CanvasMetricTileChart
      layout="tile"
      // The footnote already names the previous value; say it once.
      rows={sceneRows
        .slice(0, 1)
        .map((scene) =>
          footnote && row.change === null ? { ...scene, delta: null } : scene,
        )}
      bigCube={props.size === "bigCube"}
      hideLabel={row.label === props.title}
      rating={
        rating ? (
          <PerformanceStatusIcon
            status={rating}
            messages={props.messages}
            className="ml-auto self-center"
          />
        ) : lead?.dataset.metadata.realtimeLive &&
          !plotOptions.threshold?.length ? (
          <span
            role="img"
            aria-label={props.messages.realtime.activeNow}
            className="ml-auto flex shrink-0 self-center"
          >
            <RealtimeStatusDot status="connected" />
          </span>
        ) : null
      }
      {...trendProps}
      referenceBars={
        referenceBars ? (
          <CanvasReferenceBars
            large={props.size === "bigCube"}
            rows={[
              {
                key: "current",
                label: row.compared
                  ? row.label
                  : (copy.card?.currentPeriod ?? ""),
                value: row.current!,
                text: row.text,
                color,
              },
              {
                key: "reference",
                label: row.baseLabel,
                value: row.reference!,
                text: row.base!,
                color: comparisonColor,
              },
            ]}
          />
        ) : null
      }
      footnote={footnote}
    />
  );
}

/** Less than this is told by its days alone, also over the turn of a year. */
const YEAR_MS = 330 * 86_400_000;

function coveredDays(
  {
    fromMs,
    toMs,
    timeZone,
  }: {
    readonly fromMs: number;
    readonly toMs: number;
    readonly timeZone: string;
  },
  locale: CanvasPlotProps["locale"],
) {
  const format = new Intl.DateTimeFormat(locale, {
    month: "short",
    day: "numeric",
    timeZone,
  });
  const year = new Intl.DateTimeFormat("en", { year: "numeric", timeZone });
  const last = toMs - 1;
  // A range over two years is written with both of them, which no small card
  // has room for.
  return toMs - fromMs < YEAR_MS && year.format(fromMs) !== year.format(last)
    ? `${format.format(fromMs)} – ${format.format(last)}`
    : format.formatRange(fromMs, last);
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

/**
 * Pie and donut in the V1 share anatomy: the ring beside (or above, when
 * tall) a legend of swatch, label and share; a small tile is the bare ring,
 * read by hovering.
 */
function ShareRing({
  props,
  data,
  comparisonData,
}: {
  readonly props: CanvasPlotProps;
  readonly data: ReturnType<typeof shareSlices>;
  readonly comparisonData: ReturnType<typeof shareSlices>;
}) {
  const { model, locale, size } = props;
  const previous = new Map(
    comparisonData.map(({ key, share }) => [key, share] as const),
  );
  const weight = model.roles.weight?.[0];
  const polarity = weight
    ? canvasMetricPolarity(weight, model.visual)
    : "neutral";
  return (
    <CanvasShareRingChart
      slices={data.map((slice) => ({
        ...slice,
        shareText: percentFormatWithOneDecimal(locale, slice.share),
        select: props.onSelect ? slice.select : undefined,
        change: (
          <CanvasShareChange
            current={slice.share}
            reference={previous.get(slice.key)}
            label={props.messages.customDashboards.comparedToPrevious}
            fresh={props.messages.customDashboards.card?.newInPeriod}
            polarity={polarity}
          />
        ),
      }))}
      comparisonData={comparisonData}
      onSelect={plotSelect(props)}
      pie={model.presetId === "pie"}
      size={size}
      focus={props.focus}
      locale={locale}
      valueLabel={weight?.column.label ?? ""}
      currentLabel={props.messages.customDashboards.card?.currentPeriod}
      comparisonLabel={props.messages.dashboardHeader?.previousPeriod}
    />
  );
}

/** Spokes and outlines a radar can tell apart. */
const RADAR_AXES = 24;
const RADAR_SERIES = 8;

/** Whether a radar spoke without a row is a zero: a count or sum read whole. */
function absentIsZero(field: CanvasBoundField, reference = false) {
  const { column, dataset } = field;
  const { completeness, truncated, cursor, provenance } = dataset.metadata;
  return (
    !truncated &&
    !cursor &&
    completeness !== "partial" &&
    (reference || completeness === "complete") &&
    provenance !== "derived" &&
    column.semanticType !== "rank" &&
    (column.additivity === "additive" || column.unit === "count")
  );
}

/** The entries with the largest weight, in their own order. */
function largest<T>(
  entries: readonly T[],
  cap: number,
  weight: (entry: T) => number,
): readonly T[] {
  if (entries.length <= cap) return entries;
  const kept = new Set(
    [...entries].sort((a, b) => weight(b) - weight(a)).slice(0, cap),
  );
  return entries.filter((entry) => kept.has(entry));
}

function RadarPlot(props: CanvasPlotProps) {
  const { model, locale } = props;
  const dimension = model.roles.dimension?.[0],
    value = model.roles.value?.[0],
    series = model.roles.series?.[0];
  const dataset = sameCanvasDataset([dimension, value, series]);
  if (!dataset || !dimension || !value) return <NoPlot props={props} />;
  const text = (cell: DatasetValue) =>
    formatCanvasFieldCell(cell, locale, value, model.visual);
  const point = (field: CanvasBoundField, row: DatasetRow) => {
    const cell = canvasFieldValue(field, row);
    const read = canvasNumber(cell, field.column);
    return read ? { value: read.value, text: text(cell) } : null;
  };
  type Point = NonNullable<ReturnType<typeof point>>;
  const axisById = new Map<
    string,
    { id: string; label: string; time: number }
  >();
  const bySeries = new Map<
    string,
    {
      id: string;
      serie: DatasetValue | null;
      label: string;
      points: Map<string, Point | null>;
    }
  >();
  for (const row of dataset.rows) {
    const category = canvasFieldValue(dimension, row);
    const id = createDatasetKey([category]);
    const serie = series ? canvasFieldValue(series, row) : null;
    const sid = serie ? createDatasetKey([serie]) : "value";
    let line = bySeries.get(sid);
    if (!line) {
      line = {
        id: sid,
        serie,
        label: series ? legend(props, series, row) : "",
        points: new Map(),
      };
      bySeries.set(sid, line);
    }
    if (line.points.has(id)) return <NoPlot props={props} />;
    line.points.set(id, point(value, row));
    if (!axisById.has(id))
      axisById.set(id, {
        id,
        label: legend(props, dimension, row),
        time: category.kind === "value" ? Number(category.value) : 0,
      });
  }
  const shown = largest([...bySeries.values()], RADAR_SERIES, (line) =>
    [...line.points.values()].reduce(
      (sum, entry) => sum + Math.abs(entry?.value ?? 0),
      0,
    ),
  );
  const timed = dimension.column.type === "instant";
  const spokes = [...axisById.values()];
  if (timed) spokes.sort((a, b) => a.time - b.time);
  const cap = props.focus ? RADAR_AXES * 2 : RADAR_AXES;
  // Time keeps the latest spokes; other categories the largest.
  const axes = timed
    ? spokes.slice(-cap)
    : largest(spokes, cap, ({ id }) =>
        shown.reduce(
          (sum, line) => sum + Math.abs(line.points.get(id)?.value ?? 0),
          0,
        ),
      );
  if (axes.length < 3 || !shown.length) return <NoPlot props={props} />;
  // The header's previous period: each line's last-period outline, matched
  // by category and series, drawn under it as a gold dashed polygon.
  const refDimension = referenceTwin(props, dimension),
    refValue = referenceTwin(props, value),
    refSeries = series ? referenceTwin(props, series) : undefined;
  const refDataset = sameCanvasDataset([refDimension, refValue, refSeries]);
  const before = new Map<string, Map<string, Point>>();
  if (refDataset && refDimension && refValue && (!series || refSeries))
    for (const row of refDataset.rows) {
      const entry = point(refValue, row);
      if (!entry) continue;
      const serie = refSeries ? canvasFieldValue(refSeries, row) : null;
      const sid = serie ? createDatasetKey([serie]) : "value";
      const points = before.get(sid) ?? new Map<string, Point>();
      points.set(
        createDatasetKey([canvasFieldValue(refDimension, row)]),
        entry,
      );
      before.set(sid, points);
    }
  const zero = { value: 0, text: text(datasetValue(0)) };
  const fill = absentIsZero(value);
  const refFill = refValue ? absentIsZero(refValue, true) : false;
  const lines = shown.map((line, i) => {
    const prior = before.get(line.id);
    const compared = axes.some(({ id }) => prior?.has(id));
    return {
      key: `series${i}`,
      label: line.label,
      color: resolveCanvasColor(
        undefined,
        line.serie
          ? {
              scope: series?.column.dimensionIdentity ?? "radar",
              key: [line.serie],
              // Series take greens in turn, so two never share one.
              order: { index: i, count: shown.length },
            }
          : undefined,
      ),
      referenceColor: compared
        ? canvasComparisonColor(i, shown.length)
        : undefined,
      at: (id: string) =>
        line.points.has(id) ? line.points.get(id) : fill ? zero : undefined,
      priorAt: (id: string) =>
        compared ? (prior?.get(id) ?? (refFill ? zero : undefined)) : undefined,
    };
  });
  const polarity = canvasMetricPolarity(value, model.visual);
  // The V1 radar anatomy: hairline grid, 10px muted ticks, a 1.5px line
  // over a light fill; several series add a legend underneath.
  return (
    <CanvasRadarChart
      compact={props.size === "cube" && !props.focus}
      rows={axes.map(({ id, label }, index) => {
        const row: Record<string, number | string> = { label, index };
        for (const line of lines) {
          const current = line.at(id);
          const prior = line.priorAt(id);
          if (current) row[line.key] = current.value;
          if (prior) row[`${line.key}Reference`] = prior.value;
        }
        return row;
      })}
      tips={axes.map(({ id, label }) => ({
        title: label,
        rows: lines.flatMap((line) => {
          const current = line.at(id);
          const prior = line.priorAt(id);
          const color = line.referenceColor;
          return [
            {
              key: line.key,
              label: line.label || value.column.label,
              color: line.color,
              value: current?.text ?? "—",
            },
            ...(!color
              ? []
              : current
                ? referenceTipRows(
                    props,
                    line.key,
                    current.value,
                    prior,
                    color,
                    polarity,
                  )
                : prior
                  ? [
                      {
                        key: `${line.key}:reference`,
                        label:
                          props.messages.dashboardHeader?.previousPeriod ?? "",
                        color,
                        value: prior.text,
                      },
                    ]
                  : []),
          ];
        }),
      }))}
      lines={lines.map(({ key, color, label, referenceColor }) => ({
        key,
        color,
        label,
        referenceColor,
      }))}
      more={bySeries.size - shown.length}
      note={
        spokes.length > axes.length
          ? `+${spokes.length - axes.length} ${dimension.column.label}`
          : undefined
      }
    />
  );
}

function RadialPlot(props: CanvasPlotProps) {
  const { model } = props;
  if (model.presetId === "gauge") return <MetricPlot {...props} />;
  if (model.presetId === "pie" || model.presetId === "donut") {
    const data = shareSlices(props);
    if (!data.length) return <NoPlot props={props} />;
    // The previous-period ring pairs each slice's green step with its gold step.
    const order = new Map(data.map(({ key }, i) => [key, i] as const));
    return (
      <ShareRing
        props={props}
        data={data}
        comparisonData={shareSlices(
          props,
          true,
          order.has("other:rest") ? new Set(order.keys()) : undefined,
        ).map((item) => {
          const at = order.get(item.key);
          // One gold would merge a gradient's slices, so there each previous
          // slice keeps its current colour and is dashed.
          return canvasComparisonInGradient(data.length)
            ? {
                ...item,
                color: data[at ?? -1]?.color ?? OTHER_COLOR,
                dashed: true,
              }
            : {
                ...item,
                color: comparisonColorAt(at ?? data.length, data.length),
              };
        })}
      />
    );
  }
  if (model.presetId === "radar") return <RadarPlot {...props} />;
  return <NoPlot props={props} />;
}

/** Rows a data table adds each time its end scrolls into view. */
const TABLE_BATCH = 50;

function tableFields(
  model: CanvasPlotProps["model"],
  reference: boolean,
): readonly CanvasBoundField[] {
  const roles = reference ? model.referenceRoles : model.roles;
  const columnsOf = (dataset: CanvasBoundField["dataset"]) =>
    dataset.columns.map((column) => ({
      ref: { datasetId: dataset.id, fieldId: column.id },
      column,
      dataset,
    }));
  // A funnel or cohort chart binds one field and draws the whole result.
  if (model.family === "funnel" || model.family === "cohort") {
    const source = Object.values(roles).flat()[0]?.dataset;
    if (source) return columnsOf(source);
  }
  const chosen = (
    model.presetId === "table"
      ? [...(roles.dimensions ?? []), ...(roles.measures ?? [])]
      : Object.values(roles).flat()
  ).filter((field): field is CanvasBoundField => field !== undefined);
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
    if (specialized) return columnsOf(specialized);
  }
  return inputs.flatMap(columnsOf);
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

/** Table widths in rem: the least the first column keeps, then the others. */
const TABLE_LABEL_REM = 8;
const TABLE_NARROW_LABEL_REM = 4;
/** A text's room in Latin characters; a CJK character takes two. */
const textUnits = (label: string) =>
  [...label].reduce((sum, char) => sum + (char.charCodeAt(0) > 255 ? 2 : 1), 0);

/** The narrowest column that shows a header and its figures whole, the last
 * one regardless. */
const TABLE_COLUMNS = [
  { units: 6, figure: 6, rem: 5, width: "w-20" },
  { units: 12, figure: 11, rem: 7, width: "w-28" },
  { units: Infinity, figure: Infinity, rem: 11, width: "w-44" },
] as const;
/** The same for a one-column card, whose two columns sit closer together. */
const NARROW_TABLE_COLUMNS = [
  { units: 6, figure: 7, rem: 5, width: "w-20" },
  { units: 8, figure: 9, rem: 6, width: "w-24" },
  { units: 12, figure: 11, rem: 7, width: "w-28" },
  { units: Infinity, figure: Infinity, rem: 11, width: "w-44" },
] as const;
const NARROW_TABLE_CLASS =
  "[&_td:first-child>div]:pr-2 [&_td:last-child>div]:pl-2 [&_th:first-child>div]:pr-2";

/** The same for the first column beside a longer text, such as a link's name
 * beside where it leads; the longer one takes what room is left. */
const SHORT_LABEL_COLUMNS = [
  { units: 9, rem: 6, width: "[&_thead_th:first-child]:w-24" },
  { units: 14, rem: 9, width: "[&_thead_th:first-child]:w-36" },
] as const;

/** The header and the first column stay put while the card scrolls, both ways
 * in one viewport. First cells turn opaque only once scrolled sideways. */
const CANVAS_TABLE_CLASS =
  "[&_table]:min-w-(--canvas-table-min) [&_[data-slot=table-container]]:overflow-visible! [&_[data-slot=table-container]_.os-scrollbar-viewport]:overflow-visible! [&_[data-slot=table-container]_.os-scrollbar]:hidden [&_[data-slot=table-container]>[aria-hidden]]:hidden [&_.bg-gradient-to-b]:hidden [&_.bg-gradient-to-t]:h-3 [&_thead_th]:z-[2] [&_thead_th:first-child]:left-0 [&_thead_th:first-child]:z-[3] [&_tbody_td:first-child]:sticky [&_tbody_td:first-child]:left-0 [&_tbody_td:first-child]:z-[1] in-data-scrolled-x:[&_tbody_td:first-child]:bg-card";

/** A row's previous share: a thin gold line along the row's foot. */
const TABLE_REFERENCE = canvasComparisonColor(0, 1);

interface CanvasTableRow {
  readonly key: string;
  readonly row: DatasetRow;
}

/** A cell's text, with its exact number on hover when the shown text is
 * rounded or cut short; a text value reads as its field's value display
 * says, with its icon. */
function CanvasTableText({
  field,
  row,
  model,
  locale,
  messages,
}: {
  readonly field: CanvasBoundField;
  readonly row: DatasetRow;
  readonly model: CanvasPlotProps["model"];
  readonly locale: CanvasPlotProps["locale"];
  readonly messages: CanvasPlotProps["messages"];
}) {
  const cell = canvasFieldValue(field, row);
  const shown = canvasShownValue(field, row);
  const omitted = canvasOmittedText(field, shown, locale, row);
  if (omitted)
    return (
      <HoverHint content={omitted} whenTruncated>
        <span data-value-state={shown.kind} className="block truncate">
          {omitted}
        </span>
      </HoverHint>
    );
  const display = canvasValueDisplay(field, model.visual);
  // Queries return exact decimals as text, which still format as numbers.
  const numeric = /^(integer|number|decimal)$/.test(field.column.type);
  if (!numeric && shown.kind === "value" && typeof shown.value === "string") {
    if (display === "plain")
      return (
        <HoverHint content={shown.value} whenTruncated>
          <span data-value-state={shown.kind} className="block truncate">
            {shown.value}
          </span>
        </HoverHint>
      );
    const presentation = presentCategory(
      display,
      shown.value,
      locale,
      messages,
    );
    const label = <CategoryLabel presentation={presentation} />;
    // A label drawn its own way brings its own hint.
    return presentation.node ? (
      label
    ) : (
      <HoverHint content={presentation.label} whenTruncated>
        <div className="min-w-0">{label}</div>
      </HoverHint>
    );
  }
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
 * The table preset, and every card's data view, in the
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
  const options = model.visual.mode === "preset" ? model.visual.options : {};
  if (!active || !dataset || !fields?.length || !dataset.rows.length)
    return <CanvasChartEmpty text={messages.common.noData} />;
  const tabs = groups.map((g, i) => ({
    value: g.id,
    label: `${sideLabels[g.reference ? 1 : 0]} ${i + 1}`,
  })) as unknown as readonly [
    TabbedDataTableTab<string>,
    ...TabbedDataTableTab<string>[],
  ];
  const firstMeasure = fields.find((f) => f.column.role === "measure");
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
  // A ranking in a one-column card shortens its labels, which can be read in
  // full on hover, rather than push the value it ranks by out of view.
  const closeUp = narrow && valueFields.length === 1 && !previous.size;
  const longest = (f: CanvasBoundField) =>
    dataset.rows.slice(0, TABLE_BATCH).reduce((most, row) => {
      const cell = canvasShownValue(f, row);
      return cell.kind === "value"
        ? Math.max(most, textUnits(String(cell.value)))
        : most;
    }, textUnits(f.column.label));
  const texts = valueFields.filter(
    ({ column }) => column.role === "dimension" && column.type === "string",
  );
  const labelUnits = texts.length === 1 ? longest(labelField) : Infinity;
  const shortLabel =
    !narrow &&
    !labelChange &&
    texts.length === 1 &&
    longest(texts[0]!) > labelUnits
      ? SHORT_LABEL_COLUMNS.find(({ units }) => labelUnits <= units)
      : undefined;
  const widths =
    closeUp || (shortLabel && !focus) ? NARROW_TABLE_COLUMNS : TABLE_COLUMNS;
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
        widthClassName: "w-20",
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
              polarity={canvasMetricPolarity(f, model.visual)}
            />
          );
        },
      };
    const measure = f.column.role === "measure";
    // The rows first shown say how long this column's figures get.
    const figure = measure
      ? dataset.rows
          .slice(0, TABLE_BATCH)
          .reduce(
            (most, row) =>
              Math.max(
                most,
                textUnits(
                  formatCanvasFieldCell(
                    canvasFieldValue(f, row),
                    locale,
                    f,
                    model.visual,
                  ),
                ),
              ),
            0,
          )
      : 0;
    return {
      key: f.ref.fieldId,
      label: f.column.label,
      getValue: (row) => (measure ? (measureOf(f, row.row) ?? NaN) : NaN),
      sortable: measure,
      // Focus has the room to show every figure whole.
      widthClassName:
        shortLabel && f === texts[0]
          ? // The header gives a column without a width a narrow one.
            "w-auto"
          : widths.find(
              (column) =>
                textUnits(f.column.label) <= column.units &&
                figure <= column.figure &&
                (!focus || column.units > 12),
            )!.width,
      align: measure ? "end" : "start",
      className: measure ? "font-mono tabular-nums" : undefined,
      format: (_value, row) => (
        <CanvasTableText
          field={f}
          row={row.row}
          model={model}
          locale={locale}
          messages={messages}
        />
      ),
    };
  });
  const minWidth = columns.reduce(
    (sum, column) =>
      sum +
      (widths.find(({ width }) => width === column.widthClassName)?.rem ??
        TABLE_LABEL_REM),
    shortLabel?.rem ?? (closeUp ? TABLE_NARROW_LABEL_REM : TABLE_LABEL_REM),
  );
  // Rows keep the order their query gave them until a header is pressed.
  const appliedColumn = sort
    ? columns.find((column) => column.key === sort.key)
    : undefined;
  const tableRows = dataset.rows.map((row) => ({
    key: createDatasetKey(row.key),
    row,
  }));
  const ordered = appliedColumn
    ? [...tableRows].sort((a, b) => {
        const left = appliedColumn.getValue(a, "");
        const right = appliedColumn.getValue(b, "");
        // Missing values stay last in either direction.
        if (Number.isNaN(left) || Number.isNaN(right))
          return Number(Number.isNaN(left)) - Number(Number.isNaN(right));
        return (
          (left - right) * (sort?.direction === "asc" ? 1 : -1) ||
          a.key.localeCompare(b.key)
        );
      })
    : tableRows;
  // The display limit keeps the first rows in the order shown.
  const sorted =
    options.displayLimit && !focus
      ? ordered.slice(0, options.displayLimit)
      : ordered;
  // Each row is shaded by its share of the sorted measure, or of the first
  // measure while the order is the query's or a change column's.
  const shadeField =
    model.presetId === "table" && options.shading !== "hide"
      ? (fields.find(
          (f) =>
            f.column.role === "measure" && f.ref.fieldId === appliedColumn?.key,
        ) ?? firstMeasure)
      : undefined;
  const filterable =
    onSelect &&
    model.presetId === "table" &&
    !active.reference &&
    labelField.column.role === "dimension" &&
    labelField.column.type !== "instant" &&
    labelField.column.dimensionIdentity
      ? onSelect
      : undefined;
  return (
    <div
      className="flex min-h-0 flex-1 flex-col"
      style={{ "--canvas-table-min": `${minWidth}rem` } as CSSProperties}
      onScrollCapture={(event) => {
        const scroller = event.target as HTMLElement;
        if (
          scroller.scrollWidth <= scroller.clientWidth ||
          !scroller.querySelector("table")
        )
          return;
        event.currentTarget.toggleAttribute(
          "data-scrolled-x",
          scroller.scrollLeft > 0,
        );
      }}
    >
      <TabbedDataTableView
        tabs={tabs}
        value={active.id}
        onValueChange={(next) => {
          setGroup(next);
          setShown(TABLE_BATCH);
          setSort(null);
        }}
        headerHidden={groups.length < 2}
        // The row animation wrapper clips, which would unpin the header.
        animate={false}
        scrollAxis="both"
        columns={columns}
        rows={sorted.slice(0, shown)}
        state="ready"
        labelColumnLabel={labelField.column.label}
        loadingLabel={messages.common.loading}
        emptyLabel={messages.common.noData}
        sortByTab={sort ? { [active.id]: sort } : undefined}
        defaultSort={sort ?? { key: labelField.ref.fieldId, direction: "desc" }}
        sortIdle={!sort}
        onSortChange={(_tab, next) => {
          setSort(next);
          setShown(TABLE_BATCH);
        }}
        hasMore={sorted.length > shown}
        onLoadMore={() => setShown((n) => n + TABLE_BATCH)}
        progress={shadeField ? shadeField.ref.fieldId : false}
        progressReference={
          shadeField ? (row) => priorOf(shadeField, row.key)?.value : undefined
        }
        progressReferenceColor={TABLE_REFERENCE}
        className={cn(
          "min-h-0 flex-1",
          CARD_TABLE_CLASS,
          CANVAS_TABLE_CLASS,
          (closeUp || shortLabel) && NARROW_TABLE_CLASS,
          shortLabel?.width,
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
        getRowCopyText={(row) =>
          String(canvasFieldValue(labelField, row.row) ?? "")
        }
        getRowActions={(row) =>
          filterable
            ? [
                filterRowAction(messages, false, () =>
                  filterable({
                    kind: "category",
                    field: labelField.ref,
                    values: [canvasFieldValue(labelField, row.row)],
                  }),
                ),
              ]
            : []
        }
        renderLabel={(row) => (
          <CanvasTableText
            field={labelField}
            row={row.row}
            model={model}
            locale={locale}
            messages={messages}
          />
        )}
      />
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

const PIVOT_CELLS = 32000;

/** Pivots the card's rows into row × column cells, or undefined when the
 * roles are missing or a cell repeats. */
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
  // What orders each column: a time by its instant, anything else by where
  // its value first appeared.
  const colOrder = new Map<string, number[]>();
  const seen = colFields.map(() => new Map<string, number>());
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
    pivCols.set(ck, colFields.map((f) => legend(props, f, row)).join(" · "));
    colOrder.set(
      ck,
      colFields.map((f, i) => {
        const cell = canvasFieldValue(f, row);
        if (f.column.type === "instant")
          return cell.kind === "value" ? Number(cell.value) : Infinity;
        const id = createDatasetKey([cell]);
        const at = seen[i]!.get(id) ?? seen[i]!.size;
        seen[i]!.set(id, at);
        return at;
      }),
    );
    if (pivRows.size * pivCols.size * valueFields.length > PIVOT_CELLS)
      return "too-large" as const;
  }
  const columns = colFields.some((f) => f.column.type === "instant")
    ? [...pivCols].sort(([a], [b]) => {
        const left = colOrder.get(a)!;
        const right = colOrder.get(b)!;
        const at = left.findIndex((value, i) => value !== right[i]);
        return at < 0 ? 0 : left[at]! - right[at]!;
      })
    : [...pivCols];
  return { rowFields, valueFields, pivRows, pivCols: new Map(columns) };
}

function PivotPlot(props: CanvasPlotProps) {
  const [shown, setShown] = useState(TABLE_BATCH);
  const pivot = pivotGrid(props);
  if (!pivot) return <NoPlot props={props} />;
  if (pivot === "too-large")
    return (
      <CanvasChartEmpty
        text={
          getRuntimeMessages(props.locale).customDashboards.canvas.render
            .pivotTooLarge
        }
      />
    );
  const { rowFields, valueFields, pivRows, pivCols } = pivot;
  const colFields = props.model.roles.columns ?? [];
  const more = pivRows.size > shown;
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
          polarity={canvasMetricPolarity(f, props.model.visual)}
        />
      </span>
    );
  };
  const text = (cell: DatasetValue, f: CanvasBoundField) =>
    formatCanvasFieldCell(cell, props.locale, f, props.model.visual);
  // A one-column card has no room for a second line; the tooltip still has it.
  const narrow = props.size === "cube" || props.size === "tall";
  // Previous totals by row, by column and by row and column together.
  const before = valueFields.map((f, i) => {
    const twin = referenceTwin(props, f);
    const rows = referenceRows(props, f);
    if (narrow || !twin || !rows) return null;
    const rowSums = new Map<string, number>();
    const colSums = new Map<string, number>();
    let all = 0;
    for (const row of rows) {
      const value = canvasNumber(canvasFieldValue(f, row), f.column)?.value;
      if (value == null) continue;
      const rk = createDatasetKey(
        rowFields.map((d) => canvasFieldValue(d, row)),
      );
      const ck = createDatasetKey(
        colFields.map((d) => canvasFieldValue(d, row)),
      );
      rowSums.set(rk, (rowSums.get(rk) ?? 0) + value);
      colSums.set(ck, (colSums.get(ck) ?? 0) + value);
      all += value;
    }
    // A period before is never proven complete, only known to be cut.
    const { completeness, truncated, cursor } = twin.dataset.metadata;
    const complete =
      proof[i] === true && completeness !== "partial" && !truncated && !cursor;
    return { rowSums, colSums, all, complete };
  });
  const changeLine = (
    f: CanvasBoundField,
    current: DatasetValue,
    reference: number | undefined,
  ) =>
    narrow ? undefined : (
      <CanvasReferenceChange
        current={canvasNumber(current, f.column)?.value}
        reference={reference}
        fresh={props.messages.customDashboards.card.newInPeriod}
        polarity={canvasMetricPolarity(f, props.model.visual)}
      />
    );
  const total = (
    key: string,
    f: CanvasBoundField,
    i: number,
    current: DatasetValue,
    reference: number | undefined,
  ) => ({
    key,
    text: text(current, f),
    change: before[i]?.complete ? changeLine(f, current, reference) : undefined,
  });
  const single = valueFields.length === 1 ? valueFields[0]!.column.label : null;
  const rowNames = rowFields.map(({ column }) => column.label).join(" · ");
  return (
    <CanvasPivotTableChart
      rowHeader={single ? `${rowNames} · ${single}` : rowNames}
      columnHeaders={showCols.flatMap(([key, label]) =>
        valueFields.map((f) => ({
          key: `${key}${f.ref.fieldId}`,
          label: single ? label : `${label} · ${f.column.label}`,
        })),
      )}
      subtotalHeaders={
        totals
          ? valueFields.map((f) => ({
              key: "subtotal-" + f.ref.fieldId,
              label: single ? "Σ" : "Σ " + f.column.label,
            }))
          : []
      }
      rows={showRows.map(([key, row]) => ({
        key,
        label: row.label,
        cells: showCols.flatMap(([ck]) =>
          valueFields.map((f, i) => {
            const cell = row.cells.get(ck)?.[i] ?? {
              kind: "missing" as const,
            };
            return {
              key: `${ck}${f.ref.fieldId}`,
              text: text(cell, f),
              state: cell.kind,
              hint: previousHint(f, i, cell, row.keys.get(ck)),
              change: previous[i]
                ? changeLine(
                    f,
                    cell,
                    previous[i]?.get(row.keys.get(ck) ?? "")?.value,
                  )
                : undefined,
            };
          }),
        ),
        subtotals: totals
          ? valueFields.map((f, i) =>
              total(
                "subtotal-" + f.ref.fieldId,
                f,
                i,
                provenSubtotal(f, row.cells.values(), i, proof[i] === true),
                before[i]?.rowSums.get(key),
              ),
            )
          : [],
      }))}
      footer={
        totals
          ? {
              label: "Σ",
              cells: showCols.flatMap(([key]) =>
                valueFields.map((f, i) => {
                  const entries = [...pivRows.values()].flatMap((row) => {
                    const values = row.cells.get(key);
                    return values ? [values] : [];
                  });
                  return total(
                    key + "-total-" + f.ref.fieldId,
                    f,
                    i,
                    provenSubtotal(f, entries, i, proof[i] === true),
                    before[i]?.colSums.get(key),
                  );
                }),
              ),
              grand: valueFields.map((f, i) =>
                total(
                  "grand-" + f.ref.fieldId,
                  f,
                  i,
                  proof[i] === true ? canvasScalar(f) : datasetValue(undefined),
                  before[i]?.all,
                ),
              ),
            }
          : undefined
      }
      ariaRowCount={pivRows.size + (totals ? 2 : 1)}
      ariaColCount={1 + (pivCols.size + (totals ? 1 : 0)) * valueFields.length}
      more={more}
      step={shown}
      onLoadMore={() => setShown((n) => n + TABLE_BATCH)}
    />
  );
}

export function CanvasBasicPlot(props: CanvasPlotProps) {
  const { model } = props;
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
        <CanvasTextBlock
          text={
            model.visual.mode === "preset"
              ? model.visual.options.text
              : model.contentText
          }
        />
      );
    default:
      return <NoPlot props={props} />;
  }
}
