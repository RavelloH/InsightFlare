import { CanvasGeoChart } from "@insightflare/product-ui/canvas-charts";
import { FittedFunnelVisualization } from "@insightflare/product-ui/funnel";
import { RetentionMatrix } from "@insightflare/product-ui/retention";

import {
  buildRetentionComparisonViewModel,
  buildRetentionViewModel,
  retentionLoadingShape,
} from "@/components/dashboard/site-pages/retention/model";
import {
  type CohortDataset,
  createDatasetKey,
  type DatasetMetadata,
  type DatasetValue,
} from "@/lib/analytics/dataset";
import type { CardSize } from "@/lib/custom-dashboards/contract/sizes";
import {
  canvasFieldValue,
  canvasNumber,
  canvasUnitText,
  type CanvasViewModel,
  formatCanvasFieldCell,
  sameCanvasDataset,
} from "@/lib/custom-dashboards/query/canvas-view-model";
import { SIGNED_CHART_TOKENS } from "@/lib/dashboard/chart-colors";
import { type TimeWindow } from "@/lib/dashboard/query-state";
import { FILTER_DOCUMENT_VERSION } from "@/lib/filter-contract";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
import { getRuntimeMessages } from "@/lib/i18n/runtime-messages";
import { buildFunnelVisualizationLabels } from "@/lib/product-ui-labels/funnel";
import { buildRetentionLabels } from "@/lib/product-ui-labels/retention";
import { GEO_COUNTRY_ANCHORS, GEO_LAND_DOTS } from "@/lib/widgets/geo-data";

import { chartReferenceLabels } from "./canvas-chart-chrome";
import { canvasFunnelSteps } from "./canvas-funnel-steps";
import { canvasMetricPolarity } from "./canvas-metric-presentation";
import { canvasComparisonColor } from "./canvas-palette";
import { referenceByRow, referenceTipRows } from "./canvas-plot-fields";
import type { CanvasPlotProps } from "./canvas-render";
import { canvasValueText } from "./category-labels";

interface CanvasSpecializedProps {
  readonly model: CanvasViewModel;
  readonly size: CardSize;
  readonly locale: Locale;
  readonly messages: AppMessages;
  readonly focus?: boolean;
  readonly onSelect?: CanvasPlotProps["onSelect"];
}

const emptyFilter = { version: FILTER_DOCUMENT_VERSION, root: null } as const;

function datasetWindow(metadata: DatasetMetadata): TimeWindow | null {
  const window = metadata.window;
  return window
    ? {
        preset: "custom",
        from: window.fromMs,
        to: window.toMs,
        interval: "day",
        timeZone: window.timeZone,
      }
    : null;
}

function CanvasFunnel({
  model,
  locale,
  messages,
  focus,
}: CanvasSpecializedProps) {
  const selectedId =
    model.visual.mode === "spec"
      ? model.visual.specialized?.datasetId
      : undefined;
  const data =
    model.visual.mode === "spec"
      ? model.datasets.find((item) => item.id === selectedId)
      : (model.roles.step?.[0]?.dataset ??
        model.datasets.find((item) => item.kind === "funnel"));
  if (data?.kind !== "funnel" || data.business.steps.length === 0) return null;
  const reference = model.reference.find(
    (candidate) => candidate.id === data.id && candidate.kind === "funnel",
  );
  const scope =
    data.business.progressionScope === "visitor" ? "visitors" : "sessions";
  return (
    <div className="h-full min-h-0 px-4 pb-3">
      <FittedFunnelVisualization
        expanded={focus}
        tipLabels={{
          conversion: messages.funnels.conversion,
          dropOff: messages.funnels.dropOff,
          previous: chartReferenceLabels(messages).previous,
          change: messages.common.change,
          hidden: messages.customDashboards.canvas.render.hiddenSteps,
        }}
        state="ready"
        locale={locale}
        labels={buildFunnelVisualizationLabels(messages.funnels)[scope]}
        summary={data.business.summary}
        steps={canvasFunnelSteps(data, messages)}
        comparison={
          reference?.kind === "funnel"
            ? {
                state: "ready",
                steps: canvasFunnelSteps(reference, messages),
                summary: reference.business.summary,
              }
            : undefined
        }
      />
    </div>
  );
}

