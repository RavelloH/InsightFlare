import { useMemo, useState } from "react";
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
import { percentFormatWithOneDecimal } from "@/lib/dashboard/format";
import type { DashboardInterval } from "@/lib/dashboard/query-state";
import { cn } from "@/lib/utils";

import {
  CanvasChangeBadge,
  canvasMetricDisplay,
  canvasMetricPolarity,
  CanvasReferenceBars,
  CanvasReferenceChange,
} from "./canvas-metric-presentation";
import { canvasComparisonColor, resolveCanvasColor } from "./canvas-palette";
import {
  referenceByRow,
  type ReferenceCell,
  referenceTwin,
} from "./canvas-plot-fields";
import { PlotEmpty } from "./canvas-plot-recharts-kit";
import type { CanvasPlotProps } from "./canvas-render";
import {
  boundCanvasField,
  type CanvasBoundField,
  canvasFieldOverride,
  canvasFieldValue,
  canvasNumber,
  canvasRawNumericLabel,
  canvasScalar,
  canvasShareWhole,
  canvasShownValue,
  formatCanvasCell,
  formatCanvasFieldCell,
  hasCanvasCompletePartition,
  sameCanvasDataset,
} from "./canvas-view-model";
import {
  canvasValueContent,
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
    formatCanvasCell(canvasFieldValue(field, row), props.locale, field.column)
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
      compact ? "compact" : "normal",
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
      lead.column.unit,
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
        compact={compact}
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
        compact ? "compact" : "normal",
      ),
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
  const trendProps = {
    trendArea: areaTrend,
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
        compact={compact}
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
            ? new Intl.DateTimeFormat(props.locale, {
                month: "short",
                day: "numeric",
                timeZone: covered.timeZone,
              }).formatRange(covered.fromMs, covered.toMs - 1)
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
      compact={compact}
      bigCube={props.size === "bigCube"}
      hideLabel={row.label === props.title}
      rating={
        rating ? (
          <PerformanceStatusIcon
            status={rating}
            messages={props.messages}
            className="ml-auto self-center"
          />
        ) : realtime && !plotOptions.threshold?.length ? (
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

function radialData(props: CanvasPlotProps, reference = false) {
  const roles = reference ? props.model.referenceRoles : props.model.roles;
  const cat = roles.category?.[0];
  const weight = roles.weight?.[0];
  if (!cat || !weight || !sameCanvasDataset([cat, weight])) return [];
  const rows = weight.dataset.rows.flatMap((row) => {
    const v = canvasNumber(canvasFieldValue(weight, row), weight.column);
    if (!v || v.value < 0) return [];
    const key = canvasFieldValue(cat, row);
    return [
      {
        key: createDatasetKey([key]),
        value: v.value,
        label: legend(props, cat, row),
        content: canvasValueContent(cat, row, props.locale, props.model.visual),
        typed: key,
      },
    ];
  });
  if (rows.length !== weight.dataset.rows.length) return [];
  const returned = rows.reduce((n, v) => n + v.value, 0);
  const share = canvasShareWhole(weight, returned);
  const total = share?.whole ?? 0;
  if (!share || !(Number.isFinite(total) && total > 0)) return [];
  const copy = props.messages.customDashboards;
  return [
    ...rows.map(({ key, value, label, content, typed }, i) => ({
      key,
      value,
      label,
      content,
      share: value / total,
      color: resolveCanvasColor(undefined, {
        scope: cat.column.dimensionIdentity ?? cat.column.id,
        key: [typed],
        order: { index: i, count: rows.length },
      }),
    })),
    // The part of the whole no returned row covers.
    ...(share.rest > 0
      ? [
          {
            key: "other:rest",
            value: share.rest,
            label: share.unlisted ? copy.fullCategoryOther : copy.other,
            share: share.rest / total,
            color: OTHER_COLOR,
          },
        ]
      : []),
  ];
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
  const previous = new Map(
    comparisonData.map(({ key, value }) => [key, value] as const),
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
        change: (
          <CanvasReferenceChange
            current={slice.value}
            reference={previous.get(slice.key)}
            label={props.messages.customDashboards.comparedToPrevious}
            fresh={props.messages.customDashboards.card?.newInPeriod}
            polarity={polarity}
          />
        ),
      }))}
      comparisonData={comparisonData}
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

function RadialPlot(props: CanvasPlotProps) {
  const { model } = props;
  if (model.presetId === "gauge") return <MetricPlot {...props} />;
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
      <CanvasRadarChart
        rows={[...byDimension.values()]}
        lines={lines.map((line, i) => ({
          ...line,
          referenceColor: compared.has(line.key)
            ? canvasComparisonColor(i, lines.length)
            : undefined,
        }))}
      />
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
  const display = canvasValueDisplay(field, model.visual);
  if (shown.kind === "value" && typeof shown.value === "string")
    return display === "plain" ? (
      <HoverHint content={shown.value} whenTruncated>
        <span data-value-state={shown.kind} className="block truncate">
          {shown.value}
        </span>
      </HoverHint>
    ) : (
      <CategoryLabel
        presentation={presentCategory(display, shown.value, locale, messages)}
      />
    );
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
    return {
      key: f.ref.fieldId,
      label: f.column.label,
      getValue: (row) => (measure ? (measureOf(f, row.row) ?? NaN) : NaN),
      sortable: measure,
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
  // Rows rank by the first measure, as on the analysis pages, unless they
  // run along time, which keeps its order until a header is pressed.
  const applied: TabbedDataTableSortState<string> | null =
    sort ??
    (firstMeasure && labelField.column.type !== "instant"
      ? { key: firstMeasure.ref.fieldId, direction: "desc" }
      : null);
  const appliedColumn = applied
    ? columns.find((column) => column.key === applied.key)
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
          (left - right) * (applied?.direction === "asc" ? 1 : -1) ||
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
  // measure while the order is the source's or a change column's.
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
    labelField.column.type !== "instant"
      ? onSelect
      : undefined;
  return (
    <div className="flex min-h-0 flex-1 flex-col">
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
        progress={shadeField ? shadeField.ref.fieldId : false}
        progressReference={
          shadeField ? (row) => priorOf(shadeField, row.key)?.value : undefined
        }
        progressReferenceColor={TABLE_REFERENCE}
        className={cn("min-h-0 flex-1", CARD_TABLE_CLASS)}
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
        .map(
          (f) =>
            canvasValueText(f, row, props.locale, props.model.visual) ??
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
  if (!pivot) return <NoPlot props={props} />;
  const { rowFields, valueFields, pivRows, pivCols } = pivot;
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
  return (
    <CanvasPivotTableChart
      rowHeader={rowFields.map(({ column }) => column.label).join(" · ")}
      columnHeaders={showCols.flatMap(([key, label]) =>
        valueFields.map((f) => ({
          key: `${key}${f.ref.fieldId}`,
          label: `${label} · ${f.column.label}`,
        })),
      )}
      subtotalHeaders={
        totals
          ? valueFields.map((f) => ({
              key: "subtotal-" + f.ref.fieldId,
              label: "Σ " + f.column.label,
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
            };
          }),
        ),
        subtotals: totals
          ? valueFields.map((f, i) => ({
              key: "subtotal-" + f.ref.fieldId,
              text: text(
                provenSubtotal(f, row.cells.values(), i, proof[i] === true),
                f,
              ),
            }))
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
                  return {
                    key: key + "-total-" + f.ref.fieldId,
                    text: text(
                      provenSubtotal(f, entries, i, proof[i] === true),
                      f,
                    ),
                  };
                }),
              ),
              grand: valueFields.map((f, i) => ({
                key: "grand-" + f.ref.fieldId,
                text: text(
                  proof[i] === true ? canvasScalar(f) : datasetValue(undefined),
                  f,
                ),
              })),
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
