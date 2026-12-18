import { useCallback, useState } from "react";
import { FunnelVisualization } from "@insightflare/product-ui/funnel";
import { RetentionMatrix } from "@insightflare/product-ui/retention";

import {
  type GeoPointsMapCountryMeasure,
  GeoPointsMapIsland,
} from "@/components/dashboard/geo/geo-points-map-island";
import {
  buildRetentionComparisonViewModel,
  buildRetentionViewModel,
  retentionLoadingShape,
} from "@/components/dashboard/site-pages/retention/model";
import {
  type CohortDataset,
  createDatasetKey,
  type DatasetMetadata,
  type LegacyGeoPoints,
} from "@/lib/analytics/dataset";
import type { CardSize } from "@/lib/custom-dashboards/contract/sizes";
import { categoryMeasure } from "@/lib/custom-dashboards/query/category";
import {
  QUANTITATIVE_CHART_TOKENS,
  SIGNED_CHART_TOKENS,
} from "@/lib/dashboard/chart-colors";
import { numberFormat } from "@/lib/dashboard/format";
import { type TimeWindow } from "@/lib/dashboard/query-state";
import { FILTER_DOCUMENT_VERSION } from "@/lib/filter-contract";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
import { buildFunnelVisualizationLabels } from "@/lib/product-ui-labels/funnel";
import { buildRetentionLabels } from "@/lib/product-ui-labels/retention";

import { chartReferenceLabels } from "./canvas-chart-chrome";
import { canvasFunnelSteps } from "./canvas-funnel-steps";
import { canvasMetricPolarity } from "./canvas-metric-presentation";
import { canvasComparisonColor } from "./canvas-palette";
import { referenceByRow, referenceTipRows } from "./canvas-plot-fields";
import {
  canvasFieldValue,
  canvasNumber,
  type CanvasViewModel,
  formatCanvasCell,
  sameCanvasDataset,
} from "./canvas-view-model";
import { CategoryLabel, useCategoryPresentation } from "./category-labels";