function cohortPayload(data: CohortDataset) {
  return {
    ok: true,
    granularity: data.business.granularity,
    cohorts: data.business.cohorts.map(({ bucket, size, periods }) => ({
      bucket,
      size,
      periods: periods.map((period) => ({ ...period })),
    })),
  };
}

function CanvasCohort({ model, locale, messages }: CanvasSpecializedProps) {
  const selectedId =
    model.visual.mode === "spec"
      ? model.visual.specialized?.datasetId
      : undefined;
  const data =
    model.visual.mode === "spec"
      ? model.datasets.find((item) => item.id === selectedId)
      : (model.roles.cohort?.[0]?.dataset ??
        model.datasets.find((item) => item.kind === "cohort"));
  if (data?.kind !== "cohort" || data.business.cohorts.length === 0)
    return null;
  const window = datasetWindow(data.metadata);
  if (!window) return null;
  const granularity =
    data.business.granularity === "day" || data.business.granularity === "month"
      ? data.business.granularity
      : "week";
  const current = buildRetentionViewModel(
    cohortPayload(data),
    locale,
    messages,
    messages.retention,
    granularity,
    window,
  );
  const reference = model.reference.find(
    (candidate) => candidate.id === data.id && candidate.kind === "cohort",
  );
  const referenceWindow = reference ? datasetWindow(reference.metadata) : null;
  const comparison =
    reference?.kind === "cohort" && referenceWindow
      ? buildRetentionComparisonViewModel(
          current,
          buildRetentionViewModel(
            cohortPayload(reference),
            locale,
            messages,
            messages.retention,
            granularity,
            referenceWindow,
          ),
          window,
          referenceWindow,
          granularity,
        )
      : null;
  return (
    <RetentionMatrix
      embedded
      viewModel={current}
      comparisonViewModel={comparison}
      locale={locale}
      labels={buildRetentionLabels(messages)}
      loadingShape={retentionLoadingShape(window, granularity, emptyFilter)}
    />
  );
}

let landDots: [number, number][] | null = null;
/** The dot mask of the world's land, decoded once. */
function land() {
  if (landDots) return landDots;
  const { cols, rows, step, lonStart, latStart, bits } = GEO_LAND_DOTS;
  const bytes = atob(bits);
  landDots = [];
  for (let bit = 0; bit < cols * rows; bit++)
    if (bytes.charCodeAt(bit >> 3) & (1 << (bit & 7)))
      landDots.push([
        lonStart + (bit % cols) * step,
        latStart - Math.floor(bit / cols) * step,
      ]);
  return landDots;
}