interface CanvasSpecializedProps {
  readonly model: CanvasViewModel;
  readonly size: CardSize;
  readonly locale: Locale;
  readonly messages: AppMessages;
  readonly focus?: boolean;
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

function CanvasFunnel({ model, locale, messages }: CanvasSpecializedProps) {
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
    <div className="h-full min-h-0 overflow-auto px-4 pb-4">
      <FunnelVisualization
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

function CanvasLegacyGeo({
  points,
  size,
  definitionId,
  locale,
  messages,
}: Pick<CanvasSpecializedProps, "size" | "locale" | "messages"> & {
  readonly points: LegacyGeoPoints;
  readonly definitionId: string;
}) {
  const globe = size !== "fat";
  const [viewport, setViewport] = useState<{
    width: number;
    height: number;
  } | null>(null);
  const measure = useCallback((node: HTMLDivElement | null) => {
    if (!node) return;
    const { width, height } = node.getBoundingClientRect();
    if (width > 0 && height > 0)
      setViewport((current) => current ?? { width, height });
  }, []);
  const country = useCategoryPresentation("geo.country", locale, messages);
  const key = categoryMeasure(definitionId);
  const leaders = key
    ? [...points.countryCounts].sort((a, b) => b[key] - a[key]).slice(0, 3)
    : [];
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="min-h-0 flex-1 px-1 pb-1" ref={measure}>
        {!globe || viewport ? (
          <GeoPointsMapIsland
            locale={locale}
            messages={messages}
            points={[...points.points]}
            countryCounts={[...points.countryCounts]}
            heightClassName="h-full"
            bordered={false}
            globeZoom={
              viewport
                ? Math.log2(
                    (0.88 *
                      Math.min(viewport.width, viewport.height) *
                      Math.PI) /
                      512,
                  )
                : undefined
            }
            projectionMode={globe ? "globe" : "mercator"}
            autoRotate={globe}
          />
        ) : null}
      </div>
      {globe && key ? (
        <ol className="shrink-0 border-t border-border/60 px-4 py-1.5">
          {leaders.map((row) => (
            <li
              key={row.country}
              className="flex h-7 items-center justify-between gap-3 text-xs"
            >
              <CategoryLabel presentation={country(row.country)} />
              <span className="shrink-0 font-mono tabular-nums text-muted-foreground">
                {numberFormat(locale, row[key])}
              </span>
            </li>
          ))}
        </ol>
      ) : null}
    </div>
  );
}

function CanvasGeo({
  model,
  size,
  locale,
  messages,
  focus,
}: CanvasSpecializedProps) {
  const location = model.roles.location?.[0];
  const value = model.roles.value?.[0];
  if (!location || !value || !sameCanvasDataset([location, value])) return null;
  if (value.dataset.metadata.legacyGeoPoints)
    return (
      <CanvasLegacyGeo
        points={value.dataset.metadata.legacyGeoPoints}
        definitionId={value.column.aggregation ?? ""}
        size={size}
        locale={locale}
        messages={messages}
      />
    );
  // The header's previous period by row key, for the hover readout.
  const previous = referenceByRow({ model, locale, messages }, value);
  const polarity = canvasMetricPolarity(value, model.visual, model.legacy);
  const rows = value.dataset.rows.map((row, index) => {
    const place = canvasFieldValue(location, row);
    const measure = canvasFieldValue(value, row);
    const country =
      place.kind === "value" && typeof place.value === "string"
        ? place.value.trim().toUpperCase()
        : null;
    const locationLabel = formatCanvasCell(place, locale, location.column);
    return {
      country,
      key: `${country ?? locationLabel}:${index}`,
      label: locationLabel,
      exact: formatCanvasCell(measure, locale, value.column),
      quantity: canvasNumber(measure, value.column)?.value ?? null,
      row,
    };
  });
  const measures = new Map<string, GeoPointsMapCountryMeasure>();
  for (const row of rows) {
    if (
      !row.country ||
      row.quantity == null ||
      !/^[A-Z]{2,3}$/.test(row.country)
    )
      continue;
    if (measures.has(row.country)) return null;
    const compared = previous
      ? referenceTipRows(
          { model, locale, messages },
          row.country,
          row.quantity,
          previous.get(createDatasetKey(row.row.key)),
          canvasComparisonColor(0, 1),
          polarity,
        )
      : [];
    const was = compared.find(({ key }) => key.endsWith(":reference"));
    const change = compared.find(({ key }) => key.endsWith(":change"));
    measures.set(row.country, {
      country: row.country,
      value: row.quantity,
      text: row.exact,
      reference: compared.length
        ? {
            label: chartReferenceLabels(messages).previous,
            text: was?.value ?? "—",
            change: change?.value,
            tone: change?.tone,
          }
        : undefined,
    });
  }
  const cap = focus ? 1000 : 20;
  const quantities = [...measures.values()].map((measure) => measure.value);
  const max = Math.max(0, ...quantities.map(Math.abs));
  const signed = quantities.some((quantity) => quantity < 0);
  const number = new Intl.NumberFormat(locale, { maximumFractionDigits: 2 });
  const axis = value.column.unit
    ? `${value.column.label} (${value.column.unit})`
    : value.column.label;
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="min-h-0 flex-1">
        <GeoPointsMapIsland
          points={[]}
          countryMeasures={[...measures.values()]}
          countryMeasureLabel={axis}
          locale={locale}
          messages={messages}
          projectionMode="mercator"
          heightClassName="h-full"
          initialZoom={0.7}
          bordered={false}
          deferUntilVisible
        />
      </div>
      <div
        aria-label={axis}
        data-canvas-geo-measure-legend
        className="flex shrink-0 flex-wrap items-center justify-center gap-x-1.5 gap-y-1 px-2 pt-1 pb-2 text-xs text-muted-foreground"
      >
        <span className="mr-1">{axis}</span>
        <span className="font-mono tabular-nums">
          {number.format(signed ? -max : 0)}
        </span>
        {(signed
          ? [
              SIGNED_CHART_TOKENS.negative,
              SIGNED_CHART_TOKENS.zero,
              SIGNED_CHART_TOKENS.positive,
            ]
          : QUANTITATIVE_CHART_TOKENS
        ).map((token) => (
          <span
            key={token}
            aria-hidden="true"
            className="inline-block size-2 shrink-0"
            style={{ background: `var(${token})` }}
          />
        ))}
        <span className="font-mono tabular-nums">{number.format(max)}</span>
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