function CanvasGeo({
  model,
  locale,
  messages,
  focus,
  onSelect,
}: CanvasSpecializedProps) {
  const location = model.roles.location?.[0];
  const value = model.roles.value?.[0];
  if (!location || !value || !sameCanvasDataset([location, value])) return null;
  // The header's previous period by row key, for the hover readout.
  const previous = referenceByRow({ model, locale, messages }, value);
  const polarity = canvasMetricPolarity(value, model.visual);
  const rows = value.dataset.rows.map((row, index) => {
    const place = canvasFieldValue(location, row);
    const measure = canvasFieldValue(value, row);
    const country =
      place.kind === "value" && typeof place.value === "string"
        ? place.value.trim().toUpperCase()
        : null;
    const locationLabel =
      canvasValueText(location, row, locale, model.visual) ??
      formatCanvasFieldCell(place, locale, location, model.visual);
    return {
      country,
      key: `${country ?? locationLabel}:${index}`,
      label: locationLabel,
      exact: formatCanvasFieldCell(measure, locale, value, model.visual),
      quantity: canvasNumber(measure, value.column)?.value ?? null,
      place,
      row,
    };
  });
  const signed = rows.some(({ quantity }) => (quantity ?? 0) < 0);
  const gold = canvasComparisonColor(0, 1);
  const previousName = chartReferenceLabels(messages).previous;
  const placed = new Set<string>();
  // Values the map has no country for are counted, not dropped unsaid.
  let unmatched = 0;
  const markers = rows.flatMap((row) => {
    if (row.quantity == null) return [];
    const anchor = row.country ? GEO_COUNTRY_ANCHORS[row.country] : undefined;
    if (!row.country || !anchor || placed.has(row.country)) {
      unmatched++;
      return [];
    }
    placed.add(row.country);
    const before = previous?.get(createDatasetKey(row.row.key));
    const compared = previous
      ? referenceTipRows(
          { model, locale, messages },
          row.country,
          row.quantity,
          before,
          gold,
          polarity,
        )
      : [];
    return [
      {
        key: row.country,
        lat: anchor[0],
        lon: anchor[1],
        value: Math.abs(row.quantity),
        color: `var(${
          !signed
            ? SIGNED_CHART_TOKENS.positive
            : row.quantity < 0
              ? SIGNED_CHART_TOKENS.negative
              : SIGNED_CHART_TOKENS.positive
        })`,
        ...(before ? { prior: Math.abs(before.value) } : {}),
        tip: {
          title: row.label,
          rows: [{ label: value.column.label, value: row.exact }, ...compared],
        },
        ...(onSelect ? { select: row.place } : {}),
      },
    ];
  });
  markers.sort((first, second) => second.value - first.value);
  const cap = focus ? 1000 : 20;
  const valueUnit = canvasUnitText(value.column.unit);
  const axis = valueUnit
    ? `${value.column.label} (${valueUnit})`
    : value.column.label;
  const projection =
    model.visual.mode === "preset"
      ? (model.visual.options.projection ?? "flat")
      : "flat";
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="min-h-0 flex-1 px-2">
        <CanvasGeoChart
          scene={{
            name: axis,
            projection,
            land: land(),
            step: GEO_LAND_DOTS.step,
            markers,
            priorColor: gold,
          }}
          onSelect={
            onSelect
              ? (place) =>
                  onSelect({
                    kind: "category",
                    field: location.ref,
                    values: [place as DatasetValue],
                  })
              : undefined
          }
        />
      </div>
      <div
        aria-label={axis}
        data-canvas-geo-measure-legend
        className="flex shrink-0 flex-wrap items-center justify-center gap-x-1.5 gap-y-1 px-2 pt-1 pb-2 text-xs text-muted-foreground"
      >
        <span
          aria-hidden="true"
          className="inline-block size-2 shrink-0 rounded-full"
          style={{ background: `var(${SIGNED_CHART_TOKENS.positive})` }}
        />
        <span>{axis}</span>
        {previous ? (
          <span
            data-canvas-reference
            className="ml-2 inline-flex items-center gap-1.5"
          >
            <span
              aria-hidden="true"
              className="inline-block size-2 shrink-0 rounded-full border border-dashed"
              style={{ borderColor: gold }}
            />
            {previousName}
          </span>
        ) : null}
        {unmatched ? (
          <span data-canvas-geo-unmatched className="ml-1">
            {getRuntimeMessages(
              locale,
            ).customDashboards.canvas.render.unmatched.replace(
              "{count}",
              String(unmatched),
            )}
          </span>
        ) : null}
      </div>
      <table className="sr-only">
        <caption>
          {value.column.label} ({Math.min(cap, rows.length)}/{rows.length})
        </caption>
        <tbody>
          {rows.slice(0, cap).map((row) => (
            <tr key={row.key}>
              <th scope="row">{row.label}</th>
              <td>{row.exact}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function CanvasSpecializedPlot(props: CanvasSpecializedProps) {
  if (props.model.family === "funnel") return <CanvasFunnel {...props} />;
  if (props.model.family === "cohort") return <CanvasCohort {...props} />;
  return <CanvasGeo {...props} />;
}
